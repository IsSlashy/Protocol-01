/**
 * Launch fix (founder 2026-10-07 point 73, risk R1): the two mirror queries in their one canonical form, and how long
 * the edge keeps each answer. A completed epoch's window is built from finalized slots and never changes, so Vercel's
 * edge keeps it for a year and the worker serves each window about once per edge region; ?last moves every epoch
 * (about 3 min), so the edge keeps it a few seconds only. Errors are never cached. Any other query is refused before
 * it reaches the worker: it can carry nothing per wallet and cannot dodge the cache key of a window.
 */
export const WINDOW_CACHE = 'public, max-age=31536000, s-maxage=31536000, immutable';
export const LAST_CACHE = 'public, max-age=10, s-maxage=10';

/** '?last=1' or '?epoch=<n>' (decimal, no leading zero, at most 19 digits like the worker's own check), or null */
export function mirrorQuery(q: URLSearchParams): { query: string; cache: string } | null {
  const keys = [...q.keys()];
  if (keys.length !== 1) return null;
  if (keys[0] === 'last') return q.get('last') === '1' ? { query: '?last=1', cache: LAST_CACHE } : null;
  const e = keys[0] === 'epoch' ? q.get('epoch') ?? '' : '';
  return /^(0|[1-9]\d{0,18})$/.test(e) ? { query: `?epoch=${e}`, cache: WINDOW_CACHE } : null;
}

/** the answer with its cache rule: only a 200 is cached */
export function withMirrorCache(r: Response, cache: string): Response {
  const headers = new Headers(r.headers);
  headers.set('cache-control', r.status === 200 ? cache : 'no-store');
  return new Response(r.body, { status: r.status, headers });
}
