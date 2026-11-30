import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { chownSync, existsSync, mkdirSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRemoteJWKSet, jwtVerify } from 'jose';

export const ISSUER = 'https://oidc.vercel.com/domain-expansion';
export const AUDIENCE = 'https://styx-enveloppes-devnet-production.up.railway.app';
export const SUBJECT = 'owner:domain-expansion:project:protocol-01:environment:production';
export const PROJECT_ID = 'prj_uU5cevNNssusy1VS8ViviUau1zMm';
export const OWNER_ID = 'team_JoO6zF63SjIyrWKcYxF7hKqh';
export const STATIC_FLAG = 'nonproduction';
export const ROUTES = new Map([['/api/v2/relay', 'GET'], ['/api/v2/pow', 'GET'], ['/api/v2/ohttp', 'POST']]);
const digest = s => createHash('sha256').update(s).digest();

/**
 * F11: OIDC from the Vercel production project is the only way in on production. The static bearer works only when
 * STYX_RELAY_STATIC_TOKEN=nonproduction is set on a Railway environment that is not "production"; the flag on
 * production stops the server, a token without the flag is ignored. Returns the token to accept, or null.
 */
export function staticTokenFrom(env) {
  const token = env.STYX_ENVELOPE_WORKER_TOKEN;
  const flag = env.STYX_RELAY_STATIC_TOKEN;
  if (flag === undefined || flag === '') return null;
  if (flag !== STATIC_FLAG) throw new Error('STYX_RELAY_STATIC_TOKEN accepts only "nonproduction"');
  if ((env.RAILWAY_ENVIRONMENT_NAME ?? '') === 'production' || 'https://' + (env.RAILWAY_PUBLIC_DOMAIN ?? '') === AUDIENCE) {
    throw new Error('The static bearer is refused on the production environment');
  }
  if (!/^[a-f0-9]{64}$/.test(token ?? '')) throw new Error('Set the envelope ingress token');
  return token;
}

/** Map with a size cap; the oldest entry goes first. */
function bounded(max) {
  const m = new Map();
  return {
    get: k => m.get(k),
    delete: k => m.delete(k),
    set(k, v) {
      m.delete(k);
      m.set(k, v);
      while (m.size > max) m.delete(m.keys().next().value);
    },
    get size() { return m.size; },
  };
}

/**
 * Failures that belong to the token itself (jose error codes): only these go to the negative cache. A key-set fetch
 * that fails or times out, an unknown key id (a rotation the key set has not caught up with yet) or any other error is
 * retryable: never cached, answered 503 (lead review of 68cbcaf0: Vercel reuses one OIDC token for many requests, so a
 * cached transient failure would refuse that instance for a minute).
 */
export const TOKEN_FAILURES = new Set([
  'ERR_JWS_SIGNATURE_VERIFICATION_FAILED', 'ERR_JWT_EXPIRED', 'ERR_JWT_CLAIM_VALIDATION_FAILED', 'ERR_JWS_INVALID',
  'ERR_JWT_INVALID', 'ERR_JOSE_ALG_NOT_ALLOWED', 'ERR_JOSE_NOT_SUPPORTED',
]);

/**
 * F10: the authorization check, with a positive cache (a verified token until its expiry, at most positiveMs) and a
 * negative cache (a header refused for a token failure, for negativeMs), both bounded, keyed by the header's SHA-256.
 * A repeated bad token costs one hash, never a signature check or a key-set fetch. `verifyBucket` caps the signature
 * checks of headers seen for the first time; a cached good token never waits on it.
 * verdict(): 'ok', 'refused' (403), 'throttled' (429: the verify bucket is empty) or 'unavailable' (503: retryable).
 */
