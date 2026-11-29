/**
 * Launch fix (founder 2026-10-07 point 73, risk R1): the mirror queries in their one canonical form, and how long
 * the edge keeps each answer. A completed epoch's window is built from finalized slots and never changes, so Vercel's
 * edge keeps it for a year and the worker serves each window about once per edge region; ?last moves every epoch
 * (about 3 min), so the edge keeps it a few seconds only. Errors are never cached. Any other query is refused before
 * it reaches the worker: it can carry nothing per wallet and cannot dodge the cache key of a window.
 */
import { decodeRange, parseRange, RANGE_MAX_BYTES, rangeQuery } from '@protocol-01/pool-core/mirror';

export const WINDOW_CACHE = 'public, max-age=31536000, s-maxage=31536000, immutable';
/**
 * privacy-2026-11 fix 9 (speed lever 4): 3 s, was 10 s. A page probes ?last every 2 s around the predicted move of the
 * grid (live/gridSync.ts), and the edge answered a lone wallet from its own earlier probe for up to 10 s after the window
 * completed. Modelled (__tests__/lib/lastCacheLag.test.ts, one wallet, move phases 0 to 8 s): the sync came up to 9.75 s
 * after the move (mean 5.8 s), now up to 3.75 s (mean 1.9 s). The cost, from the code paths: a lone page asks ?last on its
 * 20 s tick (a miss with either value) and a few probes an epoch, about 18 misses an epoch either way. Only a region
 * with many pages open shares the copy; there the worker sees at most one ?last per s-maxage, 28,800 a day per region
 * (was 8,640), each one function invocation, one worker request and one getSlot of the worker's RPC.
 */
export const LAST_CACHE = 'public, max-age=3, s-maxage=3';

/**
 * '?last=1', '?epoch=<n>' (decimal, no leading zero, at most 19 digits like the worker's own check), or
 * '?range=<from>-<to>' (rangeblocks-2026-10-17: an aligned range of 256 or 16 completed windows, pool-core
 * parseRange; cached like a window once the site checked its bytes), else null
 */
export function mirrorQuery(q: URLSearchParams): { query: string; cache: string; range?: { from: bigint; count: bigint } } | null {
  const keys = [...q.keys()];
  if (keys.length !== 1) return null;
  if (keys[0] === 'last') return q.get('last') === '1' ? { query: '?last=1', cache: LAST_CACHE } : null;
  if (keys[0] === 'range') {
    const r = parseRange(q.get('range') ?? '');
    return r ? { query: `?range=${rangeQuery(r.from, r.count)}`, cache: WINDOW_CACHE, range: r } : null;
  }
  const e = keys[0] === 'epoch' ? q.get('epoch') ?? '' : '';
  return /^(0|[1-9]\d{0,18})$/.test(e) ? { query: `?epoch=${e}`, cache: WINDOW_CACHE } : null;
}

/**
 * rangeblocks: a range answered 200 is cached a year, so its bytes are checked here first (decodeRange: the range
 * asked, every window whole and of its epoch); bytes that fail answer 422, never cached (not retried: the wallet asks
 * the next size down, then single windows)
 */
export async function checkedRange(r: Response, range: { from: bigint; count: bigint }): Promise<Response> {
  if (r.status !== 200) return r;
  const b = new Uint8Array(await r.arrayBuffer());
  // the worker refuses a range over the cap (413); a larger answer here would fail Vercel's 4.5 MB response limit
  if (b.length > RANGE_MAX_BYTES) return new Response(JSON.stringify({ error: 'mirror range too large' }), { status: 413, headers: { 'content-type': 'application/json' } });
  try {
    decodeRange(b, range.from, range.count);
  } catch {
    return new Response(JSON.stringify({ error: 'mirror range refused' }), { status: 422, headers: { 'content-type': 'application/json' } });
  }
  return new Response(b, { status: 200, headers: r.headers });
}

/** the answer with its cache rule: only a 200 is cached */
export function withMirrorCache(r: Response, cache: string): Response {
  const headers = new Headers(r.headers);
  headers.set('cache-control', r.status === 200 ? cache : 'no-store');
  return new Response(r.body, { status: r.status, headers });
}
