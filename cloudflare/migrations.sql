-- Required only for secure password verification outside the edge CPU budget.
-- Business tables and records keep their existing schema.
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;

CREATE OR REPLACE FUNCTION lojinha.edge_number(value jsonb) RETURNS numeric
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $$
DECLARE result numeric;
BEGIN
  IF value IS NULL OR value='null'::jsonb THEN RAISE EXCEPTION 'Valor inválido.'; END IF;
  IF jsonb_typeof(value)='boolean' THEN RETURN CASE WHEN value='true'::jsonb THEN 1 ELSE 0 END; END IF;
  IF jsonb_typeof(value) NOT IN ('number','string') OR btrim(value #>> '{}')='' THEN RAISE EXCEPTION 'Valor inválido.'; END IF;
  BEGIN result=(value #>> '{}')::numeric;
  EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'Valor inválido.'; END;
  IF result<0 OR result::text IN ('NaN','Infinity','-Infinity') THEN RAISE EXCEPTION 'Valor inválido.'; END IF;
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION lojinha.edge_restore_payload(payload text) RETURNS boolean
LANGUAGE plpgsql SET search_path=lojinha,pg_catalog AS $$
DECLARE
  backup jsonb;
  kinds text[]=ARRAY['products','clients','suppliers','categories','financialCategories',
    'variations','deliveries','paymentMethods','coupons','banners','users','orderFields',
    'clientFields','paymentDiscounts','tables','purchases','cash','orders','entries','movements'];
  kind text;
  rows jsonb;
  doc jsonb;
  variant jsonb;
  item jsonb;
  field text;
  amount numeric;
  current_snapshot text;
  stamp text=to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
BEGIN
  BEGIN backup=payload::jsonb->'backup';
  EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'Este arquivo não é um backup válido da Lojinha.'; END;
  IF backup IS NULL OR jsonb_typeof(backup)<>'object' OR backup->'version' IS DISTINCT FROM '1'::jsonb
    OR jsonb_typeof(backup->'settings') IS DISTINCT FROM 'object'
    OR jsonb_typeof(backup->'records') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Este arquivo não é um backup válido da Lojinha.';
  END IF;
  IF (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(backup->'records') key)
    IS DISTINCT FROM (SELECT array_agg(key ORDER BY key) FROM unnest(kinds) key) THEN
    RAISE EXCEPTION 'Este arquivo não é um backup válido da Lojinha.';
  END IF;
  FOREACH kind IN ARRAY kinds LOOP
    rows=backup->'records'->kind;
    IF jsonb_typeof(rows)<>'array' OR jsonb_array_length(rows)>100000 THEN RAISE EXCEPTION 'Backup inválido.'; END IF;
    IF EXISTS(SELECT 1 FROM jsonb_array_elements(rows) r GROUP BY r->>'id' HAVING count(*)>1) THEN
      RAISE EXCEPTION 'Registro inválido no backup.';
    END IF;
    FOR doc IN SELECT value FROM jsonb_array_elements(rows) LOOP
      IF jsonb_typeof(doc)<>'object' OR jsonb_typeof(doc->'id') IS DISTINCT FROM 'string'
        OR doc->>'id'='' THEN RAISE EXCEPTION 'Registro inválido no backup.'; END IF;
      IF kind='products' THEN
        IF btrim(COALESCE(doc->>'name',''))='' THEN RAISE EXCEPTION 'Informe o título.'; END IF;
        FOREACH field IN ARRAY ARRAY['price','cost','stock','minStock','wholesalePrice','wholesaleQty','offerPrice','reserved'] LOOP
          amount=lojinha.edge_number(COALESCE(doc->field,'0'::jsonb));
        END LOOP;
        amount=lojinha.edge_number(COALESCE(doc->'stock','0'::jsonb));
        IF NOT COALESCE((doc->>'fractional')::boolean,false) AND amount<>trunc(amount) THEN
          RAISE EXCEPTION 'Ative a venda fracionada para quantidades decimais.';
        END IF;
        IF doc ? 'variants' THEN
          IF jsonb_typeof(doc->'variants')<>'array' THEN RAISE EXCEPTION 'Variações inválidas.'; END IF;
          IF EXISTS(SELECT 1 FROM jsonb_array_elements(doc->'variants') v GROUP BY v->>'name' HAVING count(*)>1) THEN
            RAISE EXCEPTION 'Variações precisam de nomes únicos.';
          END IF;
          FOR variant IN SELECT value FROM jsonb_array_elements(doc->'variants') LOOP
            IF btrim(COALESCE(variant->>'name',''))='' THEN RAISE EXCEPTION 'Variações precisam de nomes únicos.'; END IF;
            amount=lojinha.edge_number(COALESCE(variant->'stock','0'::jsonb));
            IF NOT COALESCE((doc->>'fractional')::boolean,false) AND amount<>trunc(amount) THEN
              RAISE EXCEPTION 'Quantidade da variação deve ser inteira.';
            END IF;
          END LOOP;
        END IF;
        IF COALESCE((doc->>'offer')::boolean,false) AND lojinha.edge_number(COALESCE(doc->'offerPrice','0'::jsonb))
          >lojinha.edge_number(COALESCE(doc->'price','0'::jsonb)) THEN RAISE EXCEPTION 'Oferta deve ser menor que o preço de venda.'; END IF;
      END IF;
      IF kind IN ('orders','entries','cash','purchases') THEN
        FOREACH field IN ARRAY ARRAY['total','paid','value','opening','counted','cost'] LOOP
          IF doc ? field THEN
            amount=lojinha.edge_number(doc->field);
            IF jsonb_typeof(doc->field) NOT IN ('number','boolean') OR amount<>trunc(amount) THEN
              RAISE EXCEPTION 'Valores monetários inválidos no backup.';
            END IF;
          END IF;
        END LOOP;
      END IF;
      IF kind='orders' THEN
        IF jsonb_typeof(doc->'items') IS DISTINCT FROM 'array'
          OR lojinha.edge_number(COALESCE(doc->'paid','0'::jsonb))>lojinha.edge_number(COALESCE(doc->'total','0'::jsonb)) THEN
          RAISE EXCEPTION 'Pedido inválido no backup.';
        END IF;
        FOR item IN SELECT value FROM jsonb_array_elements(doc->'items') LOOP
          IF jsonb_typeof(item)<>'object' OR (COALESCE(item->>'productId','')<>'' AND NOT EXISTS(
            SELECT 1 FROM jsonb_array_elements(backup->'records'->'products') p WHERE p->>'id'=item->>'productId')) THEN
            RAISE EXCEPTION 'Produto do pedido não encontrado no backup.';
          END IF;
        END LOOP;
      END IF;
    END LOOP;
  END LOOP;
  SELECT json_build_object('version',1,'settings',(SELECT s.doc::json FROM lojinha.settings s WHERE s.id=1),
    'records',(SELECT json_object_agg(k,COALESCE((SELECT json_agg(r.doc::json ORDER BY r.seq DESC)
      FROM lojinha.records r WHERE r.kind=k),'[]'::json)) FROM unnest(kinds) k))::text
    INTO current_snapshot;
  INSERT INTO lojinha.restore_history(id,snapshot)
    VALUES(stamp || '-' || replace(gen_random_uuid()::text,'-',''),current_snapshot);
  DELETE FROM lojinha.records;
  INSERT INTO lojinha.records(kind,id,doc)
    SELECT entry.key, record.value->>'id', (record.value || jsonb_build_object(
      'createdAt',CASE WHEN record.value ? 'createdAt' THEN record.value->'createdAt' ELSE to_jsonb(stamp) END,
      'updatedAt',stamp))::text
    FROM jsonb_each(backup->'records') entry
    CROSS JOIN LATERAL jsonb_array_elements(entry.value) WITH ORDINALITY record(value,position)
    ORDER BY entry.key, record.position;
  INSERT INTO lojinha.settings(id,doc) VALUES(1,(backup->'settings')::text)
    ON CONFLICT(id) DO UPDATE SET doc=excluded.doc;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION lojinha.edge_number(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION lojinha.edge_restore_payload(text) FROM PUBLIC;
