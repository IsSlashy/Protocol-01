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

export interface HttpReply { status: number; body: Uint8Array | string; contentType: string }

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

export async function handleMirror(mirror: Mirror, query: URLSearchParams): Promise<HttpReply> {
  if (query.get('last') !== null) {
    return { status: 200, body: JSON.stringify({ epoch: (await mirror.lastCompletedEpoch()).toString() }), contentType: 'application/json' };
  }
  const e = query.get('epoch');
  if (e === null || !/^\d{1,19}$/.test(e)) return err(400, 'epoch');
  try {
    return bin(await mirror.window(BigInt(e)));
  } catch {
    return err(404, 'epoch not completed');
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

export function handleOhttpKeys(gateway: Gateway): HttpReply {
  return { status: 200, body: gateway.keysMedia, contentType: MEDIA_KEYS };
}
export { createReadGuard, handleRead, READ_METHODS, type ReadGuard } from './read';
