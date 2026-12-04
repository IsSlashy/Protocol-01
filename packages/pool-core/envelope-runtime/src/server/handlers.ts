/**
 * HTTP handlers of our relayer and our mirror (Node only; the Next.js routes
 * apps/web/app/api/v2/relay and /mirror call these). Principal goal (c): the
 * client IP reaches only the relayer's in-memory limiter of the current window;
 * nothing here logs or stores it. The mirror answers only by epoch number (one, or an aligned range of them).
 */
import { NOT_READY_BODY, NOT_READY_STATUS, NotReadyError, OHTTP_LIMIT_KEY, type JobStatus, type Relayer } from '../relayer/index';
import { mirrorRange, parseRange, type Mirror } from '../../../src/mirror/index';
import { MEDIA_KEYS, MEDIA_RES, type Gateway } from '../../../src/ohttp/index';
import { decodeRequest as decodeBRequest, encodeResponse as encodeBResponse } from '../../../src/ohttp/bhttp';
import { MIGRATE_PATH, RELAY_PATH, SWEEP_PATH } from '../transport/http';
import { JOB_STATUS_METHOD, LINK_GENERATION_HEADER, padZeros, READ_PATH, responseBucket } from '../transport/ohttpRead';
import { handleRead, type ReadGuard } from './read';
import { handleLinkPost, type LinkStore } from './links';
import { handleXLockPost, type XLockStore } from './xlock';
import { base64url } from '../notes';
import { LINK_GET_METHOD, LINK_PATH } from '../shortLink';
import { XLOCK_APP_METHOD, XLOCK_PATH, XLOCK_PICKUP_METHOD } from '../xlock';
import type { PowGate, PowRefusal } from '../pow';
export { createPowGate, powSecretFromHex, POW_HEADER, POW_PATH, type PowGate } from '../pow';

export interface HttpReply { status: number; body: Uint8Array | string; contentType: string }

/** WP10c (point 47b): a refused proof of work: 428 with the bucket's shared challenge (nothing about the body) */
export function powRefusal(g: PowGate, why: PowRefusal): HttpReply {
  return { status: 428, body: JSON.stringify({ error: why, ...g.challenge() }), contentType: 'application/json' };
}

const bin = (b: Uint8Array): HttpReply => ({ status: 200, body: b, contentType: 'application/octet-stream' });
const err = (status: number, m: string): HttpReply => ({ status, body: JSON.stringify({ error: m }), contentType: 'application/json' });

/** w1fix: the ack, or the "not ready" answer (503, the ack's size and content type) while the worker catches up */
async function acked(p: Promise<Uint8Array>): Promise<HttpReply> {
  try {
    return bin(await p);
  } catch (e) {
    if (e instanceof NotReadyError) return { status: NOT_READY_STATUS, body: NOT_READY_BODY, contentType: 'application/octet-stream' };
    throw e;
  }
}

export async function handleRelay(relayer: Relayer, submitterKey: Uint8Array, req: { method: string; ip: string; body?: Uint8Array }): Promise<HttpReply> {
  if (req.method === 'GET') return bin(submitterKey);
  if (req.method !== 'POST') return err(405, 'method');
  // every POST, whatever its body, gets the same fixed-size acknowledgment after the same delay
  return acked(relayer.submit(req.ip, req.body ?? new Uint8Array()));
}

/** POST one migrate_v1 request: the same fixed acknowledgment after the same delay. */
export async function handleMigrate(relayer: Relayer, req: { method: string; ip: string; body?: Uint8Array }): Promise<HttpReply> {
  if (req.method !== 'POST') return err(405, 'method');
  return acked(relayer.migrate(req.ip, req.body ?? new Uint8Array()));
}

