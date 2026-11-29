/**
 * privacy-2026-11 fix 7 (plan review P5, report I3): a device that came back asked first the range or the window that
 * holds the first window it lacked, so the site's records dated its last session (to 256 or 16 windows, or exactly).
 * With the tail (transport/http.ts catchUpPlan), the first sync of a page asks the same URLs whatever the device holds:
 * one answer for every device seen within the tail, another (the new device's) for every device away longer.
 */
import { describe, expect, it } from 'vitest';
import { compactWindow, createMirror, encodeRange, encodeWindow, expandWindow, parseRange, type EpochSource, type Mirror } from '../src/mirror/index.js';
import { handleMirror } from '../src/server/handlers.js';
import { catchUpPlan, httpMirror, TAIL_RANGES, type FetchLike } from '../src/transport/http.js';
import { PoolReplica } from '../src/sync.js';
import { h } from './fixture.js';

/** synthetic events (never a pool log, so a replica applies them as nothing): sizes vary, a third of epochs empty */
function eventsOf(e: bigint): Uint8Array[] {
  const n = Number(e % 3n);
  return Array.from({ length: n }, (_, i) => new Uint8Array(1 + Number((e * 7n + BigInt(i) * 13n) % 500n)).fill(Number(e & 0x7fn) | 0x80));
}
const source = (last: bigint): EpochSource => ({ lastCompletedEpoch: async () => last, events: async (e) => eventsOf(e) });
const reply = (r: { status: number; body: Uint8Array | string }) => {
  const b = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body;
  return { ok: r.status === 200, status: r.status, arrayBuffer: async () => b.slice().buffer, json: async () => JSON.parse(new TextDecoder().decode(b)) };
};
function wire(mirror: Mirror, tamper?: (u: URL) => 'throw' | { status: number; body: string } | null) {
  const urls: string[] = [];
  const fetchFn: FetchLike = async (url) => {
    urls.push(url);
    const u = new URL(url);
    const t = tamper?.(u);
    if (t === 'throw') throw new Error('connection reset');
    if (t) return reply(t);
    return reply(await handleMirror(mirror, u.searchParams));
  };
  return { urls, fetchFn, asked: () => urls.filter((x) => !x.endsWith('?last=1')).map((x) => x.split('?')[1]).sort() };
}
const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a.buffer, a.byteOffset, a.length).equals(Buffer.from(b.buffer, b.byteOffset, b.length));

/** a device that holds every window before `from` opens the page: one pull; each window it applied is the mirror's own */
async function reopen(truth: Mirror, from: bigint, o: { tail: boolean; tamper?: Parameters<typeof wire>[1] }) {
  const net = wire(truth, o.tamper);
  const m = httpMirror('https://m.test', net.fetchFn, { retryMs: 1, tail: o.tail });
  const r = new PoolReplica(h);
  r.nextEpoch = from;
  const seen = new Map<bigint, Uint8Array>();
  await r.pull({ lastCompletedEpoch: () => m.lastCompletedEpoch(), window: async (e) => { const b = await m.window(e); seen.set(e, b); return b; } });
  const last = await truth.lastCompletedEpoch();
  expect(r.nextEpoch).toBe(last + 1n);
  for (const [e, b] of seen) expect(same(b, await truth.window(e)), `window ${e}`).toBe(true);
  return { net, m, seen };
}

