/**
 * v2 OHTTP gateway (RFC 9458): the third-party relay forwards the encapsulated
 * request here. The client address is never read on this route: the relayer
 * limits this path with one global bucket.
 *
 * Launch (founder 2026-10-07 point 74): in worker mode this site is the RELAY and the durable worker the GATEWAY. The
 * site sees the client address and a sealed body it cannot open (it holds no gateway key); it forwards the body as is,
 * with the proof of work, and no client address. The worker opens it and never sees the client address.
 */
import { NextRequest, NextResponse } from 'next/server';
import { handleOhttp } from '@protocol-01/pool-core/server';
import { v2Gateway, v2Service } from '@/lib/v2/service';
import { powHeaderOf, powRefused } from '@/lib/v2/pow';
import { forward, unavailable, workerUrl } from '@/lib/v2/worker';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// fix-2026-10-11 D1: above the forward timeout (lib/v2/worker.ts FORWARD_TIMEOUT_MS), so the route answers before it ends
export const maxDuration = 90;

export async function POST(req: NextRequest) {
  const enc = new Uint8Array(await req.arrayBuffer());
  // WP10c (point 47b): the proof of work, bound to the encapsulated body, before the decapsulation
  const refused = powRefused(req, enc);
  if (refused) return refused;
  if (workerUrl()) return (await forward('/api/v2/ohttp', 'POST', enc, '', powHeaderOf(req))) ?? unavailable();
  const s = v2Service();
  const g = await v2Gateway();
  if (!s || !g) return NextResponse.json({ error: 'v2 OHTTP gateway not configured' }, { status: 503 });
  const r = await handleOhttp(g, s.relayer, s.submitter, enc);
  return new NextResponse(r.body as BodyInit, { status: r.status, headers: { 'content-type': r.contentType, 'cache-control': 'no-store' } });
}
