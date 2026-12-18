import pg from 'pg';
import {neon} from '@neondatabase/serverless';
import { Buffer } from 'node:buffer';
import { ENTITIES, ValidationError, now, uid } from './business.js';

const {Client}=pg;

export class Store {
  constructor(client, images) {
    this.client = client;
    this.images = images;
  }

  async query(sql, params = []) {
    return (await this.client.query(sql, params)).rows;
  }

  async all(kind) {
    const rows = await this.query(`SELECT CASE WHEN kind='products'
      THEN (doc::jsonb - 'photo')::text ELSE doc END AS doc
      FROM lojinha.records WHERE kind=$1 ORDER BY seq DESC`, [kind]);
    return rows.map(row => JSON.parse(row.doc));
  }

  async get(kind, id) {
    const [row] = await this.query(`SELECT CASE WHEN kind='products'
      THEN (doc::jsonb - 'photo')::text ELSE doc END AS doc
      FROM lojinha.records WHERE kind=$1 AND id=$2`, [kind, String(id)]);
    if (!row) throw new ValidationError('Registro não encontrado: ' + kind);
    return JSON.parse(row.doc);
  }

  async put(kind, input) {
    const doc = {...input};
    doc.id ??= uid();
    doc.createdAt ??= now();
    doc.updatedAt = now();
    let imageBytes = null, imageType = null;
    if (kind === 'products' && typeof doc.photo === 'string' && doc.photo.startsWith('/api/photos/')) {
      const key = doc.photo.slice('/api/photos/'.length);
      if (!/^[a-f0-9]{64}$/.test(key) || !this.images) throw new ValidationError('Foto inválida.');
      const image = await this.images.getWithMetadata(key, {type: 'arrayBuffer'});
      if (!image.value) throw new ValidationError('A foto não foi encontrada. Envie a imagem novamente.');
      imageBytes = Buffer.from(image.value);
      imageType = image.metadata.contentType;
      delete doc.photo;
    }
    await this.query(`INSERT INTO lojinha.records(kind,id,doc) VALUES($1,$2,
      CASE WHEN $4::bytea IS NULL THEN $3::text ELSE jsonb_set($3::jsonb,'{photo}',
        to_jsonb('data:' || $5::text || ';base64,' || replace(encode($4::bytea,'base64'),E'\\n','')))::text END)
      ON CONFLICT(kind,id) DO UPDATE SET doc=CASE
        WHEN records.kind='products' AND NOT (excluded.doc::jsonb ? 'photo')
          AND records.doc::jsonb ? 'photo'
        THEN (excluded.doc::jsonb || jsonb_build_object('photo',records.doc::jsonb->'photo'))::text
        ELSE excluded.doc END`, [kind, doc.id, JSON.stringify(doc), imageBytes, imageType]);
    if (imageBytes) doc.photo = input.photo;
    return doc;
  }

  async settings() {
    const [row] = await this.query('SELECT doc FROM lojinha.settings WHERE id=1');
    if (!row) throw new Error('Existing store database is not initialized');
    return JSON.parse(row.doc);
  }

  async saveSettings(conf) {
    await this.query(`INSERT INTO lojinha.settings(id,doc) VALUES(1,$1)
      ON CONFLICT(id) DO UPDATE SET doc=excluded.doc`, [JSON.stringify(conf)]);
  }

