/** WP10c (point 47b): GET the time bucket's shared proof-of-work challenge (the same answer for every client). */
import { webPowGate } from '@/lib/v2/pow';
import { forward, unavailable, workerUrl } from '@/lib/v2/worker';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// fix-2026-10-11 D1: above the forward timeout (lib/v2/worker.ts FORWARD_TIMEOUT_MS), so the route answers before it ends
export const maxDuration = 90;

export async function GET() {
  if (workerUrl()) return (await forward('/api/v2/pow', 'GET')) ?? unavailable();
  const g = webPowGate();
  if (!g) return new Response('', { status: 404 });
  return new Response(JSON.stringify(g.challenge()), { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}
