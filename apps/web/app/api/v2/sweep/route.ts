/** v2 relayer: POST one sweep_migrate request (era and X of a migration PDA); one fixed-size acknowledgment, never a result. */
import { after, NextRequest, NextResponse } from 'next/server';
import { handleSweep } from '@protocol-01/pool-core/server';
import { clientIp, v2Service } from '@/lib/v2/service';
import { forward, unavailable, workerUrl } from '@/lib/v2/worker';
import { powHeaderOf, powRefused } from '@/lib/v2/pow';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// the flow runs detached after the fixed ack: after() keeps this instance alive until it has ended (relayer.idle()),
// so a serverless host never freezes a flow mid-way with its buffer open (founder 2026-10-05 ~21:30)
export const maxDuration = 300;

export async function POST(req: NextRequest) {
  // WP10c: the durable worker runs every flow; this route only forwards (no client address) and answers its ack
  const body = new Uint8Array(await req.arrayBuffer());
  // WP10c (point 47b): the proof of work before anything else
  const refused = powRefused(req, body);
  if (refused) return refused;
  if (workerUrl()) return (await forward('/api/v2/sweep', 'POST', body, '', powHeaderOf(req))) ?? unavailable();
  const s = v2Service();
  if (!s) return NextResponse.json({ error: 'v2 relayer not configured' }, { status: 503 });
  const r = await handleSweep(s.relayer, { method: 'POST', ip: clientIp(req.headers), body });
  after(() => s.relayer.idle());
  return new NextResponse(r.body as BodyInit, { status: r.status, headers: { 'content-type': r.contentType, 'cache-control': 'no-store' } });
}
