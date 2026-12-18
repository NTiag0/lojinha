const COOKIE = '__Host-lojinha_session';
const SESSION_SECONDS = 12 * 60 * 60;
const encoder = new TextEncoder();

export async function hash(value) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function equal(left, right) {
  const a = encoder.encode(left), b = encoder.encode(right);
  let difference = a.length ^ b.length;
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return difference === 0;
}

export function cookie(token = '', clear = false) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${clear ? 0 : SESSION_SECONDS}`;
}

function tokenFrom(request) {
  const value = (request.headers.get('Cookie') ?? '').split(';')
    .map(part => part.trim()).find(part => part.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1) ?? '';
  return /^[A-Za-z0-9_-]{30,128}$/.test(value) ? value : '';
}

export async function sessionDetails(request,env) {
  const token=tokenFrom(request);
  if(!token)return null;
  if(!env.LOJINHA_ADMIN_USER || !env.LOJINHA_ADMIN_PASSWORD_HASH)throw new Error('Authentication secrets missing');
  return {tokenHash:await hash(token),fingerprint:await hash(env.LOJINHA_ADMIN_USER+'\0'+env.LOJINHA_ADMIN_PASSWORD_HASH)};
}

export async function readAuthenticated(store,request,env) {
  const session=await sessionDetails(request,env);
  if(!session)return false;
  const [row]=await store.query(`SELECT EXISTS(
    SELECT 1 FROM lojinha.auth_sessions s JOIN lojinha.auth_config c ON c.id=1
    WHERE s.token_hash=$1 AND s.username=$2 AND s.expires>extract(epoch FROM clock_timestamp())
      AND c.fingerprint=$3) AS valid`,[session.tokenHash,env.LOJINHA_ADMIN_USER,session.fingerprint]);
  return row.valid;
}

export async function syncConfig(store, env) {
  if (!env.LOJINHA_ADMIN_USER || !env.LOJINHA_ADMIN_PASSWORD_HASH || !env.LOJINHA_PASSWORD_BCRYPT) {
    throw new Error('Authentication secrets missing');
  }
  const fingerprint = await hash(env.LOJINHA_ADMIN_USER + '\0' + env.LOJINHA_ADMIN_PASSWORD_HASH);
  const [row] = await store.query('SELECT fingerprint FROM lojinha.auth_config WHERE id=1');
  if (!row || !equal(row.fingerprint, fingerprint)) {
    await store.query('DELETE FROM lojinha.auth_sessions');
    await store.query('DELETE FROM lojinha.auth_attempts');
    await store.query(`INSERT INTO lojinha.auth_config(id,fingerprint) VALUES(1,$1)
      ON CONFLICT(id) DO UPDATE SET fingerprint=excluded.fingerprint`, [fingerprint]);
  }
}

export async function authenticated(store, request, env) {
  await syncConfig(store, env);
  const token = tokenFrom(request);
  if (!token) return false;
  const [row] = await store.query('SELECT username,expires FROM lojinha.auth_sessions WHERE token_hash=$1', [await hash(token)]);
  return Boolean(row && row.username === env.LOJINHA_ADMIN_USER && Number(row.expires) > Date.now() / 1000);
}

export async function login(store, request, data, env) {
  await syncConfig(store, env);
  const stamp = Math.floor(Date.now() / 1000);
  const key = await hash(request.headers.get('CF-Connecting-IP') ?? 'local');
  const [attempt] = await store.query('SELECT failures,since FROM lojinha.auth_attempts WHERE key=$1', [key]);
  if (attempt && stamp - Number(attempt.since) < 900 && attempt.failures >= 5) return {error: 'locked'};
  const validInput = typeof data.username === 'string' && typeof data.password === 'string' &&
    data.username.length <= 100 && encoder.encode(data.password).length <= 72;
  // Run the intentionally expensive password derivation on Postgres, outside
  // the edge CPU limit. The password travels only over the encrypted DB link.
  const [checked] = await store.query('SELECT public.crypt($1,$2)=$2 AS valid',
    [validInput ? data.password : 'invalid-login', env.LOJINHA_PASSWORD_BCRYPT]);
  if (!validInput || !checked.valid || !equal(data.username, env.LOJINHA_ADMIN_USER)) {
    const recent = attempt && stamp - Number(attempt.since) < 900;
    await store.query(`INSERT INTO lojinha.auth_attempts(key,failures,since) VALUES($1,$2,$3)
      ON CONFLICT(key) DO UPDATE SET failures=excluded.failures,since=excluded.since`,
    [key, recent ? attempt.failures + 1 : 1, recent ? attempt.since : stamp]);
    return {error: 'invalid'};
  }
  await store.query('DELETE FROM lojinha.auth_attempts WHERE key=$1', [key]);
  await store.query('DELETE FROM lojinha.auth_sessions WHERE expires<=$1', [stamp]);
  const token = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  await store.query('INSERT INTO lojinha.auth_sessions(token_hash,username,expires) VALUES($1,$2,$3)',
    [await hash(token), env.LOJINHA_ADMIN_USER, stamp + SESSION_SECONDS]);
  return {token};
}

export async function logout(store, request) {
  const token = tokenFrom(request);
  if (token) await store.query('DELETE FROM lojinha.auth_sessions WHERE token_hash=$1', [await hash(token)]);
}
