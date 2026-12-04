/**
 * The relayer's read path (founder 2026-10-04 point 27): under Tor the app sends every chain read here, and this
 * queries the RPC for the user, so neither the RPC provider nor we see a Tor user's IP. JSON-RPC in, JSON-RPC out.
 * Since point 86 (2026-10-07) it is also what the worker's OHTTP read gateway answers (handlers.ts handleOhttpRead),
 * and the site's plain read proxy when no OHTTP read route is available.
 * Point-10 guards, all without the client IP: cheap rejection before any RPC call (method, size, JSON shape,
 * an allow-list of methods, a batch bound), a global hourly cap in weighted calls (audit 2026-12-04, W-5: a batch
 * counts each call, getProgramAccounts 10), and a bounded in-flight count that sheds load
 * with a clean 503. Nothing here logs or stores anything about a request; the counters are aggregate only.
 */
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import type { HttpReply } from './handlers';

/** The reads the app makes (pool sync, balances, the guard's crowd data, claim and request lookups, slots) and the
 * wallet's own signed deposit send. Nothing that costs our key more than a read: no airdrop, no account scans by
 * arbitrary filters beyond getProgramAccounts, which the v1 scans use. */
export const READ_METHODS: ReadonlySet<string> = new Set([
  'getAccountInfo', 'getMultipleAccounts', 'getProgramAccounts', 'getBalance', 'getSlot', 'getBlockHeight',
  'getLatestBlockhash', 'isBlockhashValid', 'getSignatureStatuses', 'getSignaturesForAddress', 'getTransaction',
  'getBlockTime', 'getFirstAvailableBlock', 'getGenesisHash', 'getMinimumBalanceForRentExemption', 'getEpochInfo', 'getFeeForMessage',
  'getTokenAccountBalance', 'getTokenAccountsByOwner', 'getVersion', 'getHealth', 'simulateTransaction',
  'sendTransaction',
]);

export const READ_MAX_BYTES = 64 * 1024;
export const READ_MAX_BATCH = 20;

/**
 * Audit 2026-12-04 (W-5, founder decision of 2026-12-04): what one call costs against the hourly cap. A batch counts
 * every call it holds (it was one, whatever it held), and getProgramAccounts, the scan an RPC charges most for, counts
 * 10. Every other allowed method counts 1.
 */
export const READ_CALL_WEIGHT: Readonly<Record<string, number>> = Object.freeze({ getProgramAccounts: 10 });
/**
 * The default hourly cap in weighted calls (founder decision of 2026-12-04): ten times the 20,000 requests it was, so
 * honest batched reads keep the room they had, while a request of 20 getProgramAccounts now takes 200 of it.
 */
export const READ_PER_HOUR_DEFAULT = 200_000;

/** the weight of a request's calls against the hourly cap (the calls are already checked against READ_METHODS) */
export function readWeight(calls: readonly { method: string }[]): number {
  let w = 0;
  for (const c of calls) w += Object.prototype.hasOwnProperty.call(READ_CALL_WEIGHT, c.method) ? READ_CALL_WEIGHT[c.method] : 1;
  return w;
}

export interface ReadGuard {
  /**
   * 'ok' when a request of `weight` calls (readWeight, 1 by default) may go upstream now: counts its weight against the
   * hour and the request against the in-flight bound
   */
  enter(weight?: number): 'ok' | 'hourly-cap' | 'busy';
  leave(): void;
  inFlight(): number;
}

