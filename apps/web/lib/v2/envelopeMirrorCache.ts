/**
 * F5 (v1 ops lane, 2026-11-30): the edge cache of the envelope mirror. The classic mirror keeps WINDOW_CACHE (a year,
 * immutable, mirrorCache.ts) and is not changed here. The envelope deployment builds its windows on Vercel from one
 * RPC, so a window is cached only when
 *   1. every epoch it holds ended at least FINALITY_MARGIN epochs before the last completed one (the finalized
 *      signature index of an RPC can trail its finalized slot),
 *   2. its bytes decode as the window or the range asked (decodeWindow with the epoch, decodeRange, RANGE_MAX_BYTES),
 *   3. and, when a second RPC is configured (STYX_ENVELOPE_CHECK_RPC_URL), that RPC built the same bytes.
 * A window that passes the three is kept a day at the edge (CHECKED_CACHE); without a second RPC, an hour
 * (SINGLE_CACHE). Anything else is served with no-store, including a check slower than CHECK_TIMEOUT_MS. A wrong
 * window can live a day at most, never a year.
 */
import { decodeRange, decodeWindow, RANGE_MAX_BYTES, type Mirror } from '@protocol-01/pool-core/mirror';
import { handleMirror } from '@protocol-01/pool-core/envelope/server';
import { LAST_CACHE, mirrorQuery } from './mirrorCache';

export const CHECKED_CACHE = 'public, max-age=3600, s-maxage=86400';
export const SINGLE_CACHE = 'public, max-age=300, s-maxage=3600';
export const NO_STORE = 'no-store';
export const FINALITY_MARGIN = 2n;

export type EnvelopeQuery = NonNullable<ReturnType<typeof mirrorQuery>>;
type Reply = { status: number; body: Uint8Array | string; contentType: string };

export interface EnvelopeMirrorSources {
  primary: () => Promise<Mirror>;
  /** the second RPC's mirror, absent when the cross-check is off */
  check?: () => Promise<Mirror>;
  /** the cross-check gives up after this long and the answer goes out with no-store (default CHECK_TIMEOUT_MS) */
  checkTimeoutMs?: number;
  warn?: (line: string) => void;
}

/** under the route's maxDuration (90 s) with the primary build in front of it; a slow public RPC must not cost a 504 */
export const CHECK_TIMEOUT_MS = 20_000;

const bytesOf = (b: Uint8Array | string) => (typeof b === 'string' ? new TextEncoder().encode(b) : b);
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

function respond(r: Reply, cache: string): Response {
  return new Response(r.body as BodyInit, { status: r.status, headers: { 'content-type': r.contentType, 'cache-control': cache } });
}

function refused(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), { status, headers: { 'content-type': 'application/json', 'cache-control': NO_STORE } });
}

/** the newest epoch a window or range query holds; null for ?last */
export function newestEpoch(q: EnvelopeQuery): bigint | null {
  if (q.range) return q.range.from + q.range.count - 1n;
  const m = /^\?epoch=(\d+)$/.exec(q.query);
  return m ? BigInt(m[1]) : null;
}

/** the bytes are the window or the range asked, else the status that refuses them */
export function shapeError(q: EnvelopeQuery, b: Uint8Array): { status: number; error: string } | null {
  if (q.range) {
    if (b.length > RANGE_MAX_BYTES) return { status: 413, error: 'mirror range too large' };
    try { decodeRange(b, q.range.from, q.range.count); } catch { return { status: 422, error: 'mirror range refused' }; }
    return null;
  }
  try {
    if (decodeWindow(b).epoch !== newestEpoch(q)) return { status: 422, error: 'mirror window refused' };
  } catch { return { status: 422, error: 'mirror window refused' }; }
  return null;
}

/** One envelope mirror answer with its cache rule (see the module note). */
export async function envelopeMirrorReply(q: EnvelopeQuery, src: EnvelopeMirrorSources): Promise<Response> {
  const params = new URLSearchParams(q.query.slice(1));
  const primary = await src.primary();
  const reply: Reply = await handleMirror(primary, params);
  const newest = newestEpoch(q);
  if (newest === null) return respond(reply, reply.status === 200 ? LAST_CACHE : NO_STORE);
  if (reply.status !== 200) return respond(reply, NO_STORE);
  const bytes = bytesOf(reply.body);
  const bad = shapeError(q, bytes);
  if (bad) return refused(bad.status, bad.error);
  if (newest + FINALITY_MARGIN > await primary.lastCompletedEpoch()) return respond(reply, NO_STORE);
  if (!src.check) return respond(reply, SINGLE_CACHE);
  let second: Reply;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const check = src.check;
    second = await Promise.race([
      (async () => handleMirror(await check(), params))(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('check timeout')), src.checkTimeoutMs ?? CHECK_TIMEOUT_MS); }),
    ]);
  } catch {
    return respond(reply, NO_STORE);
  } finally {
    clearTimeout(timer);
  }
  if (second.status !== 200) return respond(reply, NO_STORE);
  if (!sameBytes(bytes, bytesOf(second.body))) {
    // no client data in this line: the query is the same for every wallet
    src.warn?.(`envelope mirror: the second RPC disagrees on ${q.query.slice(1)}`);
    return respond(reply, NO_STORE);
  }
  return respond(reply, CHECKED_CACHE);
}
