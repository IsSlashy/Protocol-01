/** v2 relayer: POST one sweep_migrate request (era and X of a migration PDA); one fixed-size acknowledgment, never a result. */
import { after, NextRequest, NextResponse } from 'next/server';
import { handleSweep } from '@protocol-01/pool-core/server';
import { clientIp, v2Service } from '@/lib/v2/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// the flow runs detached after the fixed ack: after() keeps this instance alive until it has ended (relayer.idle()),
// so a serverless host never freezes a flow mid-way with its buffer open (founder 2026-10-05 ~21:30)
export const maxDuration = 300;

export async function POST(req: NextRequest) {
  const s = v2Service();
  if (!s) return NextResponse.json({ error: 'v2 relayer not configured' }, { status: 503 });
  const r = await handleSweep(s.relayer, { method: 'POST', ip: clientIp(req.headers), body: new Uint8Array(await req.arrayBuffer()) });
  after(() => s.relayer.idle());
  return new NextResponse(r.body as BodyInit, { status: r.status, headers: { 'content-type': r.contentType, 'cache-control': 'no-store' } });
}
