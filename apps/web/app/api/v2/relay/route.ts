/** v2 relayer: GET the submitter key, POST one padded submission; one fixed-size acknowledgment, never a result. */
import { after, NextRequest, NextResponse } from 'next/server';
import { handleRelay } from '@protocol-01/pool-core/server';
import { clientIp, v2Service } from '@/lib/v2/service';
import { forward, unavailable, workerUrl } from '@/lib/v2/worker';
import { powHeaderOf, powRefused } from '@/lib/v2/pow';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// the flow runs detached after the fixed ack: after() keeps this instance alive until it has ended (relayer.idle()),
// so a serverless host never freezes a flow mid-way with its buffer open (founder 2026-10-05 ~21:30)
export const maxDuration = 300;

async function reply(req: NextRequest, method: string) {
  // WP10c: the durable worker runs every flow; this route only forwards (no client address) and answers its ack
  const body = method === 'POST' ? new Uint8Array(await req.arrayBuffer()) : undefined;
  // WP10c (point 47b): the proof of work before anything else (the GET of the submitter key needs none)
  const refused = body ? powRefused(req, body) : null;
  if (refused) return refused;
  if (workerUrl()) return (await forward('/api/v2/relay', method === 'POST' ? 'POST' : 'GET', body, '', powHeaderOf(req))) ?? unavailable();
  const s = v2Service();
  if (!s) return NextResponse.json({ error: 'v2 relayer not configured' }, { status: 503 });
  const r = await handleRelay(s.relayer, s.submitter, { method, ip: clientIp(req.headers), body });
  if (method === 'POST') after(() => s.relayer.idle());
  return new NextResponse(r.body as BodyInit, { status: r.status, headers: { 'content-type': r.contentType, 'cache-control': 'no-store' } });
}

export const GET = (req: NextRequest) => reply(req, 'GET');
export const POST = (req: NextRequest) => reply(req, 'POST');
