/**
 * Founder 2026-10-07 point 86: the site is the OHTTP RELAY of the app's chain reads. It sees the client address and a
 * sealed body it cannot open, limits reads per address for the current minute (RFC 9458: the relay limits on the
 * gateway's behalf), and forwards the body as is to the worker (the gateway) with the relay token derived from the
 * proof-of-work secret, never with the client address. A read needs no proof of work. An older worker (no read path)
 * makes this route answer 404, so the app falls back to the plain read proxy and says so.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readRelayToken } from '../../../../packages/pool-core/src/server/read';

const h = vi.hoisted(() => ({ calls: [] as { url: string; init: RequestInit }[], status: 200 }));
const SECRET = 'ab'.repeat(32);

describe('the OHTTP read relay (/api/v2/ohttp-read)', () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.P01_V2_WORKER_URL = 'https://worker.example';
    process.env.P01_V2_POW_SECRET = SECRET;
    process.env.P01_V2_READ_PER_IP_MINUTE = '3';
    h.calls.length = 0; h.status = 200;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      h.calls.push({ url, init });
      return new Response(new Uint8Array(1_056).fill(5), { status: h.status, headers: { 'content-type': 'message/ohttp-res' } });
    }));
  });
  afterEach(() => {
    for (const k of ['P01_V2_WORKER_URL', 'P01_V2_POW_SECRET', 'P01_V2_READ_PER_IP_MINUTE']) delete process.env[k];
    vi.unstubAllGlobals();
  });

  const post = async (body: Uint8Array, ip = '203.0.113.7') => {
    const m = (await import('@/app/api/v2/ohttp-read/route')) as { POST: (r: never) => Promise<Response> };
    return m.POST(new Request('https://x.example/api/v2/ohttp-read', { method: 'POST', body: body as BodyInit, headers: { 'x-forwarded-for': ip, 'content-type': 'message/ohttp-req' } }) as never);
  };

  it('forwards the sealed body as is to the worker, with the relay token, no proof of work and no client address', async () => {
    const body = new Uint8Array(2_103).fill(7);
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('message/ohttp-res');
    expect(new Uint8Array(await res.arrayBuffer()).length).toBe(1_056);
    expect(h.calls.length).toBe(1);
    expect(h.calls[0].url).toBe('https://worker.example/api/v2/ohttp-read');
    expect(new Uint8Array(h.calls[0].init.body as ArrayBuffer)).toEqual(body);
    const hdrs = new Headers(h.calls[0].init.headers);
    expect(hdrs.get('x-styx-read-relay')).toBe(readRelayToken(Uint8Array.from(Buffer.from(SECRET, 'hex'))));
    expect(hdrs.get('x-styx-pow')).toBeNull();
    expect(hdrs.get('x-forwarded-for')).toBeNull();
    expect(JSON.stringify([...hdrs.entries()])).not.toContain('203.0.113.7');
  });

  it('limits reads per address for the current minute (429), other addresses unaffected', async () => {
    const body = new Uint8Array(2_103);
    expect([(await post(body)).status, (await post(body)).status, (await post(body)).status]).toEqual([200, 200, 200]);
    expect((await post(body)).status).toBe(429);
    expect((await post(body, '198.51.100.9')).status).toBe(200);
    expect(h.calls.length).toBe(4);
  });

  it('an older worker (no read path: it asks for a proof of work, or knows no such path) makes this route answer 404', async () => {
    h.status = 428;
    expect((await post(new Uint8Array(2_103))).status).toBe(404);
    h.status = 404;
    expect((await post(new Uint8Array(2_103))).status).toBe(404);
    // a busy worker is not a missing one
    h.status = 503;
    expect((await post(new Uint8Array(2_103))).status).toBe(503);
  });

  // keepalive-2026-10-15 (founder go): the worker's host answered 502, or the connection failed, on 0.13 % of reads
  const answers = (...a: (number | Error | DOMException)[]) => vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    h.calls.push({ url, init });
    const next = a.shift()!;
    if (typeof next !== 'number') throw next;
    return new Response(new Uint8Array(next === 200 ? 1_056 : 0).fill(5), { status: next, headers: { 'content-type': next === 200 ? 'message/ohttp-res' : 'text/html' } });
  }));
  const reset = () => new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });

  it('a read whose forward gets a 502 or a reset goes again once, at once, as the same sealed bytes; the answer passes sealed', async () => {
    const body = new Uint8Array(2_103).fill(9);
    for (const first of [502, reset()]) {
      h.calls.length = 0;
      answers(first, 200);
      const res = await post(body, `198.51.100.${h.calls.length + (first === 502 ? 1 : 2)}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('message/ohttp-res');
      expect(new Uint8Array(await res.arrayBuffer()).length).toBe(1_056);
      expect(h.calls.length).toBe(2);
      expect(new Uint8Array(h.calls[1].init.body as ArrayBuffer)).toEqual(body);
    }
  });

  it('a read is sent again once only, and not after a timeout', async () => {
    answers(502, 502);
    expect((await post(new Uint8Array(2_103), '198.51.100.20')).status).toBe(502);
    expect(h.calls.length).toBe(2);
    h.calls.length = 0;
    answers(reset(), reset());
    expect((await post(new Uint8Array(2_103), '198.51.100.21')).status).toBe(503);
    expect(h.calls.length).toBe(2);
    h.calls.length = 0;
    answers(new DOMException('The operation timed out.', 'TimeoutError'), 200);
    expect((await post(new Uint8Array(2_103), '198.51.100.22')).status).toBe(503);
    expect(h.calls.length).toBe(1);
    // any other answer passes as before, once
    h.calls.length = 0;
    answers(503, 200);
    expect((await post(new Uint8Array(2_103), '198.51.100.23')).status).toBe(503);
    expect(h.calls.length).toBe(1);
  });

  it('refuses an oversized body before forwarding; without a worker or a gateway here there is no read relay (404)', async () => {
    expect((await post(new Uint8Array(70_000))).status).toBe(413);
    expect(h.calls.length).toBe(0);
    delete process.env.P01_V2_WORKER_URL;
    expect((await post(new Uint8Array(2_103))).status).toBe(404);
    expect(h.calls.length).toBe(0);
  });
});
