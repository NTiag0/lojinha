import { CRUD, ValidationError, dispatch, today, ensureExpenseCategories } from './business.js';
import { transaction, readStore } from './store.js';
import * as auth from './auth.js';
import { backupStream } from './backup.js';

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY',
  'Strict-Transport-Security': 'max-age=15552000',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-src 'self' blob:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
};

function respond(status, payload, extra = {}) {
  return new Response(JSON.stringify(payload), {status,
    headers: {...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', ...extra}});
}

function rawJSON(body, filename) {
  const headers = {...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8'};
  if (filename) headers['Content-Disposition'] = `attachment; filename="${filename}"`;
  return new Response(body, {headers});
}

function databaseURL(env) {
  return env.HYPERDRIVE?.connectionString;
}

async function stateRead(request,env,manifest=false) {
  const session=await auth.sessionDetails(request,env);
  if(!session)return respond(401,{error:'Entre na sua conta para continuar.'});
  const store=readStore(env.LOJINHA_DATABASE_URL);
  const state=await store.snapshot(env.LOJINHA_ADMIN_USER,!manifest,session);
  if(!state)return respond(401,{error:'Entre na sua conta para continuar.'});
  if(!manifest)return rawJSON(state);
  const data=JSON.parse(state);
  return respond(200,{version:1,settings:data.settings,records:data.records});
}

async function readBytes(request, limit = 20000000) {
  if (Number(request.headers.get('Content-Length') ?? 0) > limit) {
    throw new ValidationError('Tamanho de arquivo inválido ou acima de 20 MB.');
  }
  const reader = request.body?.getReader();
  const chunks = [];
  let total = 0;
  if (reader) {
    while (true) {
      const {value, done} = await reader.read();
      if (done) break;
      total += value.length;
      if (total > limit) {
        await reader.cancel();
        throw new ValidationError('Tamanho de arquivo inválido ou acima de 20 MB.');
      }
      chunks.push(value);
    }
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.length; }
  return body;
}

async function readBody(request) {
  const body = await readBytes(request);
  let data;
  try { data = JSON.parse(new TextDecoder().decode(body) || '{}'); }
  catch { throw new ValidationError('Dados inválidos.'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ValidationError('Dados inválidos.');
  return data;
}

async function api(request, env, path) {
  if (!['GET', 'POST', 'DELETE'].includes(request.method)) return respond(405, {error: 'Método indisponível.'});
  const mutating = request.method !== 'GET';
  if (mutating) {
    const origin = request.headers.get('Origin');
    if (origin && origin !== new URL(request.url).origin) return respond(403, {error: 'Origem não permitida.'});
    if (!(request.headers.get('Content-Type') ?? '').startsWith('application/json')) {
      return respond(415, {error: 'Envie JSON.'});
    }
  }
  const restoring = request.method === 'POST' && path === '/api/restore';
  const restorePayload = restoring ? new TextDecoder().decode(await readBytes(request)) : null;
  const data = mutating && !restoring ? await readBody(request) : null;
  return transaction(databaseURL(env), async store => {
    if (request.method === 'POST' && path === '/api/auth/login') {
      const result = await auth.login(store, request, data, env);
      if (result.error) return respond(result.error === 'locked' ? 429 : 401,
        {error: result.error === 'locked' ? 'Muitas tentativas. Aguarde 15 minutos.' : 'Usuário ou senha incorretos.'});
      return respond(200, {ok: true}, {'Set-Cookie': auth.cookie(result.token)});
    }
    if (!await auth.authenticated(store, request, env)) return respond(401, {error: 'Entre na sua conta para continuar.'});
    if (restoring) {
      await store.restoreRaw(restorePayload);
      await ensureExpenseCategories(store);
      return respond(200, {ok: true});
    }
    if (request.method === 'POST' && path === '/api/auth/logout') {
      await auth.logout(store, request);
      return respond(200, {ok: true}, {'Set-Cookie': auth.cookie('', true)});
    }
    if (request.method === 'GET') {
      if (path.startsWith('/api/photos/')) {
        const key = path.slice('/api/photos/'.length);
        if (!/^[a-f0-9]{64}$/.test(key) || !env.IMAGES) return respond(404, {error: 'Foto não encontrada.'});
        let image = await env.IMAGES.getWithMetadata(key, {type: 'arrayBuffer'});
        if (!image.value) {
          const original = await store.photo(key);
          if (!original) return respond(404, {error: 'Foto não encontrada.'});
          image = {value: original.bytes, metadata: {contentType: original.content_type}};
          // KV is a cache. Losing a cache write must not hide the original photo.
          try { await env.IMAGES.put(key, image.value, {metadata: image.metadata}); } catch { /* Serve the original. */ }
        }
        return new Response(image.value, {headers: {...SECURITY_HEADERS,
          'Content-Type': image.metadata.contentType,
          'Cache-Control': 'private, max-age=86400',
          'Content-Security-Policy': "default-src 'none'; sandbox"}});
      }
      if (path === '/api/state') return rawJSON(await store.snapshot(env.LOJINHA_ADMIN_USER));
      if (path === '/api/backup') {
        const manifest = JSON.parse(await store.snapshot(env.LOJINHA_ADMIN_USER, false));
        return rawJSON(backupStream(manifest, env.IMAGES), 'lojinha-backup-' + today() + '.json');
      }
      if (path === '/api/backup/previous') {
        const [row] = await store.query('SELECT snapshot FROM lojinha.restore_history ORDER BY id DESC LIMIT 1');
        return row ? rawJSON(row.snapshot, 'lojinha-antes-da-restauracao.json')
          : respond(404, {error: 'Ainda não há restauração anterior.'});
      }
      return respond(404, {error: 'Página não encontrada.'});
    }
    if (request.method === 'DELETE') {
      const parts = path.split('/').filter(Boolean);
      if (parts.length !== 3 || !CRUD.has(parts[1])) throw new ValidationError('Exclusão indisponível.');
      const doc = await store.get(parts[1], parts[2]);
      doc.archived = true;
      return respond(200, await store.put(parts[1], doc));
    }
    return respond(200, await dispatch(store, path, data));
  }, env.IMAGES);
}

async function uploadPhoto(request, env) {
  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin) return respond(403, {error: 'Origem não permitida.'});
  const type = request.headers.get('Content-Type') ?? '';
  if (!/^image\/[a-zA-Z0-9.+-]+$/.test(type)) return respond(415, {error: 'Envie uma imagem.'});
  return transaction(databaseURL(env), async store => {
    if (!await auth.authenticated(store, request, env)) return respond(401, {error: 'Entre na sua conta para continuar.'});
    if (!env.IMAGES) throw new Error('Image cache binding missing');
    if (Number(request.headers.get('Content-Length') ?? 0) > 15000000) throw new ValidationError('Use uma imagem de até 15 MB.');
    const bytes = await readBytes(request, 15000000);
    if (!bytes.byteLength || bytes.byteLength > 15000000) throw new ValidationError('Use uma imagem de até 15 MB.');
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const key = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
    await env.IMAGES.put(key, bytes, {metadata: {contentType: type}});
    return respond(200, {photo: '/api/photos/' + key});
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/healthz' && request.method === 'GET') return respond(200, {ok: true});
      if(url.pathname==='/api/state' && request.method==='GET')return await stateRead(request,env);
      if(url.pathname==='/api/backup/manifest' && request.method==='GET')return await stateRead(request,env,true);
      if (url.pathname === '/api/photos' && request.method === 'POST') return await uploadPhoto(request, env);
      if (url.pathname.startsWith('/api/')) return await api(request, env, url.pathname);
      if (['/', '/index.html'].includes(url.pathname)) {
        const allowed = await auth.readAuthenticated(readStore(env.LOJINHA_DATABASE_URL),request,env);
        if (!allowed) return new Response(null, {status: 303,
          headers: {...SECURITY_HEADERS, Location: '/login'}});
        url.pathname = '/index.html';
      } else if (url.pathname === '/login') url.pathname = '/login.html';
      const asset = await env.ASSETS.fetch(new Request(url, request));
      const response = new Response(asset.body, asset);
      for (const [key, value] of Object.entries(SECURITY_HEADERS)) response.headers.set(key, value);
      return response;
    } catch (error) {
      if (error instanceof ValidationError || error instanceof TypeError || error instanceof RangeError) {
        return respond(400, {error: error instanceof ValidationError ? error.message : 'Dados inválidos.'});
      }
      // Database errors may include SQL or credentials, so never log their text.
      console.error('Lojinha request failed', {path: url.pathname, code: error.code ?? 'internal'});
      return respond(503, {error: 'Não foi possível concluir. Nenhuma alteração parcial foi salva.'});
    }
  }
};
