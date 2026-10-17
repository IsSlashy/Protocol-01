/**
 * Launch fix (founder 2026-10-07 point 73, risk R1): with P01_V2_WORKER_URL set, /api/v2/mirror serves the windows the
 * durable worker keeps on its volume instead of rebuilding them from the chain on every cold serverless instance. Only
 * the two existing queries are forwarded (last=1, epoch=<n>), nothing that identifies a wallet, and the same fixed-size
 * window for everyone. A completed epoch's window never changes: Vercel's edge keeps it (immutable), ?last stays short.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compactWindow, encodeRange, encodeWindow } from '@protocol-01/pool-core/mirror';

const h = vi.hoisted(() => ({ window: vi.fn(), calls: [] as { url: string; init: RequestInit }[], last: 7n }));

vi.mock('@/lib/v2/service', () => ({
  v2Service: () => ({ mirror: { window: h.window, lastCompletedEpoch: async () => { h.window(); return h.last; } } }),
  clientIp: () => '203.0.113.7',
}));

const WINDOW = 262_144;
const win = (e: number) => new Uint8Array(WINDOW).fill(e & 0xff);

/** rangeblocks-2026-10-17: a well-formed range of `count` empty windows from `from` (pool-core encodeRange) */
const range = (from: number, count: number) => encodeRange(BigInt(from), Array.from({ length: count }, (_, i) => compactWindow(encodeWindow(BigInt(from + i), []))));

type Get = { GET: (r: never) => Promise<Response> };
const load = async () => (await import('@/app/api/v2/mirror/route')) as Get;
const get = async (q: string, headers: Record<string, string> = {}) => (await load()).GET(new Request(`https://styx.example/api/v2/mirror${q}`, { headers }) as never);

describe('v2 mirror in worker mode: the windows come from the worker, cached at the edge', () => {
  let reply: (url: string) => Response;
  beforeEach(() => {
    process.env.P01_V2_WORKER_URL = 'https://worker.example';
    h.window.mockClear(); h.calls.length = 0;
    reply = (url) => {
      const q = new URL(url).searchParams;
      if (q.get('last') === '1') return new Response(JSON.stringify({ epoch: '1173' }), { status: 200, headers: { 'content-type': 'application/json' } });
      return new Response(win(Number(q.get('epoch'))), { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => { h.calls.push({ url, init }); return reply(url); }));
  });
  afterEach(() => { delete process.env.P01_V2_WORKER_URL; vi.unstubAllGlobals(); });

  it('?epoch=<n>: the worker window, byte for byte, immutable at the edge; no chain rebuild here', async () => {
    const res = await get('?epoch=42', { 'x-forwarded-for': '203.0.113.7', cookie: 'a=b', 'user-agent': 'wallet' });
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(win(42));
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    const cc = res.headers.get('cache-control') ?? '';
    expect(cc).toContain('immutable');
    expect(cc).toContain('s-maxage=31536000');
    expect(cc).toContain('public');
    expect(h.window).not.toHaveBeenCalled();
    expect(h.calls.length).toBe(1);
    expect(h.calls[0].url).toBe('https://worker.example/api/v2/mirror?epoch=42');
  });

  it('nothing of the client reaches the worker: no address, cookie, agent or other header', async () => {
    await get('?epoch=1', { 'x-forwarded-for': '203.0.113.7', 'x-real-ip': '203.0.113.7', cookie: 'a=b', 'user-agent': 'wallet', referer: 'https://styx.example/app' });
    expect(h.calls.length).toBe(1);
    const hdrs = new Headers(h.calls[0].init.headers);
    expect([...hdrs.keys()]).toEqual([]);
    expect(h.calls[0].init.method).toBe('GET');
    expect(h.calls[0].init.body).toBeUndefined();
  });

  it('?last=1: forwarded, short-lived at the edge (never immutable)', async () => {
    const res = await get('?last=1');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ epoch: '1173' });
    expect(h.calls[0].url).toBe('https://worker.example/api/v2/mirror?last=1');
    const cc = res.headers.get('cache-control') ?? '';
    expect(cc).not.toContain('immutable');
    const s = Number(/s-maxage=(\d+)/.exec(cc)?.[1] ?? NaN);
    expect(s).toBeGreaterThan(0);
    expect(s).toBeLessThanOrEqual(15);
  });

  it.each([
    ['not completed (404)', 404, JSON.stringify({ error: 'epoch not completed' })],
    ['busy (503)', 503, JSON.stringify({ error: 'mirror busy' })],
    ['worker error (500)', 500, ''],
  ])('a worker %s is passed on and never cached', async (_n, status, body) => {
    reply = () => new Response(body, { status, headers: { 'content-type': 'application/json' } });
    const res = await get('?epoch=99999');
    expect(res.status).toBe(status);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('a worker that does not answer: 503, not cached, and no rebuild here', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('connect ECONNREFUSED'); }));
    const res = await get('?epoch=3');
    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(h.window).not.toHaveBeenCalled();
  });

  // every other query is refused here: it never reaches the worker, so it can neither carry anything per wallet nor
  // dodge the edge cache key of a window (each cache miss costs Railway egress)
  it.each([
    [''], ['?epoch='], ['?epoch=042'], ['?epoch=-1'], ['?epoch=1.0'], ['?epoch=0x10'], ['?epoch=18446744073709551616'],
    ['?epoch=1&x=2'], ['?epoch=1&epoch=2'], ['?last=1&epoch=2'], ['?last=2'], ['?last='], ['?last=1&wallet=abc'], ['?commitment=ab'],
  ])('query %j: 400, nothing forwarded', async (q) => {
    const res = await get(q);
    expect(res.status).toBe(400);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(h.calls.length).toBe(0);
  });

  it('epoch 0 and the longest number the worker takes (19 digits) are canonical', async () => {
    expect((await get('?epoch=0')).status).toBe(200);
    expect((await get('?epoch=9999999999999999999')).status).toBe(200);
    expect(h.calls.map((c) => c.url)).toEqual(['https://worker.example/api/v2/mirror?epoch=0', 'https://worker.example/api/v2/mirror?epoch=9999999999999999999']);
  });
});

