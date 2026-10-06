/**
 * WP10c (founder point 47b): the Vercel v2 routes check the anonymous proof of work before anything else: a missing or
 * wrong solution gets 428 with the bucket's shared challenge, no flow runs here and nothing is forwarded; a solved one
 * reaches the local relayer, or the worker with its header (the worker checks it again at its adaptive difficulty).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { solvePow } from '../../../../packages/pool-core/src/pow';

const h = vi.hoisted(() => ({ submit: vi.fn(), calls: [] as { url: string; init: RequestInit }[] }));

// after() needs a request scope that a unit test does not have; the flow it keeps alive is mocked anyway
vi.mock('next/server', async () => ({ ...(await vi.importActual<typeof import('next/server')>('next/server')), after: () => {} }));
vi.mock('@/lib/v2/service', () => ({
  v2Service: () => ({ relayer: { idle: async () => {}, submit: h.submit, counters: () => ({ queued: 0, running: 0 }) }, submitter: new Uint8Array(32) }),
  clientIp: () => '203.0.113.7',
  v2Gateway: async () => null,
}));
vi.mock('@protocol-01/pool-core/server', async () => {
  const real = await vi.importActual<typeof import('../../../../packages/pool-core/src/pow')>('../../../../packages/pool-core/src/pow');
  const run = async () => { h.submit(); return { status: 200, body: new Uint8Array(32), contentType: 'application/octet-stream' }; };
  return { handleRelay: run, handleMigrate: run, handleSweep: run, createPowGate: real.createPowGate, powSecretFromHex: real.powSecretFromHex, POW_HEADER: real.POW_HEADER, POW_PATH: real.POW_PATH };
});

const SECRET = '11'.repeat(32);
const routes = [
  ['relay', () => import('@/app/api/v2/relay/route')],
  ['migrate', () => import('@/app/api/v2/migrate/route')],
  ['sweep', () => import('@/app/api/v2/sweep/route')],
] as const;

async function challenge() {
  const m = (await import('@/app/api/v2/pow/route')) as { GET: (r: never) => Promise<Response> };
  const r = await m.GET(new Request('https://x.example/api/v2/pow') as never);
  expect(r.status).toBe(200);
  return r.json();
}

describe('v2 routes: the proof of work comes first', () => {
  beforeEach(() => {
    process.env.P01_V2_POW_SECRET = SECRET; process.env.P01_V2_POW_BASE_BITS = '8';
    h.submit.mockClear(); h.calls.length = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => { h.calls.push({ url, init }); return new Response(new Uint8Array(32), { status: 200, headers: { 'content-type': 'application/octet-stream' } }); }));
  });
  afterEach(() => { delete process.env.P01_V2_POW_SECRET; delete process.env.P01_V2_POW_BASE_BITS; delete process.env.P01_V2_WORKER_URL; vi.unstubAllGlobals(); });

  it.each(routes)('%s (local relayer): missing and wrong solutions get 428 and run nothing; a solved body runs once', async (n, load) => {
    const m = (await load()) as { POST: (r: never) => Promise<Response> };
    const body = new Uint8Array(64).fill(3);
    const post = (hdr?: string) => m.POST(new Request('https://x.example/api/v2/' + n, { method: 'POST', body, headers: hdr ? { 'x-styx-pow': hdr } : {} }) as never);
    const r0 = await post();
    expect(r0.status).toBe(428);
    expect(((await r0.json()) as { error: string }).error).toBe('pow-missing');
    expect((await post('0.0000000000000000')).status).toBe(428);
    expect(h.submit).not.toHaveBeenCalled();
    const ch = await challenge();
    expect(await challenge()).toEqual(ch); // the same bytes for every client
    const sol = solvePow(ch, body).header;
    expect((await post(sol)).status).toBe(200);
    expect(h.submit).toHaveBeenCalledTimes(1);
    expect((await post(sol)).status).toBe(428); // reused
    expect(h.submit).toHaveBeenCalledTimes(1);
  });

  it('worker mode: refused before any forward; a solved body is forwarded with its header; the challenge comes from the worker', async () => {
    process.env.P01_V2_WORKER_URL = 'https://worker.example';
    const m = (await import('@/app/api/v2/relay/route')) as { POST: (r: never) => Promise<Response> };
    const body = new Uint8Array(64).fill(4);
    expect((await m.POST(new Request('https://x.example/api/v2/relay', { method: 'POST', body }) as never)).status).toBe(428);
    expect(h.calls.length).toBe(0);
    const { createPowGate } = await import('../../../../packages/pool-core/src/pow');
    const ch = createPowGate({ secret: Uint8Array.from(Buffer.from(SECRET, 'hex')), baseBits: 8 }).challenge();
    const sol = solvePow(ch, body).header;
    expect((await m.POST(new Request('https://x.example/api/v2/relay', { method: 'POST', body, headers: { 'x-styx-pow': sol } }) as never)).status).toBe(200);
    expect(h.calls.length).toBe(1);
    expect(new Headers(h.calls[0].init.headers).get('x-styx-pow')).toBe(sol);
    h.calls.length = 0;
    const p = (await import('@/app/api/v2/pow/route')) as { GET: (r: never) => Promise<Response> };
    await p.GET(new Request('https://x.example/api/v2/pow') as never);
    expect(h.calls[0].url).toBe('https://worker.example/api/v2/pow');
    expect(h.submit).not.toHaveBeenCalled();
  });
});
