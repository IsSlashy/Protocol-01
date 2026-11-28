import { SUBMISSION_BYTES } from '@protocol-01/pool-core/relayer/submission';

/**
 * WP10c (founder point 45, item 4): the one durable relayer worker (the Railway service). When P01_V2_WORKER_URL is
 * set, the v2 routes of this site only validate and enqueue: they forward the padded body to the worker and answer
 * its fixed ack; no flow ever runs on a serverless instance after its reply. No client address is forwarded.
 */
export function workerUrl(): string | null {
  const u = process.env.P01_V2_WORKER_URL?.trim();
  return u ? u.replace(/\/+$/, '') : null;
}

/**
 * The largest body forwarded: one padded submission (pool-core SUBMISSION_BYTES) or its OHTTP encapsulation, the
 * same bound as the worker's own (server/main.ts maxBodyBytes). WP10d: it was 64 KiB, so every real payment through
 * Vercel was refused with 413 (found live 2026-10-06; __tests__/api/v2WorkerForward.test.ts). merge-2026-11-08: it
 * was then written as a number, 176,772 B (the V48 submission), and the V61 proof made a submission 233,252 B, so the
 * same refusal came back; it now follows SUBMISSION_BYTES (relayer/submission.ts only: felt and constants, no relayer).
 */
const MAX_BODY = SUBMISSION_BYTES + 4_096;

/**
 * fix-2026-10-11 D1: how long the site waits for the worker. It was 15 s, and right after a worker restart a sealed
 * submission took about 20 s: the site answered 503 while the worker had taken it, and it landed (2026-10-10 18:05Z).
 * One minute covers the slowest answer seen with room; each forwarding route's maxDuration is above it
 * (__tests__/api/v2WorkerForward.test.ts), within the plan's limit (the relay route already runs 300 s).
 */
export const FORWARD_TIMEOUT_MS = 60_000;
/** the maxDuration (s) of a route that forwards to the worker and needs no more: the forward timeout, then the answer */
export const FORWARD_ROUTE_MAX_S = 90;

/** POST (or GET) to the worker's route; null when the worker did not answer (the route answers 503) */
export async function forward(path: string, method: 'GET' | 'POST', body?: Uint8Array, query = '', extra: Record<string, string> = {}, timeoutMs = FORWARD_TIMEOUT_MS): Promise<Response | null> {
  return forwardTo(workerUrl(), path, method, body, query, extra, timeoutMs);
}

/**
 * Point 86: the OHTTP read gateway, the worker unless P01_V2_READ_GATEWAY_URL names a service of its own (a read
 * load kept apart from the flows, or a local gateway in a test setup).
 */
export function readGatewayUrl(): string | null {
  const u = process.env.P01_V2_READ_GATEWAY_URL?.trim();
  return u ? u.replace(/\/+$/, '') : workerUrl();
}

/** forward() to a given base */
export async function forwardTo(base: string | null, path: string, method: 'GET' | 'POST', body?: Uint8Array, query = '', extra: Record<string, string> = {}, timeoutMs = FORWARD_TIMEOUT_MS): Promise<Response | null> {
  const out = await forwardToOutcome(base, path, method, body, query, extra, timeoutMs);
  return 'res' in out ? out.res : null;
}

/**
 * keepalive-2026-10-15: forwardTo, saying why no answer came: 'timeout' (none within timeoutMs) or 'network' (no worker
 * configured, or the connection failed before any answer: refused, reset, closed). The sealed read relay sends a read
 * again once on a network failure (app/api/v2/ohttp-read/route.ts); nothing else does.
 */
export async function forwardToOutcome(base: string | null, path: string, method: 'GET' | 'POST', body?: Uint8Array, query = '', extra: Record<string, string> = {}, timeoutMs = FORWARD_TIMEOUT_MS): Promise<{ res: Response } | { failed: 'timeout' | 'network' }> {
  if (!base) return { failed: 'network' };
  if (body && body.length > MAX_BODY) return { res: new Response('', { status: 413 }) };
  try {
    const r = await fetch(`${base}${path}${query}`, {
      method,
      body: method === 'POST' ? (body ?? new Uint8Array(0)).slice().buffer : undefined,
      headers: method === 'POST' ? { 'content-type': 'application/octet-stream', ...extra } : {},
      signal: AbortSignal.timeout(timeoutMs),
      cache: 'no-store',
    });
    const out = new Uint8Array(await r.arrayBuffer());
    return { res: new Response(out, { status: r.status, headers: { 'content-type': r.headers.get('content-type') ?? 'application/octet-stream', 'cache-control': 'no-store' } }) };
  } catch (e) {
    return { failed: (e as { name?: string } | null)?.name === 'TimeoutError' ? 'timeout' : 'network' };
  }
}

export const unavailable = () => new Response(JSON.stringify({ error: 'v2 worker unavailable' }), { status: 503, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