/** POST one sweep_migrate request (era and X of a migration PDA): the same fixed acknowledgment after the same delay. */
export async function handleSweep(relayer: Relayer, req: { method: string; ip: string; body?: Uint8Array }): Promise<HttpReply> {
  if (req.method !== 'POST') return err(405, 'method');
  return acked(relayer.sweep(req.ip, req.body ?? new Uint8Array()));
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
  // rangeblocks-2026-10-17: ?range=<from>-<to>, an aligned range of completed windows (mirror/index.ts encodeRange)
  const rq = query.get('range');
  if (rq !== null) {
    const r = parseRange(rq);
    if (!r) return err(400, 'range');
    try {
      return bin(await mirrorRange(mirror, r.from, r.count));
    } catch (x) {
      const m = (x as Error).message ?? '';
      if (/not completed/.test(m)) return err(404, 'range not completed');
      if (/too large/.test(m)) return err(413, 'range too large');
      console.warn(`mirror: range ${rq}: ${m.slice(0, 200)}`);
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

/**
 * `links` (short links, server/links.ts): a put or a delete arrives here sealed and padded like a submission; so does a
 * lock put, cancel or claim of `xlock` (the X lock, server/xlock.ts)
 */
export async function handleOhttp(gateway: Gateway, relayer: Relayer, submitterKey: Uint8Array, encRequest: Uint8Array, links?: LinkStore, xlock?: XLockStore): Promise<HttpReply> {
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
        : inner.path === LINK_PATH && links
          ? await handleLinkPost(links, { method: inner.method, body: body0 })
          : inner.path === XLOCK_PATH && xlock
            ? await handleXLockPost(xlock, { method: inner.method, body: body0 })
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
export interface ReadPath {
  upstream: (body: string) => Promise<{ status: number; body: string }>;
  guard: ReadGuard;
  /** speed2-2026-10-15 item 4: the relayer's job status (relayer/index.ts status), answered here, never upstream */
  status?: (id: string) => JobStatus;
  /** short links (server/links.ts): a read of one, answered here, never upstream */
  links?: LinkStore;
  /** the X lock (server/xlock.ts): an integrator's public X app data and a released box, answered here, never upstream */
  xlock?: XLockStore;
}

const JOB_STATES = new Set(['queued', 'running', 'landed', 'refused', 'failed', 'discreet', 'unknown']);

/** the job status call (transport/ohttpRead.ts sealedJobStatus): its JSON-RPC id and the job id, else null */
function jobStatusCall(req: { method: string; body?: Uint8Array }): { rpcId: number | string | null; job: string } | null {
  if (req.method !== 'POST' || !req.body || req.body.length > 1_024) return null;
  let c: { method?: unknown; id?: unknown; params?: unknown };
  try { c = JSON.parse(new TextDecoder().decode(req.body)) as typeof c; } catch { return null; }
  if (!c || typeof c !== 'object' || Array.isArray(c) || c.method !== JOB_STATUS_METHOD) return null;
  const rpcId = typeof c.id === 'number' || (typeof c.id === 'string' && c.id.length <= 32) ? c.id : null;
  return { rpcId, job: Array.isArray(c.params) && typeof c.params[0] === 'string' ? c.params[0] : '' };
}

/**
 * The answer to a job status call. Every field is bounded (a known state, a number, a short reason, a signature), so
 * every outcome, an unknown job and a refused call included, fits the smallest response bucket: one sealed size.
 */
function jobStatusReply(read: ReadPath, call: { rpcId: number | string | null; job: string }): HttpReply {
  const s = read.status && /^[0-9a-f]{32}$/.test(call.job) ? read.status(call.job) : null;
  const result = s && JOB_STATES.has(s.state) ? {
    state: s.state,
    ...(Number.isSafeInteger(s.position) ? { position: s.position } : {}),
    ...(typeof s.reason === 'string' ? { reason: s.reason.replace(/[^\x20-\x7e]/g, '').slice(0, 64) } : {}),
    ...(typeof s.signature === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,88}$/.test(s.signature) ? { signature: s.signature } : {}),
  } : null;
  const body = result ? { jsonrpc: '2.0', id: call.rpcId, result } : { jsonrpc: '2.0', id: call.rpcId, error: { code: -32601, message: 'no job status here' } };
  return { status: 200, body: JSON.stringify(body), contentType: 'application/json' };
}

/** a short link's read (transport/shortLink.ts sealedLinkGet): its JSON-RPC id and the id asked, else null */
function linkGetCall(req: { method: string; body?: Uint8Array }): { rpcId: number | string | null; id: string } | null {
  if (req.method !== 'POST' || !req.body || req.body.length > 1_024) return null;
  let c: { method?: unknown; id?: unknown; params?: unknown };
  try { c = JSON.parse(new TextDecoder().decode(req.body)) as typeof c; } catch { return null; }
  if (!c || typeof c !== 'object' || Array.isArray(c) || c.method !== LINK_GET_METHOD) return null;
  const rpcId = typeof c.id === 'number' || (typeof c.id === 'string' && c.id.length <= 32) ? c.id : null;
  return { rpcId, id: Array.isArray(c.params) && typeof c.params[0] === 'string' ? c.params[0] : '' };
}

/**
 * The answer to a short link's read: the stored blob, or random bytes of its size when the link is missing, expired
 * or malformed (server/links.ts get), so found, missing and expired leave the gateway at one size. Only a gateway
 * with no link store, or a read path over its caps, answers an error.
 */
async function linkGetReply(read: ReadPath, call: { rpcId: number | string | null; id: string }): Promise<HttpReply> {
  const no = (message: string) => ({ status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: call.rpcId, error: { code: -32601, message } }), contentType: 'application/json' });
  if (!read.links) return no('no short links here');
  if (read.guard.enter() !== 'ok') return no('busy');
  try {
    return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: call.rpcId, result: base64url(await read.links.get(call.id)) }), contentType: 'application/json' };
  } catch {
    return no('busy');
  } finally {
    read.guard.leave();
  }
}