export function createAuth({ keys, staticToken = null, now = () => Date.now(), verify = jwtVerify, max = 1024, negativeMs = 60_000, positiveMs = 300_000, verifyBucket = null }) {
  const expected = staticToken ? digest('Bearer ' + staticToken) : null;
  const good = bounded(max);
  const bad = bounded(max);
  const stats = { verified: 0, refusedCached: 0, throttled: 0, unavailable: 0 };
  async function verdict(header = '') {
    if (typeof header !== 'string' || !header.startsWith('Bearer ') || header.length > 8000) return 'refused';
    const key = digest(header).toString('hex');
    const t = now();
    const ok = good.get(key);
    if (ok !== undefined) {
      if (t < ok) return 'ok';
      good.delete(key);
    }
    const no = bad.get(key);
    if (no !== undefined) {
      if (t < no) { stats.refusedCached++; return 'refused'; }
      bad.delete(key);
    }
    if (expected && timingSafeEqual(expected, digest(header))) return 'ok';
    if (verifyBucket && !verifyBucket.take()) { stats.throttled++; return 'throttled'; }
    let payload;
    try {
      stats.verified++;
      ({ payload } = await verify(header.slice(7), keys, {
        algorithms: ['RS256'], issuer: ISSUER, audience: AUDIENCE, subject: SUBJECT,
        requiredClaims: ['exp', 'iat', 'project_id', 'owner_id'],
      }));
    } catch (e) {
      if (TOKEN_FAILURES.has(e?.code)) { bad.set(key, t + negativeMs); return 'refused'; }
      stats.unavailable++;
      return 'unavailable';
    }
    if (payload.project_id !== PROJECT_ID || payload.owner_id !== OWNER_ID) { bad.set(key, t + negativeMs); return 'refused'; }
    good.set(key, Math.min(Number(payload.exp) * 1000, t + positiveMs));
    return 'ok';
  }
  return { verdict, check: async header => (await verdict(header)) === 'ok', stats, sizes: () => ({ good: good.size, bad: bad.size }) };
}

/** F10: one global token bucket (this relay sees Vercel, never the visitor): perMinute refill, burst capacity. */
export function createBucket({ perMinute, burst, now = () => Date.now() }) {
  if (!(perMinute > 0) || !(burst >= 1)) throw new Error('bucket: perMinute and burst must be positive');
  let tokens = burst;
  let at = now();
  return {
    take() {
      const t = now();
      tokens = Math.min(burst, tokens + ((t - at) * perMinute) / 60_000);
      at = t;
      if (tokens < 1) return false;
      tokens -= 1;
      return true;
    },
    level: () => tokens,
  };
}

function positiveInt(env, name, fallback) {
  const v = env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(name + ' must be a positive whole number');
  return n;
}

/**
 * F10 defaults (devnet envelope relay, 2026-11-30): its own buckets, apart from the inner worker's shared OHTTP limit,
 * plus `verify` for the signature checks of new headers.
 */
export function bucketsFrom(env, now) {
  return {
    verify: createBucket({ perMinute: positiveInt(env, 'STYX_RELAY_VERIFY_PER_MINUTE', 120), burst: positiveInt(env, 'STYX_RELAY_VERIFY_BURST', 30), now }),
    '/api/v2/ohttp': createBucket({ perMinute: positiveInt(env, 'STYX_RELAY_OHTTP_PER_MINUTE', 600), burst: positiveInt(env, 'STYX_RELAY_OHTTP_BURST', 100), now }),
    '/api/v2/pow': createBucket({ perMinute: positiveInt(env, 'STYX_RELAY_POW_PER_MINUTE', 240), burst: positiveInt(env, 'STYX_RELAY_POW_BURST', 40), now }),
  };
}

/**
 * The request handler. /healthz is static (it says nothing about the inner worker). Every other path needs the
 * authorization above (403 refused, 429 verify bucket empty, 503 key set unreachable), then only the three routes
 * reach the inner worker, ohttp and pow through their buckets.
 */
