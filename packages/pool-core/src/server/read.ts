/**
 * The relayer's read path (founder 2026-10-04 point 27): under Tor the app sends every chain read here, and this
 * queries the RPC for the user, so neither the RPC provider nor we see a Tor user's IP. JSON-RPC in, JSON-RPC out.
 * Point-10 guards, all without the client IP: cheap rejection before any RPC call (method, size, JSON shape,
 * an allow-list of methods, a batch bound), a global hourly cap, and a bounded in-flight count that sheds load
 * with a clean 503. Nothing here logs or stores anything about a request; the counters are aggregate only.
 */
import type { HttpReply } from './handlers';

/** The reads the app makes (pool sync, balances, the guard's crowd data, claim and request lookups, slots) and the
 * wallet's own signed deposit send. Nothing that costs our key more than a read: no airdrop, no account scans by
 * arbitrary filters beyond getProgramAccounts, which the v1 scans use. */
export const READ_METHODS: ReadonlySet<string> = new Set([
  'getAccountInfo', 'getMultipleAccounts', 'getProgramAccounts', 'getBalance', 'getSlot', 'getBlockHeight',
  'getLatestBlockhash', 'isBlockhashValid', 'getSignatureStatuses', 'getSignaturesForAddress', 'getTransaction',
  'getBlockTime', 'getGenesisHash', 'getMinimumBalanceForRentExemption', 'getEpochInfo', 'getFeeForMessage',
  'getTokenAccountBalance', 'getTokenAccountsByOwner', 'getVersion', 'getHealth', 'simulateTransaction',
  'sendTransaction',
]);

export const READ_MAX_BYTES = 64 * 1024;
export const READ_MAX_BATCH = 20;

export interface ReadGuard {
  /** true when a request may go upstream now (counts it against the hour and the in-flight bound) */
  enter(): 'ok' | 'hourly-cap' | 'busy';
  leave(): void;
  inFlight(): number;
}

export function createReadGuard(o: { perHour?: number; maxInFlight?: number; now?: () => number } = {}): ReadGuard {
  const perHour = o.perHour ?? 20_000;
  const maxInFlight = o.maxInFlight ?? 32;
  const now = o.now ?? Date.now;
  let hour = Math.floor(now() / 3_600_000);
  let count = 0;
  let live = 0;
  return {
    enter() {
      const h = Math.floor(now() / 3_600_000);
      if (h !== hour) { hour = h; count = 0; }
      if (count >= perHour) return 'hourly-cap';
      if (live >= maxInFlight) return 'busy';
      count += 1;
      live += 1;
      return 'ok';
    },
    leave() { if (live > 0) live -= 1; },
    inFlight: () => live,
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
  const verdict = o.guard.enter();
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
