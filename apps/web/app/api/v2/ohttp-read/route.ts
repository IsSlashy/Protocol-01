/**
 * v2 OHTTP read relay (founder 2026-10-07 point 86: no user IP may reach Helius). The app seals each chain read to the
 * worker's gateway key; this site is the RELAY: it sees the client address and a sealed body it cannot open (it holds
 * no gateway key), limits reads per address for the current minute (in memory only, nothing logged or stored), and
 * forwards the body as is to the worker (or P01_V2_READ_GATEWAY_URL) with the relay token derived from P01_V2_POW_SECRET, never with the client
 * address. The worker opens it and asks the RPC, so Helius sees only the worker. A read needs no proof of work.
 * An older worker without the read path answers 428 or 404 (403: another secret): this route then answers 404, so the app falls back to
 * the plain read proxy (/api/v2/read) and its route line says so. Without a worker, a gateway of this deployment
 * (P01_V2_OHTTP_SECRET_KEY) answers here (local and preview setups; it then sees both, and is no relay).
 */
import { NextRequest, NextResponse } from 'next/server';
import { createReadGuard, createRelayLimiter, handleOhttpRead, OHTTP_READ_PATH, READ_PER_HOUR_DEFAULT, READ_RELAY_HEADER, readRelayToken } from '@protocol-01/pool-core/server';
import { powSecretFromHex } from '@protocol-01/pool-core/pow';
import { clientIp, v2Gateway, v2Service } from '@/lib/v2/service';
import { forwardToOutcome, readGatewayUrl, unavailable } from '@/lib/v2/worker';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// fix-2026-10-11 D1: above the forward timeout of its gateway call, so the route answers before it ends
export const maxDuration = 90;

/**
 * a sealed read: the inner request padded to 2 KiB units, so far under this. D1 (2026-12-07): the hybrid suite's
 * encapsulated key is 1,120 bytes where X25519's is 32, so the bound grows by those 1,088 bytes and the largest inner
 * request it lets through (32 units) stays what it was.
 */
const MAX_BODY = 66_000 + 1_088;
const limiter = createRelayLimiter({ perMinute: Number(process.env.P01_V2_READ_PER_IP_MINUTE ?? '') || 600 });
const guard = createReadGuard({
  // audit 2026-12-04 (W-5): weighted calls, a batch counts each call (pool-core server/read.ts readWeight)
  perHour: Number(process.env.P01_V2_READ_PER_HOUR ?? '') || READ_PER_HOUR_DEFAULT,
  maxInFlight: Number(process.env.P01_V2_READ_MAX_IN_FLIGHT ?? '') || 32,
});

const sealed = (r: Response) => new Response(r.body, { status: r.status, headers: { 'content-type': 'message/ohttp-res', 'cache-control': 'no-store' } });
const none = (status: number) => new Response('', { status, headers: { 'cache-control': 'no-store' } });

export async function POST(req: NextRequest) {
  const enc = new Uint8Array(await req.arrayBuffer());
  if (enc.length === 0 || enc.length > MAX_BODY) return none(413);
  if (!limiter.allow(clientIp(req.headers))) return none(429);
  const gateway = readGatewayUrl();
  if (gateway) {
    const secret = powSecretFromHex(process.env.P01_V2_POW_SECRET);
    const send = () => forwardToOutcome(gateway, OHTTP_READ_PATH, 'POST', enc, '', secret ? { [READ_RELAY_HEADER]: readRelayToken(secret) } : {}, 20_000);
    // keepalive-2026-10-15 (founder go): a sealed READ whose forward got a 502 from the worker's host, or failed on the
    // network before any answer (a reset, a closed or refused connection), goes again once, at once, as the same sealed
    // bytes; its answer is passed on sealed as before. A read changes nothing on the worker. A timeout (20 s already
    // spent) is not sent again, and no other route retries (a submission never is).
    let out = await send();
    if (('failed' in out && out.failed === 'network') || ('res' in out && out.res.status === 502)) out = await send();
    if (!('res' in out)) return unavailable();
    const r = out.res;
    // an older worker: no read path (404), or it asked this read for a proof of work it does not need (428); a worker
    // that refuses this site's token (403: another P01_V2_POW_SECRET) is no read route either
    if (r.status === 404 || r.status === 428 || r.status === 403) return none(404);
    return sealed(r);
  }
  const g = await v2Gateway();
  const url = (process.env.P01_V2_RPC_URLS ?? '').split(',').map((s) => s.trim()).find(Boolean);
  if (!g || !url) return none(404);
  const relayer = v2Service()?.relayer;
  const r = await handleOhttpRead(g, {
    guard,
    // speed2-2026-10-15 item 4: this deployment's own relayer answers the OHTTP route's job status (local and preview)
    ...(relayer ? { status: (id: string) => relayer.status(id) } : {}),
    upstream: async (text) => {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: text, cache: 'no-store' });
      return { status: res.status, body: await res.text() };
    },
  }, enc);
  return new NextResponse(r.body as BodyInit, { status: r.status, headers: { 'content-type': r.contentType, 'cache-control': 'no-store' } });
}

export async function GET() {
  return NextResponse.json({ error: 'POST a sealed read' }, { status: 405 });
}
