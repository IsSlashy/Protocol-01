/**
 * HTTP handlers of our relayer and our mirror (Node only; the Next.js routes
 * apps/web/app/api/v2/relay and /mirror call these). Principal goal (c): the
 * client IP reaches only the relayer's in-memory limiter of the current window;
 * nothing here logs or stores it. The mirror answers only by epoch number.
 */
import { OHTTP_LIMIT_KEY, type Relayer } from '../relayer/index';
import type { Mirror } from '../mirror/index';
import { MEDIA_KEYS, MEDIA_RES, type Gateway } from '../ohttp/index';
import { decodeRequest as decodeBRequest, encodeResponse as encodeBResponse } from '../ohttp/bhttp';
import { MIGRATE_PATH, RELAY_PATH, SWEEP_PATH } from '../transport/http';
import { padZeros, READ_PATH, responseBucket } from '../transport/ohttpRead';
import { handleRead, type ReadGuard } from './read';
import type { PowGate, PowRefusal } from '../pow';
export { createPowGate, powSecretFromHex, POW_HEADER, POW_PATH, type PowGate } from '../pow';

export interface HttpReply { status: number; body: Uint8Array | string; contentType: string }

/** WP10c (point 47b): a refused proof of work: 428 with the bucket's shared challenge (nothing about the body) */
export function powRefusal(g: PowGate, why: PowRefusal): HttpReply {
  return { status: 428, body: JSON.stringify({ error: why, ...g.challenge() }), contentType: 'application/json' };
}

const bin = (b: Uint8Array): HttpReply => ({ status: 200, body: b, contentType: 'application/octet-stream' });
const err = (status: number, m: string): HttpReply => ({ status, body: JSON.stringify({ error: m }), contentType: 'application/json' });

export async function handleRelay(relayer: Relayer, submitterKey: Uint8Array, req: { method: string; ip: string; body?: Uint8Array }): Promise<HttpReply> {
  if (req.method === 'GET') return bin(submitterKey);
  if (req.method !== 'POST') return err(405, 'method');
  // every POST, whatever its body, gets the same fixed-size acknowledgment after the same delay
  return bin(await relayer.submit(req.ip, req.body ?? new Uint8Array()));
}

/** POST one migrate_v1 request: the same fixed acknowledgment after the same delay. */
export async function handleMigrate(relayer: Relayer, req: { method: string; ip: string; body?: Uint8Array }): Promise<HttpReply> {
  if (req.method !== 'POST') return err(405, 'method');
  return bin(await relayer.migrate(req.ip, req.body ?? new Uint8Array()));
}

/** POST one sweep_migrate request (era and X of a migration PDA): the same fixed acknowledgment after the same delay. */
export async function handleSweep(relayer: Relayer, req: { method: string; ip: string; body?: Uint8Array }): Promise<HttpReply> {
  if (req.method !== 'POST') return err(405, 'method');
  return bin(await relayer.sweep(req.ip, req.body ?? new Uint8Array()));
}

/** WP10c: GET ?id=<32 hex> (jobIdOf of the sender's own statement): its state and queue position, nothing else */
export function handleStatus(relayer: Relayer, query: URLSearchParams): HttpReply {
  const id = query.get('id') ?? '';
  if (!/^[0-9a-f]{32}$/.test(id)) return err(400, 'id');
  return { status: 200, body: JSON.stringify(relayer.status(id)), contentType: 'application/json' };
}

