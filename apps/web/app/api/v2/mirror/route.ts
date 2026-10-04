/** v2 mirror: ?last=1 or ?epoch=<n>, the same fixed-size window for every wallet; no other query exists. */
import { NextRequest, NextResponse } from 'next/server';
import { handleMirror } from '@protocol-01/pool-core/server';
import { v2Service } from '@/lib/v2/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const s = v2Service();
  if (!s) return NextResponse.json({ error: 'v2 mirror not configured' }, { status: 503 });
  const r = await handleMirror(s.mirror, req.nextUrl.searchParams);
  return new NextResponse(r.body as BodyInit, { status: r.status, headers: { 'content-type': r.contentType, 'cache-control': 'public, max-age=60' } });
}
