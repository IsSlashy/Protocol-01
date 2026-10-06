/**
 * v2 OHTTP gateway (RFC 9458): the third-party relay forwards the encapsulated
 * request here. The client address is never read on this route: the relayer
 * limits this path with one global bucket.
 */
import { NextRequest, NextResponse } from 'next/server';
import { handleOhttp } from '@protocol-01/pool-core/server';
import { v2Gateway, v2Service } from '@/lib/v2/service';
import { powRefused } from '@/lib/v2/pow';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const s = v2Service();
  const g = await v2Gateway();
  if (!s || !g) return NextResponse.json({ error: 'v2 OHTTP gateway not configured' }, { status: 503 });
  const enc = new Uint8Array(await req.arrayBuffer());
  // WP10c (point 47b): the proof of work, bound to the encapsulated body, before the decapsulation
  const refused = powRefused(req, enc);
  if (refused) return refused;
  const r = await handleOhttp(g, s.relayer, s.submitter, enc);
  return new NextResponse(r.body as BodyInit, { status: r.status, headers: { 'content-type': r.contentType, 'cache-control': 'no-store' } });
}
