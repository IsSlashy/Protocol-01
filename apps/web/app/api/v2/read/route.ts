/**
 * v2 read path (founder 2026-10-04 point 27): under Tor the app sends every chain read and its own deposit send
 * here, through the relayer's .onion endpoint, and this queries the RPC for it. No client data is read, logged or
 * stored; the guards are aggregate only (pool-core src/server/read.ts).
 */
import { NextRequest, NextResponse } from 'next/server';
import { createReadGuard, handleRead, READ_PER_HOUR_DEFAULT } from '@protocol-01/pool-core/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const guard = createReadGuard({
  // audit 2026-12-04 (W-5): weighted calls, a batch counts each call (pool-core server/read.ts readWeight)
  perHour: Number(process.env.P01_V2_READ_PER_HOUR ?? '') || READ_PER_HOUR_DEFAULT,
  maxInFlight: Number(process.env.P01_V2_READ_MAX_IN_FLIGHT ?? '') || 32,
});

/** the first configured v2 RPC (P01_V2_RPC_URLS, the relayer's own), never named in a reply */
function rpcUrl(): string | null {
  const first = (process.env.P01_V2_RPC_URLS ?? '').split(',').map((s) => s.trim()).find(Boolean);
  return first ?? null;
}

export async function POST(req: NextRequest) {
  const url = rpcUrl();
  if (!url) return NextResponse.json({ error: 'v2 read path not configured' }, { status: 503 });
  const body = new Uint8Array(await req.arrayBuffer());
  const r = await handleRead(
    {
      guard,
      upstream: async (text) => {
        const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: text, cache: 'no-store' });
        return { status: res.status, body: await res.text() };
      },
    },
    { method: 'POST', body },
  );
  return new NextResponse(r.body as BodyInit, { status: r.status, headers: { 'content-type': r.contentType, 'cache-control': 'no-store' } });
}

export async function GET() {
  return NextResponse.json({ error: 'POST a JSON-RPC read' }, { status: 405 });
}
