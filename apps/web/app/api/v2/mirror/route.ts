/** v2 mirror: ?last=1 or ?epoch=<n>, the same fixed-size window for every wallet; no other query exists. */
import { NextResponse } from 'next/server';
import { handleMirror } from '@protocol-01/pool-core/server';
import { v2Service } from '@/lib/v2/service';
import { forward, unavailable, workerUrl } from '@/lib/v2/worker';
import { mirrorQuery, withMirrorCache } from '@/lib/v2/mirrorCache';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// fix-2026-10-11 D1: above the forward timeout (lib/v2/worker.ts FORWARD_TIMEOUT_MS), so the route answers before it ends
export const maxDuration = 90;

export async function GET(req: Request) {
  const m = mirrorQuery(new URL(req.url).searchParams);
  if (!m) return NextResponse.json({ error: 'query' }, { status: 400, headers: { 'cache-control': 'no-store' } });
  // launch fix (point 73): in worker mode the durable worker serves the windows it keeps on its volume, instead of a
  // rebuild from the chain on every cold instance; nothing of the client is forwarded
  if (workerUrl()) {
    const r = await forward('/api/v2/mirror', 'GET', undefined, m.query, {}, 60_000);
    return r ? withMirrorCache(r, m.cache) : unavailable();
  }
  const s = v2Service();
  if (!s) return NextResponse.json({ error: 'v2 mirror not configured' }, { status: 503, headers: { 'cache-control': 'no-store' } });
  const r = await handleMirror(s.mirror, new URLSearchParams(m.query.slice(1)));
  return withMirrorCache(new Response(r.body as BodyInit, { status: r.status, headers: { 'content-type': r.contentType } }), m.cache);
}
