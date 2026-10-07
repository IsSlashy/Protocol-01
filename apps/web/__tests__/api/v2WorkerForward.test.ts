/**
 * WP10c (founder point 45, item 4): with P01_V2_WORKER_URL set, the Vercel v2 routes only validate and enqueue: they
 * forward the padded body to the one durable relayer worker and answer its fixed ack. They never run a flow (no
 * in-process relayer is called), and they forward no client address.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ submit: vi.fn(), calls: [] as { url: string; init: RequestInit }[] }));

vi.mock('@/lib/v2/service', () => ({
  v2Service: () => ({ relayer: { idle: async () => {}, submit: h.submit }, submitter: new Uint8Array(32) }),
  clientIp: () => '203.0.113.7',
}));
vi.mock('@protocol-01/pool-core/server', () => {
  const run = async () => { h.submit(); return { status: 200, body: new Uint8Array(32), contentType: 'application/octet-stream' }; };
  return { handleRelay: run, handleMigrate: run, handleSweep: run };
});

describe('v2 routes forward to the durable worker when it is configured', () => {
  beforeEach(() => {
    process.env.P01_V2_WORKER_URL = 'https://worker.example';
    h.submit.mockClear(); h.calls.length = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => { h.calls.push({ url, init }); return new Response(new Uint8Array(32), { status: 200, headers: { 'content-type': 'application/octet-stream' } }); }));
  });
  afterEach(() => { delete process.env.P01_V2_WORKER_URL; vi.unstubAllGlobals(); });

  it.each([
    ['relay', () => import('@/app/api/v2/relay/route')],
    ['migrate', () => import('@/app/api/v2/migrate/route')],
    ['sweep', () => import('@/app/api/v2/sweep/route')],
  ])('%s: the body goes to the worker, no flow runs here, no client address leaves', async (n, load) => {
    const m = (await load()) as { POST: (r: never) => Promise<Response> };
    const body = new Uint8Array(64).fill(7);
    const res = await m.POST(new Request('https://x.example/api/v2/' + n, { method: 'POST', body, headers: { 'x-forwarded-for': '203.0.113.7' } }) as never);
    expect(res.status).toBe(200);
    expect(h.submit).not.toHaveBeenCalled();
    expect(h.calls.length).toBe(1);
    expect(h.calls[0].url).toBe(`https://worker.example/api/v2/${n}`);
    expect(new Uint8Array(h.calls[0].init.body as ArrayBuffer)).toEqual(body);
    const hdrs = new Headers(h.calls[0].init.headers);
    expect(hdrs.get('x-forwarded-for')).toBeNull();
    expect(JSON.stringify([...hdrs.entries()])).not.toContain('203.0.113.7');
  });

  // WP10d, found live 2026-10-06 (browser P through next dev in the Vercel role): every real submission is
  // SUBMISSION_BYTES (176,772 B), and the forward refused anything above 64 KiB with 413, so no payment could reach the
  // worker through Vercel. The relay, migrate and sweep forwards must carry a full padded submission.
  it.each([
    ['relay', () => import('@/app/api/v2/relay/route')],
    ['migrate', () => import('@/app/api/v2/migrate/route')],
    ['sweep', () => import('@/app/api/v2/sweep/route')],
  ])('%s: a full padded submission (SUBMISSION_BYTES) is forwarded whole, not refused', async (n, load) => {
    const { SUBMISSION_BYTES } = await import('../../../../packages/pool-core/src/relayer/submission');
    const m = (await load()) as { POST: (r: never) => Promise<Response> };
    const body = new Uint8Array(SUBMISSION_BYTES).fill(9);
    const res = await m.POST(new Request('https://x.example/api/v2/' + n, { method: 'POST', body }) as never);
    expect(res.status).toBe(200);
    expect(h.calls.length).toBe(1);
    expect(new Uint8Array(h.calls[0].init.body as ArrayBuffer).length).toBe(SUBMISSION_BYTES);
  });

  it('status: GET ?id= is answered by the worker', async () => {
    const m = (await import('@/app/api/v2/status/route')) as { GET: (r: never) => Promise<Response> };
    const res = await m.GET(new Request('https://x.example/api/v2/status?id=' + 'ab'.repeat(16)) as never);
    expect(res.status).toBe(200);
    expect(h.calls[0].url).toBe('https://worker.example/api/v2/status?id=' + 'ab'.repeat(16));
  });

  it('a worker that does not answer: 503, and still nothing runs here', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('connect ECONNREFUSED'); }));
    const m = (await import('@/app/api/v2/relay/route')) as { POST: (r: never) => Promise<Response> };
    const res = await m.POST(new Request('https://x.example/api/v2/relay', { method: 'POST', body: new Uint8Array(64) }) as never);
    expect(res.status).toBe(503);
    expect(h.submit).not.toHaveBeenCalled();
  });
});
