/** WP10c: GET ?id=<32 hex> (the job id the sender computes from its own statement): its state and queue position. */
import { NextRequest } from 'next/server';
import { forward, unavailable, workerUrl } from '@/lib/v2/worker';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// fix-2026-10-11 D1: above the forward timeout (lib/v2/worker.ts FORWARD_TIMEOUT_MS), so the route answers before it ends
export const maxDuration = 90;

export async function GET(req: NextRequest) {
  const id = new URL(req.url).searchParams.get('id') ?? '';
  if (!/^[0-9a-f]{32}$/.test(id)) return new Response(JSON.stringify({ error: 'id' }), { status: 400, headers: { 'content-type': 'application/json' } });
  if (!workerUrl()) return new Response(JSON.stringify({ state: 'unknown' }), { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  return (await forward('/api/v2/status', 'GET', undefined, `?id=${id}`)) ?? unavailable();
}