describe('privacy-2026-11 fix 7: the catch-up plan', () => {
  it('the newest 16 complete ranges of 16, the windows after them, and the ranges of 256 for a device away longer', () => {
    const p = catchUpPlan(8_070n);
    expect(p.tail.map((r) => `${r.from}+${r.count}`)).toEqual(Array.from({ length: 16 }, (_, k) => `${7_808 + 16 * k}+16`));
    expect(p.singles).toEqual([8_064n, 8_065n, 8_066n, 8_067n, 8_068n, 8_069n, 8_070n]);
    expect(p.tailStart).toBe(7_808n);
    expect(p.cold.map((r) => r.from)).toEqual(Array.from({ length: 31 }, (_, k) => BigInt(256 * k)));
    expect(p.cold.every((r) => r.count === 256n)).toBe(true);
    // every range asked is one the mirror serves (aligned, complete)
    for (const r of [...p.tail, ...p.cold]) expect(parseRange(`${r.from}-${r.from + r.count - 1n}`)).toEqual(r);
    for (const r of [...p.tail, ...p.cold]) expect(r.from + r.count - 1n).toBeLessThanOrEqual(8_070n);
    expect(TAIL_RANGES).toBe(16);
    // the tail spans 256 to 271 windows, wherever the last one falls
    for (const last of [8_063n, 8_064n, 8_078n, 8_079n]) {
      const q = catchUpPlan(last);
      expect(Number(last + 1n - q.tailStart)).toBeGreaterThanOrEqual(256);
      expect(Number(last + 1n - q.tailStart)).toBeLessThanOrEqual(271);
    }
    // a young pool: what exists
    expect(catchUpPlan(100n)).toEqual({ tail: [0n, 16n, 32n, 48n, 64n, 80n].map((from) => ({ from, count: 16n })), singles: [96n, 97n, 98n, 99n, 100n], tailStart: 0n, cold: [] });
    expect(catchUpPlan(-1n)).toEqual({ tail: [], singles: [], tailStart: 0n, cold: [] });
    expect(catchUpPlan(255n).cold).toEqual([{ from: 0n, count: 256n }]);
    expect(catchUpPlan(254n).cold).toEqual([]);
  });
});

