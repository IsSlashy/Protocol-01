import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { chownSync, existsSync, mkdirSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const volume = '/data';
const state = join(volume, 'state');
if (process.env.RAILWAY_VOLUME_MOUNT_PATH !== volume) throw new Error('Mount the relay volume at /data');
if (process.getuid() === 0) {
  chownSync(volume, 1000, 1000);
  process.setgroups([]);
  process.setgid(1000);
  process.setuid(1000);
}
const token = process.env.STYX_ENVELOPE_WORKER_TOKEN;
if (!/^[a-f0-9]{64}$/.test(token ?? '')) throw new Error('Set the envelope ingress token');
const digest = s => createHash('sha256').update(s).digest();
const expected = digest('Bearer ' + token);
delete process.env.STYX_ENVELOPE_WORKER_TOKEN;
const issuer = 'https://oidc.vercel.com/domain-expansion';
const keys = createRemoteJWKSet(new URL(issuer + '/.well-known/jwks'));
async function authenticated(header = '') {
  if (timingSafeEqual(expected, digest(header))) return true;
  if (!header.startsWith('Bearer ') || header.length > 8000) return false;
  try {
    const { payload } = await jwtVerify(header.slice(7), keys, {
      algorithms: ['RS256'], issuer, audience: 'https://styx-enveloppes-devnet-production.up.railway.app',
      subject: 'owner:domain-expansion:project:protocol-01:environment:production',
      requiredClaims: ['exp', 'iat', 'project_id', 'owner_id'],
    });
    return payload.project_id === 'prj_uU5cevNNssusy1VS8ViviUau1zMm' && payload.owner_id === 'team_JoO6zF63SjIyrWKcYxF7hKqh';
  } catch { return false; }
}

// Seed the mounted volume exactly once when moving the trial worker. Finalized mirror windows rebuild on chain.
function openState() {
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

const inner = 'http://127.0.0.1:8787';
const routes = new Map([['/api/v2/relay', 'GET'], ['/api/v2/pow', 'GET'], ['/api/v2/ohttp', 'POST']]);
const active = process.env.STYX_RELAY_ACTIVE === '1';
if (active) {
  openState();
  process.env.P01_V2_LISTEN = '127.0.0.1:8787';
  await import('./worker.mjs');
}
const server = createServer({ requestTimeout: 15_000, headersTimeout: 6_000, maxHeaderSize: 8192 }, async (req, res) => {
  const end = status => { res.writeHead(status, { 'cache-control': 'no-store' }); res.end(); };
  if (req.url === '/healthz' && req.method === 'GET') {
    if (!active) return end(200);
    try {
      const r = await fetch(inner + '/api/v2/relay', { signal: AbortSignal.timeout(2000) });
      return end(r.ok && (await r.arrayBuffer()).byteLength === 32 ? 200 : 503);
    } catch { return end(503); }
  }
  if (!await authenticated(req.headers.authorization)) return end(403);
  if (routes.get(req.url) !== req.method) return end(404);
  if (!active) return end(503);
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
    const r = await fetch(inner + req.url, {
      method: req.method, headers, body: req.method === 'POST' ? Buffer.concat(chunks) : undefined,
      signal: AbortSignal.timeout(60_000),
    });
    const body = Buffer.from(await r.arrayBuffer());
    res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(body);
  } catch { if (!res.headersSent) end(502); else res.destroy(); }
});
server.maxConnections = 128;
server.listen(Number(process.env.PORT ?? 8080), '0.0.0.0');
