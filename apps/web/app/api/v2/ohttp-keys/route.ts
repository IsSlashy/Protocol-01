/** v2 OHTTP gateway key configuration (application/ohttp-keys); clients pin its SHA-256 in their build. */
import { NextResponse } from 'next/server';
import { handleOhttpKeys } from '@protocol-01/pool-core/server';
import { v2Gateway } from '@/lib/v2/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const g = await v2Gateway();
  if (!g) return NextResponse.json({ error: 'v2 OHTTP gateway not configured' }, { status: 503 });
  const r = handleOhttpKeys(g);
  return new NextResponse(r.body as BodyInit, { status: r.status, headers: { 'content-type': r.contentType, 'cache-control': 'public, max-age=3600' } });
}