describe('privacy-2026-11 fix 7: the site cannot date the last session', () => {
  // last completed epoch 700: the tail is 432..687 in ranges of 16, then 688..700 alone
  const L = 700n;
  const recent = [701n, 699n, 664n, 460n, 432n];
  const away = [431n, 412n, 124n, 0n];

  it('without the tail (the positive control): each device asks something else', async () => {
    const truth = createMirror(source(L));
    const seen = new Set<string>();
    for (const from of [...recent, ...away].filter((x) => x !== 432n && x !== 431n)) seen.add(JSON.stringify((await reopen(truth, from, { tail: false })).net.asked()));
    // 7 devices, 5 answers: devices that lack a window of the same complete range of 256 look alike (460 and 412, 124
    // and the new device); every other one is told apart, to the range of 16 or to the window
    expect(seen.size).toBe(5);
  }, 120_000);

  it('with the tail: every device seen within the tail asks the same URLs; every device away longer asks the new device\'s', async () => {
    const truth = createMirror(source(L));
    const sets = async (xs: bigint[]) => Promise.all(xs.map(async (from) => (await reopen(truth, from, { tail: true })).net.asked()));
    const a = await sets(recent);
    for (const x of a) expect(x).toEqual(a[0]);
    const tail = [...Array.from({ length: 16 }, (_, k) => `range=${432 + 16 * k}-${447 + 16 * k}`), ...Array.from({ length: 13 }, (_, k) => `epoch=${688 + k}`)].sort();
    expect(a[0]).toEqual(tail);
    const b = await sets(away);
    for (const x of b) expect(x).toEqual(b[0]);
    expect(b[0]).toEqual([...tail, 'range=0-255', 'range=256-511'].sort());
    // and in the same order: the tail first, then the ranges of 256 oldest first
    const order = (await reopen(truth, 412n, { tail: true })).net.urls.filter((u) => !u.endsWith('?last=1')).map((u) => u.split('?')[1]);
    expect(order.slice(-2)).toEqual(['range=0-255', 'range=256-511']);
    expect(new Set(order.slice(0, 29))).toEqual(new Set(tail));
  }, 120_000);

  it('a device away longer walks the ranges of 256 as a new device does: in order, at most 4 ahead of the one read', async () => {
    const big = createMirror(source(2_600n));
    const walk = async (from: bigint) => {
      const net = wire(big);
      // each answer after 5 ms; at each ask of a range of 256, how many of them had come back
      let answered = 0;
      const lead: number[] = [];
      const slow: FetchLike = async (url) => {
        const x = /range=(\d+)-(\d+)$/.exec(url);
        const isBig = !!x && BigInt(x[2]) - BigInt(x[1]) === 255n;
        if (isBig) lead.push(Number(BigInt(x![1]) / 256n) - answered);
        const r = await net.fetchFn(url);
        await new Promise((ok) => setTimeout(ok, 5));
        if (isBig) answered++;
        return r;
      };
      const m = httpMirror('https://m.test', slow, { retryMs: 1, tail: true });
      const r = new PoolReplica(h);
      r.nextEpoch = from;
      const bigRanges = () => net.urls.filter((u) => { const x = /range=(\d+)-(\d+)$/.exec(u); return !!x && BigInt(x[2]) - BigInt(x[1]) === 255n; }).map((u) => u.split('range=')[1]);
      // the ranges of 256 asked by the time the core reads the first window of each of them
      const ahead: number[] = [];
      await r.pull({ lastCompletedEpoch: () => m.lastCompletedEpoch(), window: async (e) => { const w = await m.window(e); if (e % 256n === 0n && e < 2_048n) ahead.push(bigRanges().length); return w; } });
      return { asked: bigRanges(), ahead, lead };
    };
    const fresh = await walk(0n);
    const back = await walk(2_000n);
    expect(back.asked).toEqual(fresh.asked);
    // the device away longer reads each range before it asks one more, as the new device does: never more than 5 out
    expect(Math.max(...back.lead)).toBeLessThanOrEqual(5);
    expect(Math.max(...fresh.lead)).toBeLessThanOrEqual(5);
    // last 2,600: the tail starts at 2,336, so the ranges of 256 are 0 to 2,304
    expect(fresh.asked).toEqual(Array.from({ length: 10 }, (_, k) => `${256 * k}-${256 * k + 255}`));
    // a new device: range k is read with ranges up to k + 4 asked, never more
    expect(fresh.ahead).toEqual([5, 6, 7, 8, 9, 10, 10, 10]);
  }, 120_000);
});

describe('privacy-2026-11 fix 7: still correct when a read fails', () => {
  const L = 700n;
  it('a tail range that fails, or a window of the tail that fails: those windows come by the usual reads', async () => {
    const truth = createMirror(source(L));
    let drops = 4;
    const r1 = await reopen(truth, 440n, { tail: true, tamper: (u) => (u.searchParams.get('range') === '448-463' && drops-- > 0 ? 'throw' : null) });
    expect(r1.seen.size).toBe(261);
    let fails = 4;
    const r2 = await reopen(truth, 690n, { tail: true, tamper: (u) => (u.searchParams.get('epoch') === '695' && fails-- > 0 ? { status: 503, body: '{}' } : null) });
    expect(r2.net.urls.filter((u) => u.endsWith('epoch=695')).length).toBeGreaterThan(4);
  }, 120_000);

  it('a site without ranges (400): the earlier reads, single windows', async () => {
    const truth = createMirror(source(40n));
    const net = wire(truth, (u) => (u.searchParams.has('range') ? { status: 400, body: '{}' } : null));
    const m = httpMirror('https://m.test', net.fetchFn, { retryMs: 1, tail: true });
    const r = new PoolReplica(h);
    await r.pull(m);
    expect(r.nextEpoch).toBe(41n);
    expect(net.urls.filter((u) => u.includes('epoch=')).length).toBeGreaterThanOrEqual(41);
  });

  it('once a later window completed, what the first sync asked and nobody read is dropped (read again if ever needed)', async () => {
    let last = 700n;
    const truth = createMirror({ lastCompletedEpoch: async () => last, events: async (e) => eventsOf(e) });
    const net = wire(truth);
    const m = httpMirror('https://m.test', net.fetchFn, { retryMs: 1, tail: true });
    await m.lastCompletedEpoch();
    await m.window(500n);
    const n0 = net.urls.length;
    await m.window(501n);
    expect(net.urls.length).toBe(n0);
    last = 701n;
    await m.lastCompletedEpoch();
    const n1 = net.urls.length;
    expect(same(await m.window(502n), await truth.window(502n))).toBe(true);
    expect(net.urls.length).toBeGreaterThan(n1);
    // and the tail is sent once per page, not at every later ?last
    expect(net.urls.filter((u) => u.endsWith('range=432-447')).length).toBe(1);
  });
});

