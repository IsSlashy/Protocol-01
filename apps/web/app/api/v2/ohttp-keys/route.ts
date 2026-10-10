/** v2 OHTTP gateway key configuration (application/ohttp-keys); clients pin its SHA-256 in their build. */
import { NextResponse } from 'next/server';
import { handleOhttpKeys } from '@protocol-01/pool-core/server';
import { v2Gateway } from '@/lib/v2/service';
import { forward, unavailable, workerUrl } from '@/lib/v2/worker';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// fix-2026-10-11 D1: above the forward timeout (lib/v2/worker.ts FORWARD_TIMEOUT_MS), so the route answers before it ends
export const maxDuration = 90;

export async function GET() {
  // launch (point 74): in worker mode the gateway is the worker, so its key config is the one published
  if (workerUrl()) {
    const r = await forward('/api/v2/ohttp-keys', 'GET');
    return r ? new Response(r.body, { status: r.status, headers: { 'content-type': r.headers.get('content-type') ?? 'application/octet-stream', 'cache-control': r.status === 200 ? 'public, max-age=3600' : 'no-store' } }) : unavailable();
  }
  const g = await v2Gateway();
  if (!g) return NextResponse.json({ error: 'v2 OHTTP gateway not configured' }, { status: 503 });
  const r = handleOhttpKeys(g);
  return new NextResponse(r.body as BodyInit, { status: r.status, headers: { 'content-type': r.contentType, 'cache-control': 'public, max-age=3600' } });
}
