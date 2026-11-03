/**
 * WP10c (founder point 47b): the anonymous proof of work in front of every v2 relayer POST. Missing, malformed, stale,
 * weak and reused solutions are refused with zero expensive work (the relayer is never called); the difficulty adapts
 * to the global load; the GET challenge is the same bytes for everyone; an honest client passes through powFetch.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createPowGate, nextNonce, POW_HEADER, POW_PATH, solvePow, zeroBits, powDigest } from '../src/pow.js';
import { powFetch } from '../src/transport/pow.js';
import { createRelayerHttpServer } from '../src/server/node.js';
import type { Relayer } from '../src/relayer/index.js';
import type { FetchLike } from '../src/transport/http.js';

const secret = new Uint8Array(32).fill(7);
const body = (n: number) => new Uint8Array(512).fill(n);

describe('pow gate (unit)', () => {
  it('accepts a solution once; refuses missing, malformed, stale, weak, reused and another body', () => {
    let t = 1_000_000;
    const g = createPowGate({ secret, baseBits: 10, now: () => t });
    const ch = g.challenge();
    expect(ch.bits).toBe(10);
    const { header } = solvePow(ch, body(1));
    expect(g.check(undefined, body(1))).toBe('pow-missing');
    expect(g.check('zz', body(1))).toBe('pow-malformed');
    expect(g.check(header, body(2))).toBe('pow-weak'); // bound to the body (fails with probability 1 - 2^-10)
    expect(g.check(header, body(1))).toBeNull();
    expect(g.check(header, body(1))).toBe('pow-reused');
    const h2 = solvePow(g.challenge(), body(3)).header;
    t += 2 * 120_000 + 1; // two buckets later
    expect(g.check(h2, body(3))).toBe('pow-stale');
  });

  it('the challenge is the same for every client in a bucket and changes with the bucket', () => {
    let t = 5_000_000;
    const g = createPowGate({ secret, now: () => t });
    const a = g.challenge(); const b = g.challenge();
    expect(a).toEqual(b);
    t += 120_000;
    expect(g.challenge().challenge).not.toBe(a.challenge);
    // another server secret gives another challenge
    expect(createPowGate({ secret: new Uint8Array(32).fill(8), now: () => t }).challenge().challenge).not.toBe(g.challenge().challenge);
  });

  it('the difficulty adapts to the load and to the request rate', () => {
    let load = 0; let t = 0;
    const g = createPowGate({ secret, baseBits: 8, maxBits: 14, load: () => load, ratePerMinute: 10, now: () => t });
    expect(g.bits()).toBe(8);
    load = 0.5; expect(g.bits()).toBe(10);
    load = 1; expect(g.bits()).toBe(12);
    load = 9; expect(g.bits()).toBe(14);
    load = 0;
    for (let i = 0; i < 10; i++) { const ch = g.challenge(); expect(g.check(solvePow(ch, body(10 + i)).header, body(10 + i))).toBeNull(); }
    expect(g.bits()).toBe(12); // 10 POSTs in the minute = load 1
    t += 60_001;
    expect(g.bits()).toBe(8);
  });

  it('measured: the solve time at the launch difficulty (16 bits), 20 bodies', () => {
    const g = createPowGate({ secret, baseBits: 16 });
    const ms: number[] = []; const iters: number[] = [];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      const r = solvePow(g.challenge(), body(100 + i));
      ms.push(performance.now() - t0); iters.push(r.iters);
      expect(g.check(r.header, body(100 + i))).toBeNull();
    }
    ms.sort((a, b) => a - b);
    const per = ms.reduce((s, x) => s + x, 0) / iters.reduce((s, x) => s + x, 0);
    console.log(`[pow] node 16 bits: median ${ms[10].toFixed(0)} ms, max ${ms[19].toFixed(0)} ms, ${(per * 1000).toFixed(2)} us per hash`);
    expect(zeroBits(powDigest(new Uint8Array(32), new Uint8Array(1), new Uint8Array(8)))).toBeGreaterThanOrEqual(0);
  });
});

describe('privacy-2026-11 fix 1: the nonce sent tells nothing of the number of tries', () => {
  const low = (header: string) => Number.parseInt(header.split('.')[1].slice(8), 16);
  const nonceOf = (header: string) => BigInt(`0x${header.split('.')[1]}`);
  /** of 64 solutions at 4 bits (about 16 tries each), how many have a low half below 2^20 */
  function smallLows(rng?: { fill(out: Uint8Array): void }) {
    const g = createPowGate({ secret, baseBits: 4 });
    let small = 0;
    const starts = new Set<bigint>();
    for (let i = 0; i < 64; i++) {
      const r = solvePow(g.challenge(), body(200 + i), rng ? { rng } : {});
      expect(g.check(r.header, body(200 + i))).toBeNull();
      if (low(r.header) < 2 ** 20) small++;
      starts.add((nonceOf(r.header) - BigInt(r.iters - 1) + (1n << 64n)) % (1n << 64n));
    }
    return { small, starts: starts.size };
  }

  it('from the CSPRNG: the low halves are spread over 2^32 and every solve starts elsewhere', () => {
    const s = smallLows();
    // P(low < 2^20) = 2^-12 per solve: 8 or more of 64 has probability below 1e-20
    expect(s.small).toBeLessThan(8);
    expect(s.starts).toBe(64);
  });

  it('positive control: a start at 0 (the counting nonce of before) is caught by the same measure', () => {
    const zero = { fill: (out: Uint8Array) => out.fill(0) };
    const s = smallLows(zero);
    expect(s.small).toBe(64);
    expect(s.starts).toBe(1);
  });

  it('the nonce is the start plus the tries less one, as one 64-bit counter that wraps', () => {
    const at = (bytes: number[]) => ({ fill: (out: Uint8Array) => out.set(bytes) });
    const g = createPowGate({ secret, baseBits: 3 });
    for (const start of [[1, 2, 3, 4, 0xff, 0xff, 0xff, 0xf0], [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xf8]]) {
      const r = solvePow(g.challenge(), body(9), { rng: at(start) });
      const s = BigInt(`0x${Buffer.from(start).toString('hex')}`);
      expect(nonceOf(r.header)).toBe((s + BigInt(r.iters - 1)) % (1n << 64n));
    }
    const dv = new DataView(new Uint8Array([0, 0, 0, 7, 0xff, 0xff, 0xff, 0xff]).buffer);
    nextNonce(dv);
    expect([dv.getUint32(0), dv.getUint32(4)]).toEqual([8, 0]);
    const top = new DataView(new Uint8Array(8).fill(0xff).buffer);
    nextNonce(top);
    expect([top.getUint32(0), top.getUint32(4)]).toEqual([0, 0]);
  });
});