  // Build the large JSON document in Postgres, avoiding parsing every product image
  // in the Worker's 10 ms CPU allowance. All reads share a single SQL snapshot.
  async snapshot(username, includeExpected = true, session = null) {
    const [row] = await this.query(`
      WITH docs AS (
        SELECT kind, seq, doc::jsonb AS data FROM lojinha.records
      ), grouped AS (
        SELECT kind, json_agg(
          CASE WHEN $3 AND kind='cash' AND data->>'status'='Aberto'
          THEN data || jsonb_build_object('expected',
            COALESCE((data->>'opening')::numeric,0) + COALESCE((
              SELECT sum((e.data->>'value')::numeric *
                CASE WHEN e.data->>'type'='Entrada' THEN 1 ELSE -1 END)
              FROM docs e WHERE e.kind='entries' AND e.data->>'cashId'=docs.data->>'id'
                AND (e.data->>'paid')::boolean AND NOT COALESCE((e.data->>'voided')::boolean,false)
            ),0))
          WHEN kind='products' AND data->>'photo' LIKE 'data:image/%;base64,%'
          THEN jsonb_set(data,'{photo}',to_jsonb('/api/photos/' ||
            encode(public.digest(decode(split_part(data->>'photo',',',2),'base64'),'sha256'),'hex')))
          ELSE data END ORDER BY seq DESC) AS items
        FROM docs GROUP BY kind
      )
      SELECT json_build_object('version',1,
        'settings',(SELECT doc::json FROM lojinha.settings WHERE id=1),
        'records',(SELECT json_object_agg(kind,COALESCE(items,'[]'::json))
          FROM unnest($1::text[]) AS kinds(kind) LEFT JOIN grouped USING(kind)),
        'auth',json_build_object('enabled',true,'username',$2::text),
        'storage','postgres','hosting','cloudflare')::text AS state
        WHERE $4::text IS NULL OR EXISTS(
          SELECT 1 FROM lojinha.auth_sessions s JOIN lojinha.auth_config c ON c.id=1
          WHERE s.token_hash=$4 AND s.username=$2 AND s.expires>extract(epoch FROM clock_timestamp())
            AND c.fingerprint=$5
        )`, [ENTITIES, username, includeExpected, session?.tokenHash ?? null, session?.fingerprint ?? null]);
    return row?.state ?? null;
  }

  async backup() {
    const [row] = await this.query(`SELECT json_build_object('version',1,
      'settings',(SELECT doc::json FROM lojinha.settings WHERE id=1),
      'records',(SELECT json_object_agg(kind,items) FROM (
        SELECT kinds.kind,COALESCE((SELECT json_agg(doc::json ORDER BY seq DESC)
          FROM lojinha.records r WHERE r.kind=kinds.kind),'[]'::json) AS items
        FROM unnest($1::text[]) AS kinds(kind)
      ) grouped))::text AS backup`, [ENTITIES]);
    return row.backup;
  }

  async restore(backup) {
    const snapshot = await this.backup();
    await this.query('INSERT INTO lojinha.restore_history(id,snapshot) VALUES($1,$2)', [now() + '-' + uid(), snapshot]);
    await this.query('DELETE FROM lojinha.records');
    for (const [kind, rows] of Object.entries(backup.records)) {
      for (const row of rows) await this.put(kind, row);
    }
    await this.saveSettings(backup.settings);
  }

  async restoreRaw(payload) {
    try {
      await this.query('SELECT lojinha.edge_restore_payload($1)', [payload]);
    } catch (error) {
      if (error.code === 'P0001') throw new ValidationError(error.message);
      if (['22P02', '22023'].includes(error.code)) throw new ValidationError('Backup inválido.');
      throw error;
    }
  }

  async photo(key) {
    const [row] = await this.query(`SELECT
      split_part(split_part(doc::jsonb->>'photo',';',1),':',2) AS content_type,
      decode(split_part(doc::jsonb->>'photo',',',2),'base64') AS bytes
      FROM lojinha.records WHERE kind='products'
      AND doc::jsonb->>'photo' LIKE 'data:image/%;base64,%'
      AND encode(public.digest(decode(split_part(doc::jsonb->>'photo',',',2),'base64'),'sha256'),'hex')=$1
      LIMIT 1`, [key]);
    return row;
  }
}

export async function transaction(connectionString, callback, images) {
  if (!connectionString) throw new Error('Database secret missing');
  const client = new Client({connectionString, connectionTimeoutMillis: 15000});
  try {
    await client.connect();
    await client.query("BEGIN; SET LOCAL lock_timeout='15s'; SET LOCAL statement_timeout='30s'; SELECT pg_advisory_xact_lock(169794482713)");
    const result=await callback(new Store(client,images));
    await client.query('COMMIT');
    return result;
  } catch(error) {
    try{await client.query('ROLLBACK');}catch{/* Connection failures already abort the transaction. */}
    throw error;
  } finally {
    await client.end();
  }
}

export function readStore(connectionString) {
  if (!connectionString) throw new Error('Database secret missing');
  const sql=neon(connectionString);
  return new Store({async query(statement,params){return {rows:await sql.query(statement,params)};}});
}
