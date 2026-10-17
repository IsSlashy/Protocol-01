/**
 * The relayer as its own Node HTTP service, apart from the Vercel site (founder
 * decision 2026-10-04 point 10 (e)): if it goes down, styx.cash and the v1
 * flows keep working. Slow-loris and oversized requests are cut by time and
 * size limits before any handler runs. With ipMode 'none' (behind Tor, or
 * whenever the operator wants it) the socket address is never read: the
 * direct path then shares one global bucket, as the OHTTP path always does.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Relayer } from '../relayer/index';
import type { Mirror } from '../mirror/index';
import type { Gateway } from '../ohttp/index';
import { handleMigrate, handleMirror, handleOhttp, handleOhttpKeys, handleOhttpRead, handleRelay, handleSweep, type HttpReply, handleStatus, powRefusal, type ReadPath } from './handlers';
import { sameToken } from './read';
import type { LinkStore } from './links';
import type { XLockStore } from './xlock';
import { OHTTP_READ_PATH, READ_RELAY_HEADER } from '../transport/ohttpRead';
import { POW_HEADER, POW_PATH, type PowGate } from '../pow';
import { POW_LIMIT_KEY } from '../relayer/index';

export interface NodeServerConfig {
  relayer: Relayer;
  submitterKey: Uint8Array;
  mirror?: Mirror;
  gateway?: Gateway;
  /** 'socket': the direct path's in-memory limiter reads the socket address (never stored); 'none': never read */
  ipMode: 'socket' | 'none';
  /** largest request body accepted (a padded submission or its OHTTP encapsulation) */
  maxBodyBytes: number;
  /** whole request (headers and body) must arrive within this */
  requestTimeoutMs: number;
  headersTimeoutMs: number;
  maxConnections: number;
  /** WP10c (point 47b): the anonymous proof of work, checked on every POST before any handler runs */
  pow?: PowGate;
  /**
   * Point 86: the OHTTP read gateway (OHTTP_READ_PATH), with the gateway above. A read needs no proof of work: the
   * site's relay limits reads per address before it forwards, and `relayToken` (server/read.ts readRelayToken), when
   * set, keeps every other caller out; the read path's own guards (allow-list, sizes, global caps) apply after it.
   */
  read?: ReadPath & { relayToken?: string | null };
  /** how long an idle keep-alive connection stays open (KEEP_ALIVE_MS by default) */
  keepAliveTimeoutMs?: number;
  /**
   * Short links (server/links.ts, founder 2026-10-16), through the OHTTP gateway only: a put or a delete is one more
   * sealed POST (the proof of work below), a read one more sealed read. No plain route: this server never sees a
   * short link's id beside an address.
   */
  links?: LinkStore;
  /** the X lock (server/xlock.ts, founder 2026-10-17), through the OHTTP gateway only, as the short links */
  xlock?: XLockStore;
}

export const GLOBAL_DIRECT_KEY = 'direct-global';

/**
 * keepalive-2026-10-15 (founder go): how long the worker keeps an idle connection of its host's edge open. The worker
 * closed them after 2 s (WP9, no stated reason); an edge that keeps its pooled connections longer can then write a
 * request onto a connection the worker is closing, and answers 502 (speedstudy-after 6b: 11 x 502 and 7 x 503 of 13,731
 * sealed reads since the 1 s polls). Railway documents a 60 s idle timeout for HTTP/1.1 (client side; its pool toward
 * the worker is not documented); community reports of this 502 pattern raise keepAliveTimeout above it, so the edge
 * closes first (local reproduction: reports/keepalive.md). headersTimeout and requestTimeout still bound every request
 * once its first byte arrives (Node 22 does not count the idle time between requests against them, and refuses a
 * headersTimeout above requestTimeout), so a slow client is still cut after 5 s and 10 s.
 */
export const KEEP_ALIVE_MS = 65_000;

function readBody(req: IncomingMessage, max: number, deadlineMs: number): Promise<Uint8Array | null> {
  return new Promise((resolve) => {
    const parts: Buffer[] = [];
    let n = 0;
    let done = false;
    const finish = (v: Uint8Array | null) => { if (done) return; done = true; clearTimeout(t); resolve(v); };
    const t = setTimeout(() => { req.destroy(); finish(null); }, deadlineMs);
    const declared = Number(req.headers['content-length'] ?? NaN);
    if (Number.isFinite(declared) && declared > max) { req.destroy(); finish(null); return; }
    req.on('data', (c: Buffer) => {
      n += c.length;
      if (n > max) { req.destroy(); finish(null); return; }
      parts.push(c);
    });
    req.on('end', () => finish(new Uint8Array(Buffer.concat(parts))));
    req.on('error', () => finish(null));
    req.on('close', () => finish(null));
  });
}