describe('v2 mirror ranges (rangeblocks-2026-10-17): aligned ranges of completed windows, checked before the edge keeps them', () => {
  let reply: (url: string) => Response;
  beforeEach(() => {
    process.env.P01_V2_WORKER_URL = 'https://worker.example';
    h.calls.length = 0;
    reply = (url) => {
      const m = /range=(\d+)-(\d+)$/.exec(url)!;
      return new Response(new Uint8Array(range(Number(m[1]), Number(m[2]) - Number(m[1]) + 1)), { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => { h.calls.push({ url, init }); return reply(url); }));
  });
  afterEach(() => { delete process.env.P01_V2_WORKER_URL; vi.unstubAllGlobals(); });

  it('?range=<from>-<to>: the worker range, byte for byte, immutable at the edge; nothing of the client forwarded', async () => {
    const res = await get('?range=256-511', { 'x-forwarded-for': '203.0.113.7', cookie: 'a=b' });
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(range(256, 256));
    expect(res.headers.get('cache-control')).toContain('immutable');
    expect(h.calls.map((c) => c.url)).toEqual(['https://worker.example/api/v2/mirror?range=256-511']);
    expect([...new Headers(h.calls[0].init.headers).keys()]).toEqual([]);
    expect((await get('?range=16-31')).status).toBe(200);
  });

  it.each([
    ['not a range', () => new Uint8Array(262_144).fill(3)],
    ['another range', () => range(512, 256)],
    ['a truncated range', () => range(256, 256).slice(0, -1)],
    ['a partial range', () => range(256, 255)],
  ])('%s from the worker is never cached: 422, no-store (the wallet asks smaller ones)', async (_n, body) => {
    reply = () => new Response(new Uint8Array(body()), { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    const res = await get('?range=256-511');
    expect(res.status).toBe(422);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('a range over the cap from the worker is not passed on (413, no-store): Vercel would refuse it', async () => {
    reply = () => new Response(new Uint8Array(4_000_001), { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    const res = await get('?range=256-511');
    expect(res.status).toBe(413);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it.each([
    ['not completed (404)', 404], ['too large (413)', 413], ['busy (503)', 503], ['an older worker (400)', 400],
  ])('a worker %s is passed on and never cached', async (_n, status) => {
    reply = () => new Response(JSON.stringify({ error: 'x' }), { status, headers: { 'content-type': 'application/json' } });
    const res = await get('?range=0-255');
    expect(res.status).toBe(status);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it.each([
    ['?range='], ['?range=0'], ['?range=1-256'], ['?range=0-254'], ['?range=0-31'], ['?range=0-511'], ['?range=00-255'], ['?range=0-0255'],
    ['?range=0-255&x=1'], ['?range=0-255&range=0-255'], ['?range=0-255&epoch=1'], ['?range=-1-254'], ['?range=0-255%20'],
    ['?range=18446744073709551616-18446744073709551631'],
  ])('query %j: 400, nothing forwarded', async (q) => {
    const res = await get(q);
    expect(res.status).toBe(400);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(h.calls.length).toBe(0);
  });
});

describe('v2 mirror without the worker (local build of the windows): the same cache rule', () => {
  beforeEach(() => {
    delete process.env.P01_V2_WORKER_URL;
    h.window.mockReset();
    h.window.mockImplementation(async (e: bigint) => win(Number(e)));
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('no network in this test'); }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('a completed window is immutable at the edge, a refused query is 400', async () => {
    const res = await get('?epoch=5');
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(win(5));
    expect(res.headers.get('cache-control')).toContain('immutable');
    expect((await get('?epoch=5&x=1')).status).toBe(400);
  });

  it('a range built here from the windows: immutable once complete and checked; not completed is 404, not cached', async () => {
    h.window.mockImplementation(async (e: bigint) => encodeWindow(e, []));
    h.last = 20n;
    const res = await get('?range=0-15');
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(range(0, 16));
    expect(res.headers.get('cache-control')).toContain('immutable');
    const late = await get('?range=16-31');
    expect(late.status).toBe(404);
    expect(late.headers.get('cache-control')).toBe('no-store');
    h.last = 7n;
  });

  it('a range built here from windows of the wrong epochs is never cached: 422, no-store (verify7 V13)', async () => {
    h.window.mockImplementation(async () => encodeWindow(0n, []));
    h.last = 20n;
    const res = await get('?range=0-15');
    expect(res.status).toBe(422);
    expect(res.headers.get('cache-control')).toBe('no-store');
    h.last = 7n;
  });
});
