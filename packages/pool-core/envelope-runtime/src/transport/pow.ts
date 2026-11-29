/**
 * WP10c (founder point 47b): the client side of the anonymous proof of work. Wraps a FetchLike: every POST to a v2
 * relayer path first reads the bucket's shared challenge (GET /api/v2/pow at the same origin, the same answer for
 * every client, cached for its bucket), solves it for the exact body (in a Web Worker in the browser), and sends the
 * solution in one header. A 428 answer carries the current challenge: the client re-solves once and sends again.
 * Nothing per-client is requested or sent: no cookie, no id, no address.
 */
import { POW_HEADER, POW_PATH, type PowChallenge } from '../pow';
import type { FetchLike } from './http';

export type PowSolver = (ch: PowChallenge, body: Uint8Array) => Promise<string>;

const POW_POSTS = ['/api/v2/relay', '/api/v2/migrate', '/api/v2/sweep', '/api/v2/ohttp'];

export function powFetch(inner: FetchLike, solve: PowSolver): FetchLike {
  const cache = new Map<string, { ch: PowChallenge; until: number }>();
  async function challenge(origin: string, fresh = false): Promise<PowChallenge | null> {
    const c = cache.get(origin);
    if (!fresh && c && Date.now() < c.until) return c.ch;
    const r = await inner(`${origin}${POW_PATH}`);
    // a relayer without the gate (no secret configured) has no challenge: the POST goes without a solution
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`pow challenge: HTTP ${r.status}`);
    const ch = (await r.json()) as PowChallenge;
    // valid until shortly before its bucket ends (the server accepts the previous bucket too)
    cache.set(origin, { ch, until: (Number(ch.bucket) + 1) * ch.bucketMs - 5_000 });
    return ch;
  }
  return async (url, init) => {
    const u = new URL(url);
    if (init?.method !== 'POST' || !POW_POSTS.some(path => u.pathname === '/envelope-service' + path)) return inner(url, init);
    const body = init.body ?? new Uint8Array(0);
    let ch = await challenge(u.origin + "/envelope-service");
    if (!ch) return inner(url, init);
    for (let i = 0; ; i++) {
      const h = await solve(ch, body);
      const r = await inner(url, { ...init, body, headers: { ...(init.headers ?? {}), [POW_HEADER]: h } });
      if (r.status !== 428 || i >= 2) return r;
      let next: PowChallenge | null = null;
      try { const j = (await r.json()) as Partial<PowChallenge>; if (j.challenge && j.bucket && typeof j.bits === 'number' && j.bucketMs) next = j as PowChallenge; } catch { /* not JSON */ }
      const again = next ?? (await challenge(u.origin + "/envelope-service", true));
      if (!again) return r;
      ch = again;
      cache.set(u.origin, { ch, until: (Number(ch.bucket) + 1) * ch.bucketMs - 5_000 });
    }
  };
}