function send(res: ServerResponse, r: HttpReply) {
  const body = typeof r.body === 'string' ? Buffer.from(r.body) : Buffer.from(r.body);
  res.writeHead(r.status, { 'content-type': r.contentType, 'cache-control': 'no-store', 'content-length': body.length });
  res.end(body);
}

export function createRelayerHttpServer(cfg: NodeServerConfig): Server {
  // the timeouts are checked every connectionsCheckingInterval: keep it short so a slow-loris socket is cut in time
  const server = createServer({ requestTimeout: cfg.requestTimeoutMs, headersTimeout: cfg.headersTimeoutMs, connectionsCheckingInterval: Math.min(500, cfg.headersTimeoutMs) }, async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://relayer.invalid');
      const method = req.method ?? 'GET';
      // with the proof of work on, the IP-less direct path no longer shares the small per-key bucket (one spammer
      // blocked everyone): the work itself paces it, under the global admission caps
      const ip = cfg.ipMode === 'socket' ? (req.socket.remoteAddress ?? GLOBAL_DIRECT_KEY) : cfg.pow ? POW_LIMIT_KEY : GLOBAL_DIRECT_KEY;
      const body = method === 'POST' ? await readBody(req, cfg.maxBodyBytes, cfg.requestTimeoutMs) : undefined;
      if (method === 'POST' && body === null) { if (!res.headersSent && !res.destroyed) send(res, { status: 413, body: '', contentType: 'text/plain' }); return; }
      if (url.pathname === POW_PATH) return cfg.pow ? send(res, { status: 200, body: JSON.stringify(cfg.pow.challenge()), contentType: 'application/json' }) : send(res, { status: 404, body: '', contentType: 'text/plain' });
      // point 86: the read gateway answers only the site's relay (its token), before the proof of work it does not need
      if (url.pathname === OHTTP_READ_PATH) {
        if (!cfg.gateway || !cfg.read || method !== 'POST') return send(res, { status: 404, body: '', contentType: 'text/plain' });
        const h = req.headers[READ_RELAY_HEADER];
        if (cfg.read.relayToken && !sameToken(Array.isArray(h) ? h[0] : h, cfg.read.relayToken)) return send(res, { status: 403, body: '', contentType: 'text/plain' });
        // speed2-2026-10-15 item 4: the OHTTP route's job status is one more sealed read (no proof of work)
        return send(res, await handleOhttpRead(cfg.gateway, { ...cfg.read, status: (id) => cfg.relayer.status(id), links: cfg.links, xlock: cfg.xlock }, body ?? new Uint8Array()));
      }
      if (cfg.pow && method === 'POST') {
        const h = req.headers[POW_HEADER];
        const why = cfg.pow.check(Array.isArray(h) ? h[0] : h, body ?? new Uint8Array());
        if (why) return send(res, powRefusal(cfg.pow, why));
      }
      switch (url.pathname) {
        case '/api/v2/relay': return send(res, await handleRelay(cfg.relayer, cfg.submitterKey, { method, ip, body: body ?? undefined }));
        case '/api/v2/migrate': return send(res, await handleMigrate(cfg.relayer, { method, ip, body: body ?? undefined }));
        case '/api/v2/sweep': return send(res, await handleSweep(cfg.relayer, { method, ip, body: body ?? undefined }));
        case '/api/v2/status': return send(res, handleStatus(cfg.relayer, url.searchParams));
        case '/api/v2/mirror':
          if (!cfg.mirror) return send(res, { status: 404, body: '', contentType: 'text/plain' });
          return send(res, await handleMirror(cfg.mirror, url.searchParams));
        case '/api/v2/ohttp':
          if (!cfg.gateway || method !== 'POST') return send(res, { status: 404, body: '', contentType: 'text/plain' });
          return send(res, await handleOhttp(cfg.gateway, cfg.relayer, cfg.submitterKey, body ?? new Uint8Array(), cfg.links, cfg.xlock));
        case '/api/v2/ohttp-keys':
          if (!cfg.gateway) return send(res, { status: 404, body: '', contentType: 'text/plain' });
          return send(res, handleOhttpKeys(cfg.gateway));
        default: return send(res, { status: 404, body: '', contentType: 'text/plain' });
      }
    } catch {
      if (!res.headersSent && !res.destroyed) send(res, { status: 500, body: '', contentType: 'text/plain' });
    }
  });
  server.requestTimeout = cfg.requestTimeoutMs;
  server.headersTimeout = cfg.headersTimeoutMs;
  server.keepAliveTimeout = cfg.keepAliveTimeoutMs ?? KEEP_ALIVE_MS;
  server.maxConnections = cfg.maxConnections;
  server.maxHeadersCount = 32;
  return server;
}