export function createReadGuard(o: { perHour?: number; maxInFlight?: number; now?: () => number } = {}): ReadGuard {
  const perHour = o.perHour ?? READ_PER_HOUR_DEFAULT;
  const maxInFlight = o.maxInFlight ?? 32;
  const now = o.now ?? Date.now;
  let hour = Math.floor(now() / 3_600_000);
  let count = 0;
  let live = 0;
  return {
    enter(weight = 1) {
      const h = Math.floor(now() / 3_600_000);
      if (h !== hour) { hour = h; count = 0; }
      // a weight that is not a positive whole number counts as 1, never as less
      const w = Number.isSafeInteger(weight) && weight > 1 ? weight : 1;
      if (count + w > perHour) return 'hourly-cap';
      if (live >= maxInFlight) return 'busy';
      count += w;
      live += 1;
      return 'ok';
    },
    leave() { if (live > 0) live -= 1; },
    inFlight: () => live,
  };
}

/**
 * Founder point 86: the token the site's read relay sends to the worker's read gateway, so only reads that came
 * through the site (and its per-address limit) reach the RPC. Derived from the proof-of-work secret both already
 * hold (a domain-separated HMAC, never the secret itself); constant for a deployment, the same for every read.
 */
export function readRelayToken(secret: Uint8Array): string {
  return Array.from(hmac(sha256, secret, new TextEncoder().encode('P01/v2/read-relay')), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** a constant-time comparison of two short strings */
export function sameToken(a: string | undefined | null, b: string): boolean {
  if (typeof a !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/**
 * The relay's limit (RFC 9458: the relay, which sees the client, limits per client on the gateway's behalf): a count
 * per address for the current minute, in memory only. A new minute drops every address of the last one; nothing is
 * logged or stored.
 */
export function createRelayLimiter(o: { perMinute: number; now?: () => number }): { allow(key: string): boolean; size(): number } {
  const now = o.now ?? Date.now;
  let minute = Math.floor(now() / 60_000);
  let counts = new Map<string, number>();
  return {
    allow(key) {
      const m = Math.floor(now() / 60_000);
      if (m !== minute) { minute = m; counts = new Map(); }
      const n = counts.get(key) ?? 0;
      if (n >= o.perMinute) return false;
      counts.set(key, n + 1);
      return true;
    },
    size: () => counts.size,
  };
}

const json = (status: number, body: unknown): HttpReply => ({ status, body: JSON.stringify(body), contentType: 'application/json' });

function wellFormed(x: unknown): boolean {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return false;
  const c = x as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  if (c.jsonrpc !== '2.0') return false;
  if (!(typeof c.id === 'number' || typeof c.id === 'string')) return false;
  if (typeof c.method !== 'string' || !READ_METHODS.has(c.method)) return false;
  return c.params === undefined || Array.isArray(c.params);
}

export async function handleRead(
  o: { upstream: (body: string) => Promise<{ status: number; body: string }>; guard: ReadGuard },
  req: { method: string; body?: Uint8Array },
): Promise<HttpReply> {
  if (req.method !== 'POST') return json(405, { error: 'POST a JSON-RPC read' });
  if (!req.body || req.body.length === 0 || req.body.length > READ_MAX_BYTES) return json(413, { error: 'empty or too large' });
  let parsed: unknown;
  const text = new TextDecoder().decode(req.body);
  try { parsed = JSON.parse(text); } catch { return json(400, { error: 'not JSON' }); }
  const calls = Array.isArray(parsed) ? parsed : [parsed];
  if (calls.length === 0 || calls.length > READ_MAX_BATCH) return json(400, { error: 'batch size' });
  if (!calls.every(wellFormed)) return json(400, { error: 'not an allowed JSON-RPC read' });
  const verdict = o.guard.enter(readWeight(calls as { method: string }[]));
  if (verdict === 'hourly-cap') return json(429, { error: 'read path over its hourly cap' });
  if (verdict === 'busy') return json(503, { error: 'read path busy, retry' });
  try {
    const r = await o.upstream(text);
    return { status: r.status === 200 ? 200 : 502, body: r.status === 200 ? r.body : JSON.stringify({ error: 'upstream' }), contentType: 'application/json' };
  } catch {
    // the upstream error text can carry the RPC URL and its key: never echoed
    return json(502, { error: 'upstream' });
  } finally {
    o.guard.leave();
  }
}