/** a light mirror of the empty epochs whose compact windows are `compact`, each answer after `ms` */
function lightWire(compact: Uint8Array[], ms: number) {
  const last = compact.length - 1;
  const urls: string[] = [];
  const fetchFn: FetchLike = async (url) => {
    urls.push(url);
    await new Promise((r) => setTimeout(r, ms));
    const q = new URL(url).searchParams;
    let body: Uint8Array | string;
    if (q.has('last')) body = JSON.stringify({ epoch: String(last) });
    else if (q.has('range')) { const r = parseRange(q.get('range')!)!; body = encodeRange(r.from, compact.slice(Number(r.from), Number(r.from + r.count))); }
    else body = compact[Number(q.get('epoch'))];
    const b = typeof body === 'string' ? new TextEncoder().encode(body) : body;
    return reply({ status: 200, body: q.has('epoch') ? expandWindow(b) : b });
  };
  return { fetchFn, urls };
}

describe('privacy-2026-11 fix 7: what it costs (measurement)', () => {
  it('requests and time of the first sync, before and after, at 8,071 epochs (28 days at 300 s), 20 ms a request', async () => {
    const LAST = 8_070;
    const compact = Array.from({ length: LAST + 1 }, (_, e) => compactWindow(encodeWindow(BigInt(e), [])));
    const rows: Record<string, unknown>[] = [];
    for (const [name, gap] of [['up to date', 0], ['10 min', 2], ['3 h', 36], ['20 h', 240], ['1 day', 288], ['3 days', 864], ['new device', LAST + 1]] as const) {
      for (const tail of [false, true]) {
        // the median of 3 runs (the first runs warm the code up)
        const runs: { requests: number; ranges: number; singles: number; ms: number }[] = [];
        for (let k = 0; k < 3; k++) {
          const net = lightWire(compact, 20);
          const m = httpMirror('https://m.test', net.fetchFn, { retryMs: 1, tail });
          const from = BigInt(LAST + 1 - gap);
          const t0 = performance.now();
          // what the core does at a pull: ?last, then each window it lacks, in order (here without applying them)
          let last = await m.lastCompletedEpoch();
          for (let e = from; e <= last; e++) await m.window(e);
          if (from <= last) last = await m.lastCompletedEpoch();
          runs.push({ requests: net.urls.length, ranges: net.urls.filter((u) => u.includes('range=')).length, singles: net.urls.filter((u) => u.includes('epoch=')).length, ms: Math.round(performance.now() - t0) });
        }
        runs.sort((a, b) => a.ms - b.ms);
        rows.push({ name, tail, ...runs[1] });
      }
    }
    console.log('FIX7-CATCHUP', JSON.stringify(rows));
    const at = (name: string, tail: boolean) => rows.find((r) => r.name === name && r.tail === tail)! as { requests: number; ms: number };
    // a device seen within the tail now asks the tail: 16 ranges and the 7 windows after them, plus its ?last reads
    expect(at('10 min', true).requests).toBe(2 + 16 + 7);
    expect(at('up to date', true).requests).toBe(1 + 16 + 7);
    expect(at('1 day', true).requests).toBe(at('new device', true).requests);
  }, 300_000);
});
