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
 * The largest body forwarded: one padded submission (pool-core SUBMISSION_BYTES, 176,772 B) or its OHTTP
 * encapsulation, the same bound as the worker's own (server/main.ts maxBodyBytes). WP10d: it was 64 KiB, so every
 * real payment through Vercel was refused with 413 (found live 2026-10-06; __tests__/api/v2WorkerForward.test.ts).
 */
const MAX_BODY = 176_772 + 4_096;

/** POST (or GET) to the worker's route; null when the worker did not answer (the route answers 503) */
export async function forward(path: string, method: 'GET' | 'POST', body?: Uint8Array, query = '', extra: Record<string, string> = {}, timeoutMs = 15_000): Promise<Response | null> {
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
export async function forwardTo(base: string | null, path: string, method: 'GET' | 'POST', body?: Uint8Array, query = '', extra: Record<string, string> = {}, timeoutMs = 15_000): Promise<Response | null> {
  if (!base) return null;
  if (body && body.length > MAX_BODY) return new Response('', { status: 413 });
  try {
    const r = await fetch(`${base}${path}${query}`, {
      method,
      body: method === 'POST' ? (body ?? new Uint8Array(0)).slice().buffer : undefined,
      headers: method === 'POST' ? { 'content-type': 'application/octet-stream', ...extra } : {},
      signal: AbortSignal.timeout(timeoutMs),
      cache: 'no-store',
    });
    const out = new Uint8Array(await r.arrayBuffer());
    return new Response(out, { status: r.status, headers: { 'content-type': r.headers.get('content-type') ?? 'application/octet-stream', 'cache-control': 'no-store' } });
  } catch {
    return null;
  }
}

export const unavailable = () => new Response(JSON.stringify({ error: 'v2 worker unavailable' }), { status: 503, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
