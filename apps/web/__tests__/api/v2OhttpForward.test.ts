/**
 * Launch fix (founder 2026-10-07 point 74, OHTTP on at launch): with P01_V2_WORKER_URL set, this site is the OHTTP
 * RELAY and the durable worker is the GATEWAY. The site sees the client address and an encapsulated body it cannot
 * open; it forwards the body as is, with the proof of work, and no client address. It never decapsulates (it holds no
 * gateway key in worker mode), and no flow runs here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POW_HEADER } from '../../../../packages/pool-core/src/pow';

const h = vi.hoisted(() => ({ gateway: vi.fn(), handle: vi.fn(), calls: [] as { url: string; init: RequestInit }[] }));

vi.mock('@/lib/v2/service', () => ({
  v2Service: () => ({ relayer: { idle: async () => {} }, submitter: new Uint8Array(32) }),
  v2Gateway: async () => { h.gateway(); return { keysMedia: new Uint8Array(4), config: new Uint8Array(4), decapsulate: async () => { throw new Error('no'); } }; },
  clientIp: () => '203.0.113.7',
}));
vi.mock('@protocol-01/pool-core/server', () => ({
  handleOhttp: async () => { h.handle(); return { status: 200, body: new Uint8Array(8), contentType: 'message/ohttp-res' }; },
  handleOhttpKeys: () => { h.handle(); return { status: 200, body: new Uint8Array(8), contentType: 'application/ohttp-keys' }; },
}));

type Post = { POST: (r: never) => Promise<Response> };
type Get = { GET: (r: never) => Promise<Response> };

describe('OHTTP in worker mode: this site relays, the worker is the gateway', () => {
  beforeEach(() => {
    process.env.P01_V2_WORKER_URL = 'https://worker.example';
    delete process.env.P01_V2_POW_SECRET;
    h.gateway.mockClear(); h.handle.mockClear(); h.calls.length = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      h.calls.push({ url, init });
      return url.endsWith('/api/v2/ohttp-keys')
        ? new Response(new Uint8Array([0, 41, 1]), { status: 200, headers: { 'content-type': 'application/ohttp-keys' } })
        : new Response(new Uint8Array(64).fill(3), { status: 200, headers: { 'content-type': 'message/ohttp-res' } });
    }));
  });
  afterEach(() => { delete process.env.P01_V2_WORKER_URL; delete process.env.P01_V2_POW_SECRET; vi.unstubAllGlobals(); });

  it('POST /api/v2/ohttp: the sealed body goes to the worker whole, with the proof of work, without the client address', async () => {
    const { SUBMISSION_BYTES } = await import('../../../../packages/pool-core/src/relayer/submission');
    const m = (await import('@/app/api/v2/ohttp/route')) as Post;
    // an encapsulated padded submission: the submission, its bhttp framing and the HPKE overhead
    const enc = new Uint8Array(SUBMISSION_BYTES + 200).fill(5);
    const res = await m.POST(new Request('https://styx.example/api/v2/ohttp', {
      method: 'POST', body: enc,
      headers: { 'content-type': 'message/ohttp-req', [POW_HEADER]: 'b.n', 'x-forwarded-for': '203.0.113.7', 'x-real-ip': '203.0.113.7', cookie: 'a=b' },
    }) as never);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('message/ohttp-res');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array(64).fill(3));
    expect(h.calls.length).toBe(1);
    expect(h.calls[0].url).toBe('https://worker.example/api/v2/ohttp');
    expect(new Uint8Array(h.calls[0].init.body as ArrayBuffer)).toEqual(enc);
    const hdrs = new Headers(h.calls[0].init.headers);
    expect(hdrs.get(POW_HEADER)).toBe('b.n');
    expect(hdrs.get('x-forwarded-for')).toBeNull();
    expect(hdrs.get('x-real-ip')).toBeNull();
    expect(hdrs.get('cookie')).toBeNull();
    expect(JSON.stringify([...hdrs.entries()])).not.toContain('203.0.113.7');
    // the relay never opens the request
    expect(h.gateway).not.toHaveBeenCalled();
    expect(h.handle).not.toHaveBeenCalled();
  });

  it('the proof of work is checked here before anything is forwarded', async () => {
    process.env.P01_V2_POW_SECRET = 'ab'.repeat(32);
    const m = (await import('@/app/api/v2/ohttp/route')) as Post;
    const res = await m.POST(new Request('https://styx.example/api/v2/ohttp', { method: 'POST', body: new Uint8Array(100) }) as never);
    expect(res.status).toBe(428);
    expect(h.calls.length).toBe(0);
    expect(h.gateway).not.toHaveBeenCalled();
  });

  it("keepalive-2026-10-15: a submission is never sent twice, whether the worker's host answers 502 or the connection resets", async () => {
    const m = (await import('@/app/api/v2/ohttp/route')) as Post;
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => { calls.push(url); return new Response('', { status: 502 }); }));
    expect((await m.POST(new Request('https://styx.example/api/v2/ohttp', { method: 'POST', body: new Uint8Array(100) }) as never)).status).toBe(502);
    expect(calls).toEqual(['https://worker.example/api/v2/ohttp']);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => { calls.push(url); throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }); }));
    expect((await m.POST(new Request('https://styx.example/api/v2/ohttp', { method: 'POST', body: new Uint8Array(100) }) as never)).status).toBe(503);
    expect(calls.length).toBe(2);
  });

  it('a worker that does not answer: 503, and nothing is opened here', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('connect ECONNREFUSED'); }));
    const m = (await import('@/app/api/v2/ohttp/route')) as Post;
    const res = await m.POST(new Request('https://styx.example/api/v2/ohttp', { method: 'POST', body: new Uint8Array(100) }) as never);
    expect(res.status).toBe(503);
    expect(h.gateway).not.toHaveBeenCalled();
  });

  it('GET /api/v2/ohttp-keys: the gateway key config is the worker\'s, not a key of this site', async () => {
    const m = (await import('@/app/api/v2/ohttp-keys/route')) as Get;
    const res = await m.GET(new Request('https://styx.example/api/v2/ohttp-keys') as never);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/ohttp-keys');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([0, 41, 1]));
    expect(h.calls[0].url).toBe('https://worker.example/api/v2/ohttp-keys');
    expect(h.gateway).not.toHaveBeenCalled();
  });
});

describe('the client route of the build: the relay URL may be a path of this site', () => {
  const keep = { ...process.env };
  afterEach(() => { process.env = { ...keep }; });

  it('a relative NEXT_PUBLIC_P01_V2_OHTTP_RELAY_URL resolves against the origin (preview and every production domain)', async () => {
    const { createGateway, keyConfigPin } = await import('../../../../packages/pool-core/src/ohttp/index');
    const g = await createGateway({ keyId: 1, secretKey: new Uint8Array(32).fill(7), randomBytes: (n) => new Uint8Array(n) });
    process.env.NEXT_PUBLIC_P01_V2_OHTTP_RELAY_URL = '/api/v2/ohttp';
    process.env.NEXT_PUBLIC_P01_V2_OHTTP_KEY_CONFIG = Buffer.from(g.config).toString('hex');
    process.env.NEXT_PUBLIC_P01_V2_OHTTP_KEY_PIN = keyConfigPin(g.config);
    const { ohttpRouteFromEnv } = await import('@/lib/v2/live/ohttpRoute');
    const r = ohttpRouteFromEnv('https://styx.cash');
    expect(r?.relayUrl).toBe('https://styx.cash/api/v2/ohttp');
    expect(r?.authority).toBe('styx.cash');
    expect(Buffer.from(r!.keyConfig).toString('hex')).toBe(process.env.NEXT_PUBLIC_P01_V2_OHTTP_KEY_CONFIG);
    // the route the wallet then builds accepts it (https, pinned key)
    const { relayerRoute } = await import('../../../../packages/pool-core/src/transport/ohttp');
    expect(relayerRoute({ endpoints: ['https://styx.cash'], ohttp: r }, async () => { throw new Error('unused'); }).route.oblivious).toBe(true);
  });

  it('an absolute relay URL is kept; any part missing means no OHTTP (the plain notice)', async () => {
    const { ohttpRouteFromEnv } = await import('@/lib/v2/live/ohttpRoute');
    process.env.NEXT_PUBLIC_P01_V2_OHTTP_RELAY_URL = 'https://relay.example/ohttp';
    process.env.NEXT_PUBLIC_P01_V2_OHTTP_KEY_CONFIG = '00';
    process.env.NEXT_PUBLIC_P01_V2_OHTTP_KEY_PIN = 'ab';
    expect(ohttpRouteFromEnv('https://styx.cash')?.relayUrl).toBe('https://relay.example/ohttp');
    delete process.env.NEXT_PUBLIC_P01_V2_OHTTP_KEY_PIN;
    expect(ohttpRouteFromEnv('https://styx.cash')).toBeNull();
  });
});