/** an X lock read (transport/xlock.ts): its JSON-RPC id, method and one string parameter, else null */
function xlockCall(req: { method: string; body?: Uint8Array }): { rpcId: number | string | null; method: string; param: string } | null {
  if (req.method !== 'POST' || !req.body || req.body.length > 1_024) return null;
  let c: { method?: unknown; id?: unknown; params?: unknown };
  try { c = JSON.parse(new TextDecoder().decode(req.body)) as typeof c; } catch { return null; }
  if (!c || typeof c !== 'object' || Array.isArray(c) || (c.method !== XLOCK_APP_METHOD && c.method !== XLOCK_PICKUP_METHOD)) return null;
  const rpcId = typeof c.id === 'number' || (typeof c.id === 'string' && c.id.length <= 32) ? c.id : null;
  return { rpcId, method: c.method, param: Array.isArray(c.params) && typeof c.params[0] === 'string' ? c.params[0].slice(0, 64) : '' };
}

/**
 * The answer to an X lock read: the app data (public: the client id, the redirect URI, X's authorize page), or a box
 * by its pickup id, the box or random bytes of its size (server/xlock.ts pickup), so a pickup answers one size.
 */
function xlockReply(read: ReadPath, call: { rpcId: number | string | null; method: string; param: string }): HttpReply {
  const reply = (body: object) => ({ status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: call.rpcId, ...body }), contentType: 'application/json' });
  const no = (message: string) => reply({ error: { code: -32601, message } });
  if (!read.xlock) return no('no x lock here');
  if (read.guard.enter() !== 'ok') return no('busy');
  try {
    if (call.method === XLOCK_PICKUP_METHOD) return reply({ result: base64url(read.xlock.pickup(call.param)) });
    const app = read.xlock.app(call.param);
    return app ? reply({ result: app }) : no('no x app for this integrator');
  } finally {
    read.guard.leave();
  }
}

export async function handleOhttpRead(gateway: Gateway, read: ReadPath, encRequest: Uint8Array): Promise<HttpReply> {
  let d: Awaited<ReturnType<Gateway['decapsulate']>>;
  let inner: ReturnType<typeof decodeBRequest>;
  try {
    d = await gateway.decapsulate(encRequest);
    inner = decodeBRequest(d.request);
  } catch {
    return { status: 400, body: new Uint8Array(0), contentType: MEDIA_RES };
  }
  const call = inner.path === READ_PATH ? jobStatusCall({ method: inner.method, body: inner.body }) : null;
  const linkCall = inner.path === READ_PATH && !call ? linkGetCall({ method: inner.method, body: inner.body }) : null;
  const lockCall = inner.path === READ_PATH && !call && !linkCall ? xlockCall({ method: inner.method, body: inner.body }) : null;
  const r = call ? jobStatusReply(read, call)
    : linkCall ? await linkGetReply(read, linkCall)
      : lockCall ? xlockReply(read, lockCall)
        : inner.path === READ_PATH ? await handleRead(read, { method: inner.method, body: inner.body }) : err(404, 'path');
  const body = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body;
  const res = encodeBResponse({ status: r.status, headers: [['content-type', r.contentType]], body });
  const size = responseBucket(res.length);
  // F10: the short-link store generation, in the zeros this answer is padded with anyway: the bucket is the one of the
  // answer without it, and an answer with no room for it goes without it, so no size ever changes
  const gen = read.links?.generation();
  const withGen = gen ? encodeBResponse({ status: r.status, headers: [['content-type', r.contentType], [LINK_GENERATION_HEADER, gen]], body }) : null;
  return { status: 200, body: await d.respond(padZeros(withGen && withGen.length <= size ? withGen : res, size)), contentType: MEDIA_RES };
}

export function handleOhttpKeys(gateway: Gateway): HttpReply {
  return { status: 200, body: gateway.keysMedia, contentType: MEDIA_KEYS };
}
export { createLinkStore, handleLinkPost, LINK_RECORD_BYTES, type LinkStore } from './links';
export { createXClient, createXLockStore, handleXLockPost, LOCK_RECORD_BYTES, xAppsFromEnv, type XApp, type XClient, type XLockStore } from './xlock';
export { createReadGuard, createRelayLimiter, handleRead, READ_CALL_WEIGHT, READ_METHODS, READ_PER_HOUR_DEFAULT, readRelayToken, readWeight, sameToken, type ReadGuard } from './read';
export { OHTTP_READ_PATH, READ_RELAY_HEADER } from '../transport/ohttpRead';
