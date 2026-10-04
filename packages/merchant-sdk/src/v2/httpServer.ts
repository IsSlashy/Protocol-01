// A reference HTTP front for the v2 license server (node:http). Run it behind TLS. It stores no
// IP address: the request's remote address is never read.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { hexToBytes, offerToWire } from '../../../pay-core/src/subs-v2/index';
import type { LicenseServer } from './licenseServer';

async function body(req: IncomingMessage, limit = 64 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > limit) throw new Error('too-large');
    chunks.push(c as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

function send(res: ServerResponse, code: number, v: unknown): void {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(v));
}

/** routes: GET /v2/offer, POST /v2/register, /v2/envelope, /v2/control/{commit,reveal,skip}, /v2/status, /v2/key */
export function createLicenseHttpServer(ls: LicenseServer): Server {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://local');
      if (req.method === 'GET' && url.pathname === '/v2/offer') return send(res, 200, offerToWire(ls.offer()));
      if (req.method !== 'POST') return send(res, 404, { error: 'not-found' });
      const b = await body(req);
      let out: unknown;
      switch (url.pathname) {
        case '/v2/register': out = ls.register(b as never); break;
        case '/v2/envelope': out = await ls.envelope(String(b.sealed)); break;
        case '/v2/control/commit': out = ls.commit(b as never); break;
        case '/v2/control/reveal': out = ls.reveal(b as never); break;
        case '/v2/control/skip': out = ls.skip(b as never); break;
        case '/v2/status': out = ls.status(b as never); break;
        case '/v2/key': out = ls.key(hexToBytes(String(b.K))); break;
        default: return send(res, 404, { error: 'not-found' });
      }
      const isErr = typeof out === 'object' && out !== null && 'error' in out;
      return send(res, isErr ? 400 : 200, out);
    } catch {
      return send(res, 400, { error: 'bad-request' });
    }
  });
}