export async function handleMirror(mirror: Mirror, query: URLSearchParams): Promise<HttpReply> {
  if (query.get('last') !== null) {
    try {
      return { status: 200, body: JSON.stringify({ epoch: (await mirror.lastCompletedEpoch()).toString() }), contentType: 'application/json' };
    } catch (x) {
      // 2026-10-07: an RPC error behind ?last=1 answered a bare 500 (production log 14:11:14Z); it is the same transient
      // failure as a window build, so 503 like there: the wallet retries it (no client data in this line)
      console.warn(`mirror: last: ${((x as Error).message ?? '').slice(0, 200)}`);
      return err(503, 'mirror busy');
    }
  }
  const e = query.get('epoch');
  if (e === null || !/^\d{1,19}$/.test(e)) return err(400, 'epoch');
  try {
    return bin(await mirror.window(BigInt(e)));
  } catch (x) {
    const m = (x as Error).message ?? '';
    if (/not completed/.test(m)) return err(404, 'epoch not completed');
    // WP10c: an internal failure (an RPC error while building the window) is not 'not completed': 503, so the wallet
    // retries, and the operator sees why (no client data in this line)
    console.warn(`mirror: epoch ${e}: ${m.slice(0, 200)}`);
    return err(503, 'mirror busy');
  }
}

/**
 * The OHTTP gateway (RFC 9458) in front of the relayer: it gets the encapsulated
 * request and no client address (the third-party relay holds that). The limiter
 * of this path is one global bucket, never per client.
 */
export { OHTTP_LIMIT_KEY };

export async function handleOhttp(gateway: Gateway, relayer: Relayer, submitterKey: Uint8Array, encRequest: Uint8Array): Promise<HttpReply> {
  let d: Awaited<ReturnType<Gateway['decapsulate']>>;
  let inner: ReturnType<typeof decodeBRequest>;
  try {
    d = await gateway.decapsulate(encRequest);
    inner = decodeBRequest(d.request);
  } catch {
    return { status: 400, body: new Uint8Array(0), contentType: MEDIA_RES };
  }
  const body0 = inner.method === 'POST' ? inner.body : undefined;
  const r = inner.path === RELAY_PATH
    ? await handleRelay(relayer, submitterKey, { method: inner.method, ip: OHTTP_LIMIT_KEY, body: body0 })
    : inner.path === MIGRATE_PATH
      ? await handleMigrate(relayer, { method: inner.method, ip: OHTTP_LIMIT_KEY, body: body0 })
      : inner.path === SWEEP_PATH
        ? await handleSweep(relayer, { method: inner.method, ip: OHTTP_LIMIT_KEY, body: body0 })
        : err(404, 'path');
  const body = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body;
  const res = encodeBResponse({ status: r.status, headers: [['content-type', r.contentType]], body });
  return { status: 200, body: await d.respond(res), contentType: MEDIA_RES };
}

/**
 * Founder point 86: the OHTTP read gateway. The site's read relay forwards a sealed JSON-RPC read here, with no client
 * address; this opens it, answers only the read path (handleRead: the allow-list, the size and batch bounds, the
 * global caps), and pads the inner response to a size bucket before sealing it back, so the relay learns little from
 * sizes. Garbage is refused before anything else (400, empty).
 */
export interface ReadPath { upstream: (body: string) => Promise<{ status: number; body: string }>; guard: ReadGuard }

export async function handleOhttpRead(gateway: Gateway, read: ReadPath, encRequest: Uint8Array): Promise<HttpReply> {
  let d: Awaited<ReturnType<Gateway['decapsulate']>>;
  let inner: ReturnType<typeof decodeBRequest>;
  try {
    d = await gateway.decapsulate(encRequest);
    inner = decodeBRequest(d.request);
  } catch {
    return { status: 400, body: new Uint8Array(0), contentType: MEDIA_RES };
  }
  const r = inner.path === READ_PATH ? await handleRead(read, { method: inner.method, body: inner.body }) : err(404, 'path');
  const body = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body;
  const res = encodeBResponse({ status: r.status, headers: [['content-type', r.contentType]], body });
  return { status: 200, body: await d.respond(padZeros(res, responseBucket(res.length))), contentType: MEDIA_RES };
}

export function handleOhttpKeys(gateway: Gateway): HttpReply {
  return { status: 200, body: gateway.keysMedia, contentType: MEDIA_KEYS };
}
export { createReadGuard, createRelayLimiter, handleRead, READ_METHODS, readRelayToken, sameToken, type ReadGuard } from './read';
export { OHTTP_READ_PATH, READ_RELAY_HEADER } from '../transport/ohttpRead';