describe('pow on the worker HTTP server: zero expensive work before it', () => {
  let server: Server | null = null;
  afterEach(() => { server?.close(); server = null; });

  let load = 0;
  async function start(bits = 10) {
    load = 0;
    let calls = 0;
    const relayer = { submit: async () => { calls++; return new Uint8Array(64); }, migrate: async () => { calls++; return new Uint8Array(64); }, sweep: async () => { calls++; return new Uint8Array(64); }, status: () => ({ state: 'unknown' }) } as unknown as Relayer;
    const pow = createPowGate({ secret, baseBits: bits, load: () => load });
    server = createRelayerHttpServer({ relayer, submitterKey: new Uint8Array(32), ipMode: 'none', maxBodyBytes: 70_000, requestTimeoutMs: 5_000, headersTimeoutMs: 2_000, maxConnections: 64, pow });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    return { base, calls: () => calls, pow };
  }

  it('missing, wrong, stale and reused solutions get 428 and never reach the relayer; a solved one reaches it once', async () => {
    const s = await start();
    const post = (path: string, b: Uint8Array, h?: string) => fetch(`${s.base}${path}`, { method: 'POST', body: b.slice().buffer, headers: h ? { [POW_HEADER]: h } : {} });
    for (const path of ['/api/v2/relay', '/api/v2/migrate', '/api/v2/sweep']) {
      const r = await post(path, body(1));
      expect(r.status).toBe(428);
      const j = await r.json() as { error: string; bits: number; challenge: string };
      expect(j.error).toBe('pow-missing');
      expect(j.bits).toBe(10);
    }
    expect((await post('/api/v2/relay', body(1), '1.0000000000000000')).status).toBe(428);
    const ch = await (await fetch(`${s.base}${POW_PATH}`)).json();
    const { header } = solvePow(ch, body(1));
    expect((await post('/api/v2/relay', body(2), header)).status).toBe(428); // another body
    expect(s.calls()).toBe(0);
    expect((await post('/api/v2/relay', body(1), header)).status).toBe(200);
    expect(s.calls()).toBe(1);
    expect((await post('/api/v2/relay', body(1), header)).status).toBe(428); // reused
    expect(s.calls()).toBe(1);
  });

  it('the GET challenge answers the same bytes to every client; GET of the submitter key needs no work', async () => {
    const s = await start();
    const a = await (await fetch(`${s.base}${POW_PATH}`)).text();
    const b = await (await fetch(`${s.base}${POW_PATH}`)).text();
    expect(a).toBe(b);
    expect((await fetch(`${s.base}/api/v2/relay`)).status).toBe(200);
  });

  it('an honest client through powFetch passes, and re-solves once when the difficulty rose meanwhile', async () => {
    const s = await start(8);
    const raw: FetchLike = async (url, init) => {
      const r = await fetch(url, { method: init?.method, body: init?.body ? init.body.slice().buffer : undefined, headers: init?.headers });
      return { ok: r.ok, status: r.status, arrayBuffer: () => r.arrayBuffer(), json: () => r.json() };
    };
    let solves = 0;
    const f = powFetch(raw, async (ch, b) => { solves++; return solvePow(ch, b).header; });
    expect((await f(`${s.base}/api/v2/relay`, { method: 'POST', body: body(5) })).status).toBe(200);
    expect(s.calls()).toBe(1);
    // the difficulty rises between the client's challenge read and its POST: a 428 with the new challenge, one
    // re-solve, then 200 (the first solution clears the new bits with probability 1/16 only)
    const f2 = powFetch(raw, async (ch, b) => { solves++; if (solves === 2) load = 1; return solvePow(ch, b).header; });
    const r = await f2(`${s.base}/api/v2/relay`, { method: 'POST', body: body(6) });
    expect(r.status).toBe(200);
    expect(s.calls()).toBe(2);
  });
});

describe('powFetch against a relayer without the proof of work', () => {
  it('a 404 on the challenge sends the POST without a solution (the gate is off there)', async () => {
    const seen: (string | undefined)[] = [];
    const inner: FetchLike = async (url, init) => {
      if (new URL(url).pathname === POW_PATH) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0), json: async () => ({}) };
      seen.push(init?.headers?.[POW_HEADER]);
      return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(64), json: async () => ({}) };
    };
    const f = powFetch(inner, async () => { throw new Error('no solve expected'); });
    expect((await f('https://r.test/api/v2/relay', { method: 'POST', body: new Uint8Array(8) })).status).toBe(200);
    expect(seen).toEqual([undefined]);
  });
});

