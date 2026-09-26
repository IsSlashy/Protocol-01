/**
 * The paced, bounded-retry JSON-RPC client shared by verify/p01-verify.mjs and
 * verify/p01-crowd.mjs, with per-method counters.
 *
 * Imports nothing but globals, so both tools still run from a bare checkout
 * with no install.
 *
 * WHAT IS RETRIED, AND ONLY THAT (2026-09-23)
 * ───────────────────────────────────────────
 * A rate limit is HTTP 429, JSON-RPC code -32429, or a message saying "too many
 * requests" or "rate limit(ed)". Until 2026-09-23 p01-verify matched /rate/i,
 * which retries any error whose message merely contains those four letters
 * ("separate", "iterate", "generate"): a real error was retried seven times and
 * then reported as a rate limit. Everything else is a real error and is raised,
 * because a verification tool that swallows a failed read and calls it a clean
 * result is worse than none. A network failure and a body that is not JSON are
 * retried too, and counted apart as `fetchErrors`.
 *
 * THE COUNTERS, per method:
 *   calls           HTTP requests sent (every attempt counts)
 *   http429         answers with HTTP status 429
 *   rpcRateLimited  JSON-RPC errors that are a rate limit (see above)
 *   fetchErrors     requests that failed in transit or answered a non-JSON body
 *   backoffMs       total time slept in backoff after those (pacing excluded)
 *   maxAttempt      the highest attempt number any call of that method needed
 * The bench records them so a run shows how much of its read time was spent
 * waiting on the endpoint, instead of a silent retry loop.
 *
 * The URL is never part of an error message or of the counters line: it may
 * carry an API key.
 */

export const MAX_ATTEMPTS = 7;

const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Is this answer a rate limit? `status` is the HTTP status, `error` the
 * JSON-RPC error object (or null).
 */
export function isRateLimitError(status, error) {
  if (status === 429) return true;
  if (!error) return false;
  if (error.code === -32429) return true;
  const msg = String(error.message ?? '');
  return /too many requests/i.test(msg) || /\brate[ -]?limit(ed|s)?\b/i.test(msg);
}

const blankCounters = () => ({ calls: 0, http429: 0, rpcRateLimited: 0, fetchErrors: 0, backoffMs: 0, maxAttempt: 0 });

/** Replace every http(s) URL in a text by its host, so an API key never prints. */
export function redactUrls(text) {
  return String(text).replace(/https?:\/\/[^\s"'<>]+/gi, (u) => {
    try {
      return new URL(u).host;
    } catch {
      return '<url>';
    }
  });
}

/**
 * makeRpc(url, { minIntervalMs = 120, maxAttempts = 7, fetchImpl, sleepImpl })
 *
 * Returns `rpc(method, params)` with `rpc.calls()` (total requests) and
 * `rpc.stats()` (a copy of the per-method counters). `fetchImpl` and
 * `sleepImpl` exist for the offline controls; the tools pass neither.
 */
export function makeRpc(url, { minIntervalMs = 120, maxAttempts = MAX_ATTEMPTS, fetchImpl, sleepImpl } = {}) {
  const doFetch = fetchImpl ?? ((...a) => globalThis.fetch(...a));
  const sleep = sleepImpl ?? sleepReal;
  let id = 0;
  let last = 0;
  let total = 0;
  const stats = {};
  const rpc = async function rpc(method, params) {
    const s = (stats[method] ??= blankCounters());
    const backoff = async (ms) => {
      s.backoffMs += ms;
      await sleep(ms);
    };
    let rateLimited = false;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const wait = last + minIntervalMs - Date.now();
      if (wait > 0) await sleep(wait);
      last = Date.now();
      total += 1;
      s.calls += 1;
      s.maxAttempt = Math.max(s.maxAttempt, attempt + 1);

      let res;
      try {
        res = await doFetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
        });
      } catch {
        s.fetchErrors += 1;
        rateLimited = false;
        await backoff(500 * 2 ** attempt);
        continue;
      }
      if (res.status === 429) {
        s.http429 += 1;
        rateLimited = true;
        await backoff(700 * 2 ** attempt);
        continue;
      }
      const text = await res.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        s.fetchErrors += 1;
        rateLimited = false;
        await backoff(700 * 2 ** attempt);
        continue;
      }
      if (json.error) {
        if (isRateLimitError(res.status, json.error)) {
          s.rpcRateLimited += 1;
          rateLimited = true;
          await backoff(700 * 2 ** attempt);
          continue;
        }
        const err = new Error(`${method}: ${JSON.stringify(json.error)}`);
        err.rpcError = json.error;
        throw err;
      }
      return json.result;
    }
    const err = new Error(
      rateLimited
        ? `${method}: still rate limited after ${maxAttempts} attempts. The endpoint is throttling; ` +
            'pass --rpc or --rpc-env with your own endpoint for a complete read.'
        : `${method}: no usable answer after ${maxAttempts} attempts (network error or a body that is not JSON).`,
    );
    err.exhausted = true;
    throw err;
  };
  rpc.calls = () => total;
  rpc.stats = () => structuredClone(stats);
  return rpc;
}

/** A counters object for a client that only counts calls (a replay). */
export function countingStats() {
  const stats = {};
  return {
    count(method) {
      const s = (stats[method] ??= blankCounters());
      s.calls += 1;
      s.maxAttempt = Math.max(s.maxAttempt, 1);
    },
    stats: () => structuredClone(stats),
  };
}

/** The counters on ONE line, methods sorted; no URL, ever. */
export function formatCounters(stats) {
  const methods = Object.keys(stats ?? {}).sort();
  if (methods.length === 0) return 'rpc counters: no RPC call';
  return (
    'rpc counters: ' +
    methods
      .map((m) => {
        const s = stats[m];
        return `${m} calls=${s.calls} http429=${s.http429} rpcRateLimited=${s.rpcRateLimited} fetchErrors=${s.fetchErrors} backoffMs=${s.backoffMs} maxAttempt=${s.maxAttempt}`;
      })
      .join(' | ')
  );
}

/** Totals over every method: sums, except maxAttempt which is the maximum. */
export function totalCounters(stats) {
  const t = blankCounters();
  for (const s of Object.values(stats ?? {})) {
    t.calls += s.calls ?? 0;
    t.http429 += s.http429 ?? 0;
    t.rpcRateLimited += s.rpcRateLimited ?? 0;
    t.fetchErrors += s.fetchErrors ?? 0;
    t.backoffMs += s.backoffMs ?? 0;
    t.maxAttempt = Math.max(t.maxAttempt, s.maxAttempt ?? 0);
  }
  return t;
}

/**
 * The RPC URL for a tool: `--rpc-env <VAR>` (read from that variable, so argv
 * carries no URL) or `--rpc <url>`, else `fallback`. Both at once is refused.
 */
export function resolveRpcUrl({ rpcEnv, rpc, env = process.env, fallback }) {
  if (rpcEnv && rpc) throw new Error('pass --rpc-env or --rpc, not both');
  if (rpcEnv) {
    const v = env[rpcEnv];
    if (!v) throw new Error(`--rpc-env ${rpcEnv}: that environment variable is empty`);
    return v;
  }
  return rpc ?? fallback;
}
