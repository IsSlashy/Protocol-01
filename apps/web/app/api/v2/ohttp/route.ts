/**
 * v2 OHTTP gateway (RFC 9458): the third-party relay forwards the encapsulated
 * request here. The client address is never read on this route: the relayer
 * limits this path with one global bucket.
 */
import { NextRequest, NextResponse } from 'next/server';
import { handleOhttp } from '@protocol-01/pool-core/server';
import { v2Gateway, v2Service } from '@/lib/v2/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const s = v2Service();
  const g = await v2Gateway();
  if (!s || !g) return NextResponse.json({ error: 'v2 OHTTP gateway not configured' }, { status: 503 });
  const r = await handleOhttp(g, s.relayer, s.submitter, new Uint8Array(await req.arrayBuffer()));
  return new NextResponse(r.body as BodyInit, { status: r.status, headers: { 'content-type': r.contentType, 'cache-control': 'no-store' } });
}