export function createHandler({ auth, buckets, active, inner, fetchImpl = fetch }) {
  return async (req, res) => {
    const end = (status, extra = {}) => { res.writeHead(status, { 'cache-control': 'no-store', ...extra }); res.end(); };
    if (req.url === '/healthz' && req.method === 'GET') return end(200);
    const v = await auth.verdict(req.headers.authorization);
    if (v === 'throttled') return end(429, { 'retry-after': '1' });
    if (v === 'unavailable') return end(503, { 'retry-after': '1' });
    if (v !== 'ok') return end(403);
    if (ROUTES.get(req.url) !== req.method) return end(404);
    if (!active) return end(503);
    const bucket = buckets[req.url];
    if (bucket && !bucket.take()) return end(429, { 'retry-after': '1' });
    try {
      let length = 0;
      const chunks = [];
      for await (const chunk of req) {
        length += chunk.length;
        if (length > 256 * 1024 || req.method === 'GET') return end(413);
        chunks.push(chunk);
      }
      const headers = {};
      if (req.method === 'POST') headers['content-type'] = 'message/ohttp-req';
      if (typeof req.headers['x-styx-pow'] === 'string') headers['x-styx-pow'] = req.headers['x-styx-pow'];
      const r = await fetchImpl(inner + req.url, {
        method: req.method, headers, body: req.method === 'POST' ? Buffer.concat(chunks) : undefined,
        signal: AbortSignal.timeout(60_000),
      });
      const body = Buffer.from(await r.arrayBuffer());
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(body);
    } catch { if (!res.headersSent) end(502); else res.destroy(); }
  };
}

/**
 * With /healthz static, the deploy check moves here: the server listens only once the inner worker answered its
 * 32-byte relay key, so Railway's deploy health check still fails on a worker that never starts. No restart is added
 * after that: the worker shares this event loop, and a long catch-up must not turn into a restart loop.
 */
export async function waitReady(probe, { tries = 75, delayMs = 2_000, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  for (let i = 0; i < tries; i++) {
    try { if (await probe()) return true; } catch { /* not up yet */ }
    if (i + 1 < tries) await sleep(delayMs);
  }
  return false;
}

// Seed the mounted volume exactly once when moving the trial worker. Finalized mirror windows rebuild on chain.
function openState(volume, state) {
  if (!existsSync(state)) {
    const packed = process.env.STYX_ENVELOPE_INITIAL_STATE;
    if (!packed) throw new Error('Empty volume requires the initial relay state');
    const entries = JSON.parse(inflateSync(Buffer.from(packed, 'base64'), { maxOutputLength: 4 << 20 }));
    if (!Array.isArray(entries)) throw new Error('Invalid initial relay state');
    const tmp = mkdtempSync(join(volume, 'import-'));
    for (const [path, base64] of entries) {
      if (!/^(?:(?:links|xlocks|fee-reserve)\/)?(?:[0-9a-f]{2})+$/.test(path)) throw new Error('Invalid state filename');
      const dest = join(tmp, path);
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      writeFileSync(dest, Buffer.from(base64, 'base64'), { mode: 0o600, flag: 'wx' });
    }
    renameSync(tmp, state);
  }
  delete process.env.STYX_ENVELOPE_INITIAL_STATE;
  process.env.P01_V2_STATE_DIR = state;
}

async function main() {
  const volume = '/data';
  const state = join(volume, 'state');
  if (process.env.RAILWAY_VOLUME_MOUNT_PATH !== volume) throw new Error('Mount the relay volume at /data');
  if (process.getuid() === 0) {
    chownSync(volume, 1000, 1000);
    process.setgroups([]);
    process.setgid(1000);
    process.setuid(1000);
  }
  const staticToken = staticTokenFrom(process.env);
  delete process.env.STYX_ENVELOPE_WORKER_TOKEN;
  console.log(staticToken ? 'relay: static bearer ON (non-production flag)' : 'relay: OIDC only');
  const buckets = bucketsFrom(process.env);
  const auth = createAuth({ keys: createRemoteJWKSet(new URL(ISSUER + '/.well-known/jwks')), staticToken, verifyBucket: buckets.verify });
  const inner = 'http://127.0.0.1:8787';
  const active = process.env.STYX_RELAY_ACTIVE === '1';
  if (active) {
    openState(volume, state);
    process.env.P01_V2_LISTEN = '127.0.0.1:8787';
    await import('./worker.mjs');
    const probe = async () => {
      const r = await fetch(inner + '/api/v2/relay', { signal: AbortSignal.timeout(5_000) });
      return r.ok && (await r.arrayBuffer()).byteLength === 32;
    };
    if (!await waitReady(probe)) throw new Error('The inner worker never answered its relay key');
  }
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 6_000, maxHeaderSize: 8192 }, createHandler({ auth, buckets, active, inner }));
  server.maxConnections = 128;
  server.listen(Number(process.env.PORT ?? 8080), '0.0.0.0');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
