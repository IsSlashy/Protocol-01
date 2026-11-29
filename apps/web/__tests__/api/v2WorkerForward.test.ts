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

  // merge-2026-11-08: the bound was then written as a number, 176,772 B (the V48 submission); the V61 proof made a
  // submission 233,252 B and the same 413 came back. The bound now follows SUBMISSION_BYTES, as the worker's own does.
  it('the forward bound is SUBMISSION_BYTES + 4,096, the worker\'s own: at the bound the body goes, one byte past is refused', async () => {
    const { SUBMISSION_BYTES } = await import('../../../../packages/pool-core/src/relayer/submission');
    const { forwardToOutcome } = await import('@/lib/v2/worker');
    const at = await forwardToOutcome('https://worker.example', '/api/v2/relay', 'POST', new Uint8Array(SUBMISSION_BYTES + 4_096));
    expect('res' in at && at.res.status).toBe(200);
    expect(h.calls.length).toBe(1);
    const past = await forwardToOutcome('https://worker.example', '/api/v2/relay', 'POST', new Uint8Array(SUBMISSION_BYTES + 4_097));
    expect('res' in past && past.res.status).toBe(413);
    expect(h.calls.length).toBe(1);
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

  // fix-2026-10-11 D1: right after a worker restart a sealed submission took about 20 s; the site gave up at 15 s and
  // answered 503 for a payment the worker had taken (it landed, and the client sent it again)
  it.each([
    ['relay', () => import('@/app/api/v2/relay/route')],
    ['ohttp', () => import('@/app/api/v2/ohttp/route')],
  ])('%s: the site waits for the worker past the slowest answer seen (20 s), well within the route', async (n, load) => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const m = (await load()) as { POST: (r: never) => Promise<Response> };
    await m.POST(new Request('https://x.example/api/v2/' + n, { method: 'POST', body: new Uint8Array(64) }) as never);
    const { FORWARD_TIMEOUT_MS } = await import('@/lib/v2/worker');
    expect(timeout).toHaveBeenCalledWith(FORWARD_TIMEOUT_MS);
    expect(FORWARD_TIMEOUT_MS).toBeGreaterThanOrEqual(45_000);
    timeout.mockRestore();
  });
});

describe('every route that forwards to the worker ends after its forward timeout (fix-2026-10-11 D1)', () => {
  it('maxDuration above the longest forward timeout of the route, within 300 s', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { FORWARD_TIMEOUT_MS, FORWARD_ROUTE_MAX_S } = await import('@/lib/v2/worker');
    const dir = path.join(__dirname, '../../app/api/v2');
    let n = 0;
    for (const r of fs.readdirSync(dir)) {
      const f = path.join(dir, r, 'route.ts');
      if (!fs.existsSync(f)) continue;
      const src = fs.readFileSync(f, 'utf8');
      if (!/\bforward(To|ToOutcome)?\(/.test(src)) continue;
      n++;
      const max = /export const maxDuration = (\d+);/.exec(src);
      expect(max, `${r}: maxDuration`).not.toBeNull();
      const literal = [...src.matchAll(/(\d{1,3}_\d{3})\)/g)].map((x) => Number(x[1].replace('_', '')));
      const longest = Math.max(FORWARD_TIMEOUT_MS, ...literal);
      if (/\bforwardToOutcome\(/.test(src)) {
        // keepalive-2026-10-15: the sealed read relay can send again once, each forward bounded by its own timeout
        expect(literal.length, r).toBeGreaterThan(0);
        expect(Number(max![1]) * 1000, r).toBeGreaterThan(2 * Math.max(...literal) + 10_000);
      } else {
        expect(Number(max![1]) * 1000, r).toBeGreaterThan(longest + 10_000);
      }
      expect(Number(max![1]), r).toBeLessThanOrEqual(300);
      if (Number(max![1]) !== 300) expect(Number(max![1]), r).toBe(FORWARD_ROUTE_MAX_S);
    }
    expect(n).toBeGreaterThanOrEqual(9);
  });
});
