/**
 * rangeblocks-2026-10-17 (syncstudy option A, founder picks of 2026-10-14): aligned immutable ranges of completed
 * windows (256 epochs, then 16, then single windows), built by the worker from the windows it keeps, no padding inside
 * a range, the same requests for every wallet, nothing new trusted. Each question of the brief has its tests here:
 * integrity (a forged, truncated, reordered or partial range is refused and those epochs come as single windows; an
 * incomplete range is never served; a range never changes), privacy (the same requests for every wallet), limits (a
 * range over the size cap is refused and asked smaller) and compatibility (an older worker, kept device windows, the
 * restore from the 24 words).
 */
import { describe, expect, it, vi } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import {
  compactWindow, createMirror, decodeRange, decodeWindow, encodeRange, encodeWindow, expandWindow, mirrorRange, parseRange, RANGE_MAX_BYTES,
  rangeQuery, WINDOW_BYTES, type EpochSource, type Mirror,
} from '../src/mirror/index.js';
import { handleMirror, handleRelay, handleStatus } from '../src/server/handlers.js';
import { httpMirror, httpRelayer, type FetchLike } from '../src/transport/http.js';
import { PoolReplica } from '../src/sync.js';
import { MemoryStore } from '../src/vault.js';
import { createProverClient, inlineBackend } from '../src/prover/client.js';
import { createRelayer } from '../src/relayer/index.js';
import { claimSigOk } from '../src/relayer/claimSig.js';
import { DEFAULT_POOL_PARAMS, PROFILE_V61 } from '../src/constants.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { parsePoolLog } from '../src/chain/logs.js';
import { localKeyFromSignature, openPrivateBalance } from '../src/easy.js';
import { u32le } from '../src/felt.js';
import { h, w } from './fixture.js';
import { SimPool } from './simpool.js';

/** synthetic events (never a pool log, so a replica applies them as nothing): sizes vary, a third of epochs empty */
function eventsOf(e: bigint): Uint8Array[] {
  const n = Number(e % 3n);
  return Array.from({ length: n }, (_, i) => new Uint8Array(1 + Number((e * 7n + BigInt(i) * 13n) % 500n)).fill(Number(e & 0x7fn) | 0x80));
}
function source(last: bigint, events = eventsOf): EpochSource & { built: bigint[] } {
  const built: bigint[] = [];
  return { built, lastCompletedEpoch: async () => last, events: async (e) => { built.push(e); return events(e); } };
}
function countingStore() {
  const s = new MemoryStore();
  const gets: string[] = [];
  return { gets, m: s.m, get: async (k: string) => { gets.push(k); return s.get(k); }, put: (k: string, v: Uint8Array) => s.put(k, v) };
}
const reply = (r: { status: number; body: Uint8Array | string }) => {
  const b = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body;
  return { ok: r.status === 200, status: r.status, arrayBuffer: async () => b.slice().buffer, json: async () => JSON.parse(new TextDecoder().decode(b)) };
};
/** a fetch to `mirror` through handleMirror, every URL logged; `tamper` may change or replace an answer */
function wire(mirror: Mirror, tamper?: (u: URL, r: { status: number; body: Uint8Array | string }) => { status: number; body: Uint8Array | string } | 'throw') {
  const urls: string[] = [];
  const fetchFn: FetchLike = async (url) => {
    urls.push(url);
    const u = new URL(url);
    const r = await handleMirror(mirror, u.searchParams);
    const t = tamper ? tamper(u, r) : r;
    if (t === 'throw') throw new Error('connection reset');
    return reply(t);
  };
  return { urls, fetchFn, ranges: () => urls.filter((x) => x.includes('range=')).map((x) => x.split('range=')[1]), singles: () => urls.filter((x) => x.includes('epoch=')).map((x) => Number(x.split('epoch=')[1])) };
}
/** a replica's pull through `m`; every window it applied is the mirror's own, byte for byte */
async function pullAll(m: ReturnType<typeof httpMirror>, truth: Mirror, r = new PoolReplica(h)) {
  const seen = new Map<bigint, Uint8Array>();
  await r.pull({ lastCompletedEpoch: () => m.lastCompletedEpoch(), window: async (e) => { const b = await m.window(e); seen.set(e, b); return b; } });
  const last = await truth.lastCompletedEpoch();
  expect(r.nextEpoch).toBe(last + 1n);
  for (const [e, b] of seen) expect(same(b, await truth.window(e)), `window ${e}`).toBe(true);
  return r;
}
/** bytes equal (vitest's toEqual walks a typed array element by element: minutes for a few hundred windows) */
const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a.buffer, a.byteOffset, a.length).equals(Buffer.from(b.buffer, b.byteOffset, b.length));
const seq = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
/** the ranges a wallet missing first..last asks, by the rule written out again: the 256 that holds the epoch once it is
 * completed, else the 16, else the window alone */
function rangesFor(first: number, last: number): string[] {
  const out = new Set<string>();
  for (let e = first; e <= last; e++) {
    const a = e - (e % 256);
    const b = e - (e % 16);
    if (a + 255 <= last) out.add(`${a}-${a + 255}`);
    else if (b + 15 <= last) out.add(`${b}-${b + 15}`);
  }
  return [...out].sort();
}

describe('the range bytes (mirror/index.ts encodeRange, decodeRange)', () => {
  const ws = (from: bigint, n: number) => Array.from({ length: n }, (_, i) => encodeWindow(from + BigInt(i), eventsOf(from + BigInt(i))));
  const range = (from: bigint, n: number) => encodeRange(from, ws(from, n).map(compactWindow));

  it('each window comes back byte for byte (an empty epoch 0, events, a window of two pages); no padding inside', () => {
    const plain = ws(0n, 16);
    plain[5] = encodeWindow(5n, [new Uint8Array(200_000).fill(7), new Uint8Array(200_000).fill(9)]);
    expect(plain[5].length).toBe(2 * WINDOW_BYTES);
    const b = encodeRange(0n, plain.map(compactWindow));
    const back = decodeRange(b, 0n, 16n).map(expandWindow);
    expect(back.length).toBe(16);
    back.forEach((x, i) => expect(same(x, plain[i]), `window ${i}`).toBe(true));
    expect(b.length).toBeLessThan(410_000);
    expect(b.length).toBeLessThan(plain.reduce((s, x) => s + x.length, 0) / 10);
  });

  it('a range of another place or size, truncated, longer, partial or reordered is refused', () => {
    const b = range(16n, 16);
    expect(() => decodeRange(b, 32n, 16n)).toThrow(/another range/);
    expect(() => decodeRange(b, 16n, 256n)).toThrow(/another range/);
    const magic = b.slice(); magic[0] ^= 1;
    expect(() => decodeRange(magic, 16n, 16n)).toThrow(/not a range/);
    for (const cut of [0, 19, 20, 23, 24, b.length >> 1, b.length - 1]) expect(() => decodeRange(b.slice(0, cut), 16n, 16n)).toThrow();
    expect(() => decodeRange(new Uint8Array([...b, 0]), 16n, 16n)).toThrow(/too long/);
    // partial: 15 windows said as 15 (another range) or as 16 (truncated)
    const fifteen = encodeRange(16n, ws(16n, 15).map(compactWindow));
    expect(() => decodeRange(fifteen, 16n, 16n)).toThrow(/another range/);
    const said16 = fifteen.slice(); new DataView(said16.buffer).setUint32(16, 16, true);
    expect(() => decodeRange(said16, 16n, 16n)).toThrow(/truncated/);
    // reordered: windows 3 and 4 exchanged
    const c = ws(16n, 16).map(compactWindow);
    [c[3], c[4]] = [c[4], c[3]];
    expect(() => decodeRange(encodeRange(16n, c), 16n, 16n)).toThrow(/another epoch/);
    // a window of the right size but another epoch
    const other = ws(16n, 16).map(compactWindow);
    other[7] = compactWindow(encodeWindow(7n, eventsOf(23n)));
    expect(() => decodeRange(encodeRange(16n, other), 16n, 16n)).toThrow(/another epoch/);
  });

  it('a window inside a range that the core would refuse is refused first (its size, its pages, an event past its page)', () => {
    const good = ws(0n, 16).map(compactWindow);
    const bad = (i: number, c: Uint8Array) => { const x = good.slice(); x[i] = c; return encodeRange(0n, x); };
    // a size that is not whole pages, and a size of 65 pages (a forged length must not allocate gigabytes)
    const odd = good[2].slice(); new DataView(odd.buffer).setUint32(0, WINDOW_BYTES + 1, true);
    expect(() => decodeRange(bad(2, odd), 0n, 16n)).toThrow(/window size/);
    const huge = new Uint8Array(4 + 65 * 4); new DataView(huge.buffer).setUint32(0, 65 * WINDOW_BYTES, true);
    expect(() => decodeRange(bad(2, huge), 0n, 16n)).toThrow(/window size/);
    // an event whose length runs past its page: the same refusal as decodeWindow's
    const page = new Uint8Array(20); const dv = new DataView(page.buffer);
    dv.setBigUint64(0, 3n, true); dv.setUint32(8, 1, true); dv.setUint32(12, WINDOW_BYTES, true);
    const past = new Uint8Array([...u32le(WINDOW_BYTES), ...u32le(page.length), ...page]);
    expect(() => decodeWindow(expandWindow(past))).toThrow();
    expect(() => decodeRange(bad(3, past), 0n, 16n)).toThrow(/page truncated/);
    // verify7 V06: one byte after the last page of a window (the range's own length covers it)
    expect(() => decodeRange(bad(5, new Uint8Array([...good[5], 0])), 0n, 16n)).toThrow(/window too long/);
    // a page said longer than the window keeps
    const long = good[4].slice(); new DataView(long.buffer).setUint32(4, long.length, true);
    expect(() => decodeRange(bad(4, long), 0n, 16n)).toThrow(/truncated/);
  });

  it('the query: aligned 256 or 16 only, decimal without leading zeros, inside u64', () => {
    for (const [q, from, count] of [['0-255', 0n, 256n], ['256-511', 256n, 256n], ['16-31', 16n, 16n], ['4608-4863', 4608n, 256n], ['18446744073709551600-18446744073709551615', 18446744073709551600n, 16n]] as const) {
      expect(parseRange(q)).toEqual({ from, count });
      expect(rangeQuery(from, count)).toBe(q);
    }
    for (const q of ['', '0', '0-0', '1-256', '0-254', '0-31', '0-511', '8-23', '00-255', '0-0255', '-1-254', '0-255 ', ' 0-255', '0_255', 'a-b', '0-255-0', '18446744073709551616-18446744073709551631']) expect(parseRange(q)).toBeNull();
  });
});

describe('the worker builds a range from the windows it keeps (createMirror.range, handleMirror ?range=)', () => {
  it('a completed range: the windows of the volume, packed; the same bytes again, and from another worker on the same volume', async () => {
    const store = countingStore();
    const src = source(600n);
    const a = createMirror(src, store);
    const r = await a.range!(256n, 256n);
    const want = encodeRange(256n, await Promise.all(seq(256, 511).map(async (e) => compactWindow(await a.window(BigInt(e))))));
    expect(same(r, want)).toBe(true);
    expect(same(await a.range!(256n, 256n), want)).toBe(true);
    // every window it read is on the volume, and so is the range
    expect(store.m.has('cwin:300')).toBe(true); // D74: kept compact
    expect(store.m.has('rng:256:256')).toBe(true);
    const b = createMirror(source(600n), store);
    const again = await b.range!(256n, 256n);
    expect(same(again, want)).toBe(true);
    // a range kept on the volume is not rebuilt (no window read for it)
    expect(store.gets.filter((k) => /^c?win:/.test(k)).length).toBeGreaterThan(0);
    store.gets.length = 0;
    await createMirror(source(600n), store).range!(256n, 256n);
    expect(store.gets).toEqual(['rng:256:256']);
  });

  it('a range not yet completed is never built, stored nor served (404); an unaligned or other size is 400', async () => {
    const store = countingStore();
    const m = createMirror(source(271n), store);
    expect((await handleMirror(m, new URLSearchParams('range=256-271'))).status).toBe(200);
    await expect(m.range!(272n, 16n)).rejects.toThrow(/not completed/);
    store.gets.length = 0;
    const r = await handleMirror(m, new URLSearchParams('range=272-287'));
    expect(r.status).toBe(404);
    // refused before any window is read
    expect(store.gets.filter((k) => /^c?win:/.test(k))).toEqual([]);
    expect((await handleMirror(m, new URLSearchParams('range=256-511'))).status).toBe(404);
    expect([...store.m.keys()].filter((k) => k.startsWith('rng:'))).toEqual(['rng:16:256']);
    expect(store.m.has('win:272') || store.m.has('cwin:272')).toBe(false);
    for (const q of ['range=1-16', 'range=0-31', 'range=016-31', 'range=', 'range=16']) expect((await handleMirror(m, new URLSearchParams(q))).status).toBe(400);
    await expect(m.range!(8n, 16n)).rejects.toThrow(/not aligned/);
    await expect(m.range!(0n, 32n)).rejects.toThrow(/not aligned/);
  });

  it('a range over the size cap is refused (413) and its windows are still served one by one', async () => {
    const big = (e: bigint) => [new Uint8Array(WINDOW_BYTES - 16).fill(Number(e & 0x7fn) | 1)];
    const store = countingStore();
    const m = createMirror(source(40n, big), store);
    const r = await handleMirror(m, new URLSearchParams('range=16-31'));
    expect(r.status).toBe(413);
    // verify7 V15: never kept on the volume, so neither this worker nor the next one on the same volume serves it
    expect(store.m.has('rng:16:16')).toBe(false);
    expect((await handleMirror(m, new URLSearchParams('range=16-31'))).status).toBe(413);
    expect((await handleMirror(createMirror(source(40n, big), store), new URLSearchParams('range=16-31'))).status).toBe(413);
    expect(16 * (WINDOW_BYTES - 8)).toBeGreaterThan(RANGE_MAX_BYTES);
    const one = await handleMirror(m, new URLSearchParams('epoch=17'));
    expect(one.status).toBe(200);
  });

  it('a range kept on the volume that does not read as that range is built again', async () => {
    const store = countingStore();
    const good = await createMirror(source(40n)).range!(16n, 16n);
    store.m.set('rng:16:16', good.slice(0, good.length - 3));
    expect(same(await createMirror(source(40n), store).range!(16n, 16n), good)).toBe(true);
    store.m.set('rng:16:0', good);
    expect(same(await createMirror(source(40n), store).range!(0n, 16n), await createMirror(source(40n)).range!(0n, 16n))).toBe(true);
  });

  it('the worker keeps the newest 8 ranges in memory, no more (verify7 V12)', async () => {
    const store = countingStore();
    const m = createMirror(source(400n), store);
    for (let k = 0n; k < 10n; k++) await m.range!(16n * k, 16n);
    store.gets.length = 0;
    await m.range!(144n, 16n);
    await m.range!(32n, 16n);
    expect(store.gets).toEqual([]);
    // the oldest two left memory: read again from the volume
    await m.range!(0n, 16n);
    expect(store.gets).toEqual(['rng:16:0']);
  });

  it('building a range keeps the newest windows in memory (the ones live wallets ask)', async () => {
    const store = countingStore();
    const m = createMirror(source(600n), store);
    await m.window(600n);
    await m.range!(0n, 256n);
    store.gets.length = 0;
    await m.window(600n);
    expect(store.gets).toEqual([]);
  });

  it('a mirror without its own range builder: the same bytes from its windows', async () => {
    const full = createMirror(source(300n));
    const read: bigint[] = [];
    const bare: Mirror = { window: (e) => { read.push(e); return full.window(e); }, lastCompletedEpoch: () => full.lastCompletedEpoch() };
    expect(same(await mirrorRange(bare, 0n, 256n), await full.range!(0n, 256n))).toBe(true);
    expect((await handleMirror(bare, new URLSearchParams('range=256-271'))).status).toBe(200);
    read.length = 0;
    expect((await handleMirror(bare, new URLSearchParams('range=288-303'))).status).toBe(404);
    expect(read).toEqual([]);
  });
});

describe('the wallet reads ranges (transport/http.ts httpMirror)', () => {
  it('a cold pull: the ranges of 256, then 16, then single windows; every window as the mirror has it', async () => {
    const truth = createMirror(source(300n));
    const net = wire(truth);
    await pullAll(httpMirror('https://m.test', net.fetchFn, { retryMs: 1 }), truth);
    expect(net.ranges().sort()).toEqual(['0-255', '256-271', '272-287']);
    expect([...new Set(net.singles())].sort((a, b) => a - b)).toEqual(seq(288, 300));
    // only the three public queries, nothing else
    for (const u of net.urls) expect(u).toMatch(/^https:\/\/m\.test\/api\/v2\/mirror\?(last=1|epoch=\d+|range=\d+-\d+)$/);
  });

  it('the same requests for every wallet: two wallets, the same history, the same URLs', async () => {
    const truth = createMirror(source(700n));
    const a = wire(truth);
    const b = wire(truth);
    await pullAll(httpMirror('https://m.test', a.fetchFn), truth);
    await pullAll(httpMirror('https://m.test', b.fetchFn), truth);
    expect([...a.urls].sort()).toEqual([...b.urls].sort());
    expect(a.ranges().sort()).toEqual(['0-255', '256-511', '512-527', '528-543', '544-559', '560-575', '576-591', '592-607', '608-623', '624-639', '640-655', '656-671', '672-687']);
    expect(a.ranges().sort()).toEqual(rangesFor(0, 700));
  });

  it('a range not completed is never asked: the epochs after the last completed range come alone', async () => {
    const truth = createMirror(source(270n));
    const net = wire(truth);
    await pullAll(httpMirror('https://m.test', net.fetchFn), truth);
    expect(net.ranges()).toEqual(['0-255']);
    expect([...new Set(net.singles())].sort((a, b) => a - b)).toEqual(seq(256, 270));
  });

  it('an older worker or site (400 for a range): one range asked, then single windows only', async () => {
    const truth = createMirror(source(300n));
    const net = wire(truth, (u, r) => (u.searchParams.has('range') ? { status: 400, body: JSON.stringify({ error: 'epoch' }) } : r));
    await pullAll(httpMirror('https://m.test', net.fetchFn, { retryMs: 1 }), truth);
    expect(net.ranges().length).toBeLessThanOrEqual(3);
    expect(new Set(net.singles()).size).toBe(301);
    const before = net.ranges().length;
    await pullAll(httpMirror('https://m.test', net.fetchFn, { retryMs: 1 }), truth);
    expect(net.ranges().length - before).toBeLessThanOrEqual(3);
  });

  it.each([
    ['truncated', (b: Uint8Array) => b.slice(0, b.length - 5)],
    ['partial (one window less)', (b: Uint8Array) => { const ws = decodeRange(b, 0n, 256n); return encodeRange(0n, ws.slice(0, 255)); }],
    ['reordered', (b: Uint8Array) => { const ws = decodeRange(b, 0n, 256n); [ws[10], ws[11]] = [ws[11], ws[10]]; return encodeRange(0n, ws); }],
    ['another range', (b: Uint8Array) => { const x = b.slice(); new DataView(x.buffer).setBigUint64(8, 256n, true); return x; }],
  ])('a %s range is refused: its epochs come as single windows, the other ranges as ranges', async (_n, forge) => {
    const truth = createMirror(source(300n));
    const net = wire(truth, (u, r) => (u.searchParams.get('range') === '0-255' && r.status === 200 ? { ...r, body: forge(r.body as Uint8Array) } : r));
    await pullAll(httpMirror('https://m.test', net.fetchFn, { retryMs: 1 }), truth);
    expect(net.ranges().sort()).toEqual(['0-255', '256-271', '272-287']);
    expect([...new Set(net.singles())].sort((a, b) => a - b)).toEqual([...seq(0, 255), ...seq(288, 300)]);
  });

  it.each([
    ['too large (413)', 413],
    ['busy (503, after its retries)', 503],
    ['not completed here (404)', 404],
    ['refused by the site (422)', 422],
  ])('a range %s: the 16s inside it are asked instead', async (_n, status) => {
    const truth = createMirror(source(300n));
    const net = wire(truth, (u, r) => (u.searchParams.get('range') === '0-255' ? { status, body: '{}' } : r));
    await pullAll(httpMirror('https://m.test', net.fetchFn, { retryMs: 1 }), truth);
    const sixteens = seq(0, 15).map((k) => `${k * 16}-${k * 16 + 15}`);
    expect(net.ranges().filter((q) => q !== '0-255').sort()).toEqual([...sixteens, '256-271', '272-287'].sort());
    expect(net.singles().filter((e) => e < 256)).toEqual([]);
  });

  it('a dropped connection on a range: the next size down now, the range again at the next pull', async () => {
    const truth = createMirror(source(300n));
    let drops = 4;
    const net = wire(truth, (u, r) => (u.searchParams.get('range') === '0-255' && drops-- > 0 ? 'throw' : r));
    const m = httpMirror('https://m.test', net.fetchFn, { retryMs: 1 });
    await pullAll(m, truth);
    expect(net.ranges().filter((q) => q === '0-255').length).toBe(4);
    expect(net.ranges()).toContain('0-15');
    // a later pull from scratch (a replica reset): 0-255 is asked again, and answers
    net.urls.length = 0;
    await pullAll(m, truth);
    expect(net.ranges()).toContain('0-255');
    expect(net.ranges()).not.toContain('0-15');
  });

  it('dropRanges: single windows only from then on', async () => {
    const truth = createMirror(source(300n));
    const net = wire(truth);
    const m = httpMirror('https://m.test', net.fetchFn);
    m.dropRanges!();
    await pullAll(m, truth);
    expect(net.ranges()).toEqual([]);
    expect(new Set(net.singles()).size).toBe(301);
  });

  it('ranges off by option: the requests of the earlier client exactly', async () => {
    const truth = createMirror(source(40n));
    const net = wire(truth);
    await pullAll(httpMirror('https://m.test', net.fetchFn, { ranges: false }), truth);
    expect(net.ranges()).toEqual([]);
  });
});

// ---- the private balance end to end over a pool of more than 256 epochs ----

const SUBMITTER = new PublicKey(new Uint8Array(32).fill(21)).toBytes();
const SOL = 1_000_000_000n;
const KEY_A = localKeyFromSignature(new Uint8Array(64).fill(1), 'WalletA');
const KEY_C = localKeyFromSignature(new Uint8Array(64).fill(3), 'WalletC');

function setting(tamper?: (u: URL, b: Uint8Array) => Uint8Array) {
  const sim = new SimPool(w, h);
  const relayer = createRelayer({
    endpoints: ['https://rpc-a.example'], transport: sim.transport(SUBMITTER), view: async () => sim.view(),
    verifyProof: (s) => w.vjs_verify(s.proof, s.statement, sim.deployment, SUBMITTER, PROFILE_V61),
    rng: platformCsprng, epochSlots: 750n, store: new MemoryStore(), sleep: async () => {}, relayerKey: new PublicKey(SUBMITTER), log: () => {},
    claimOk: (s) => claimSigOk(s, (x) => w.vjs_digest(x.proof, x.statement, sim.deployment, SUBMITTER, PROFILE_V61)),
  });
  const mirror = sim.mirror();
  const urls: string[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === '/api/v2/mirror') urls.push(u.search);
    const r = u.pathname === '/api/v2/relay'
      ? await handleRelay(relayer, SUBMITTER, { method: init?.method ?? 'GET', ip: '203.0.113.9', body: init?.body })
      : u.pathname === '/api/v2/status'
        ? handleStatus(relayer, u.searchParams)
        : await handleMirror(mirror, u.searchParams);
    let b = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body;
    if (tamper && r.status === 200 && u.searchParams.has('range')) b = tamper(u, b);
    return { ok: r.status === 200, status: r.status, arrayBuffer: async () => b.slice().buffer, json: async () => JSON.parse(new TextDecoder().decode(b)) };
  };
  const clock = { t: sim.unixTs };
  const deps = () => ({
    w, mirror: httpMirror('https://styx.test', fetchFn, { retryMs: 1 }), relayer: httpRelayer('https://styx.test', fetchFn),
    prover: createProverClient(inlineBackend(w)), chain: { ...sim.chain(), params: async () => DEFAULT_POOL_PARAMS },
    pool: { config: sim.config, deployment: sim.deployment }, now: () => clock.t,
  });
  const depositor = () => {
    const a = new PublicKey(randomBytes(platformCsprng, 32));
    return { address: a.toBase58(), sendDeposit: async (door: bigint, x: Uint8Array) => sim.deposit(a.toBytes(), door, x) };
  };
  return { sim, deps, urls, depositor };
}

/** a balance with two deposits in the first epochs, then `epochs` more epochs; its 24 words */
async function history(S: ReturnType<typeof setting>, epochs: number) {
  const first = await openPrivateBalance({ deps: S.deps(), storage: new MemoryStore(), localKey: KEY_A });
  await first.sync();
  await first.wallet.deposit(SOL, S.depositor());
  S.sim.endEpoch();
  await first.wallet.deposit(200_000_000n, S.depositor());
  for (let i = 0; i < epochs; i++) S.sim.endEpoch();
  const words = await first.words();
  first.close();
  return words;
}

describe('the private balance over ranges (easy.ts openPrivateBalance)', () => {
  it('a fresh device: a cold sync in a few dozen GETs, checked against the chain; the 24 words bring the balance back', async () => {
    const S = setting();
    const words = await history(S, 300);
    S.urls.length = 0;
    const fresh = await openPrivateBalance({ deps: S.deps(), storage: new MemoryStore(), windows: new MemoryStore(), localKey: KEY_A });
    await fresh.sync();
    expect(fresh.syncState()).toMatchObject({ phase: 'synced', everSynced: true, error: null });
    const last = Number(S.sim.epoch) - 1;
    expect(last).toBe(300);
    expect(S.urls.length).toBeLessThan(25);
    expect(S.urls.filter((q) => q.startsWith('?range=')).map((q) => q.slice(7)).sort()).toEqual(rangesFor(0, last));
    await fresh.restore(words);
    await fresh.sync();
    expect(fresh.wallet.balance().totalLamports).toBe(1_200_000_000n);
    expect(fresh.wallet.replica.latestCheckpoint()!.count).toBe(S.sim.tree.size);
    fresh.close();
  }, 180_000);

  it('the same requests for every wallet: two balances of two wallets on two devices ask the same URLs', async () => {
    const S = setting();
    await history(S, 280);
    S.urls.length = 0;
    const a = await openPrivateBalance({ deps: S.deps(), storage: new MemoryStore(), windows: new MemoryStore(), localKey: KEY_A });
    await a.sync();
    a.close();
    const first = [...S.urls].sort();
    S.urls.length = 0;
    const c = await openPrivateBalance({ deps: S.deps(), storage: new MemoryStore(), windows: new MemoryStore(), localKey: KEY_C });
    await c.sync();
    c.close();
    expect([...S.urls].sort()).toEqual(first);
  }, 180_000);

  it('a reopen reads its kept windows and asks only the ranges after them', async () => {
    const S = setting();
    await history(S, 20);
    const windows = new MemoryStore();
    const storage = new MemoryStore();
    const pb = await openPrivateBalance({ deps: S.deps(), storage, windows, localKey: KEY_A });
    await pb.sync();
    pb.close();
    for (let i = 0; i < 300; i++) S.sim.endEpoch();
    S.urls.length = 0;
    const again = await openPrivateBalance({ deps: S.deps(), storage, windows, localKey: KEY_A });
    await again.sync();
    expect(again.syncState()).toMatchObject({ phase: 'synced', error: null });
    // the kept epochs are not asked again one by one; 0-255 holds the first new epoch, so it is asked whole
    const last = Number(S.sim.epoch) - 1;
    expect(S.urls.filter((q) => q.startsWith('?epoch=')).map((q) => Number(q.slice(7))).filter((e) => e < 320)).toEqual([]);
    expect(S.urls.filter((q) => q.startsWith('?range=')).map((q) => q.slice(7)).sort()).toEqual(rangesFor(21, last));
    again.close();
  }, 180_000);

  it('close() during a sync over ranges: no new range after the ones in flight, no check against the chain', async () => {
    const S = setting();
    for (let i = 0; i < 700; i++) S.sim.endEpoch();
    const d = S.deps();
    let chainReads = 0;
    const slow = {
      ...d,
      mirror: { lastCompletedEpoch: () => d.mirror.lastCompletedEpoch(), window: async (e: bigint) => { await new Promise((r) => setTimeout(r, 10)); return d.mirror.window(e); } },
      chain: {
        ...d.chain,
        accumulator: async () => { chainReads++; return d.chain.accumulator(); },
        checkpointRow: async (n: bigint) => { chainReads++; return d.chain.checkpointRow!(n); },
      },
    };
    const ranges = () => S.urls.filter((q) => q.startsWith('?range=')).length;
    const pb = await openPrivateBalance({ deps: slow, storage: new MemoryStore(), windows: new MemoryStore(), localKey: KEY_A });
    await vi.waitFor(() => expect(ranges()).toBeGreaterThanOrEqual(1), { timeout: 30_000, interval: 5 });
    pb.close();
    const asked = ranges();
    await new Promise((r) => setTimeout(r, 1_000));
    // the prefetches already started may open one more range, with the 4 ahead of it (RANGES_AHEAD)
    expect(ranges()).toBeLessThanOrEqual(asked + 1 + 4);
    expect(chainReads).toBe(0);
    await pb.sync();
    expect(ranges()).toBeLessThanOrEqual(asked + 1 + 4);
  }, 120_000);

  it('a range whose window the core refuses (a deposit without its transaction meta): read again as single windows, and lands (verify7 V14)', async () => {
    const forge = (u: URL, b: Uint8Array) => {
      if (u.searchParams.get('range') !== '0-255') return b;
      const ws = decodeRange(b, 0n, 256n);
      for (let i = 0; i < ws.length; i++) {
        const { epoch, events } = decodeWindow(expandWindow(ws[i]));
        const d = events.findIndex((ev) => parsePoolLog(ev)?.kind === 'deposit');
        if (d !== 1) continue;
        // the window's first transaction loses its meta: apply refuses the deposit (sync.ts apply)
        ws[i] = compactWindow(encodeWindow(epoch, events.filter((_, j) => j !== 0)));
        return encodeRange(0n, ws);
      }
      throw new Error('no deposit to strip');
    };
    const S = setting(forge);
    const words = await history(S, 280);
    S.urls.length = 0;
    const fresh = await openPrivateBalance({ deps: S.deps(), storage: new MemoryStore(), windows: new MemoryStore(), localKey: KEY_A });
    await fresh.sync();
    expect(fresh.syncState()).toMatchObject({ phase: 'synced', everSynced: true, error: null });
    const firstSingle = S.urls.findIndex((q) => q.startsWith('?epoch='));
    expect(firstSingle).toBeGreaterThan(0);
    expect(S.urls.slice(firstSingle).filter((q) => q.startsWith('?range='))).toEqual([]);
    await fresh.restore(words);
    await fresh.sync();
    expect(fresh.wallet.balance().totalLamports).toBe(1_200_000_000n);
    fresh.close();
  }, 180_000);

  it('a range that reads well but drops a deposit fails the check against the chain: the pool comes again as single windows, and lands', async () => {
    // the range of 0-255, its window holding the first deposit rewritten without it (its transaction meta and its log)
    const forge = (u: URL, b: Uint8Array) => {
      if (u.searchParams.get('range') !== '0-255') return b;
      const ws = decodeRange(b, 0n, 256n);
      for (let i = 0; i < ws.length; i++) {
        const { epoch, events } = decodeWindow(expandWindow(ws[i]));
        const d = events.findIndex((ev) => parsePoolLog(ev)?.kind === 'deposit');
        if (d < 1) continue;
        ws[i] = compactWindow(encodeWindow(epoch, events.filter((_, j) => j !== d && j !== d - 1)));
        return encodeRange(0n, ws);
      }
      throw new Error('no deposit to drop');
    };
    const S = setting(forge);
    const words = await history(S, 280);
    S.urls.length = 0;
    const fresh = await openPrivateBalance({ deps: S.deps(), storage: new MemoryStore(), windows: new MemoryStore(), localKey: KEY_A });
    await fresh.sync();
    expect(fresh.syncState()).toMatchObject({ phase: 'synced', everSynced: true, error: null });
    await fresh.restore(words);
    await fresh.sync();
    expect(fresh.wallet.balance().totalLamports).toBe(1_200_000_000n);
    // after the failed check, every epoch came alone (no range asked again)
    const firstSingle = S.urls.findIndex((q) => q === '?epoch=0');
    expect(firstSingle).toBeGreaterThan(0);
    expect(S.urls.slice(firstSingle).filter((q) => q.startsWith('?range='))).toEqual([]);
    fresh.close();
  }, 180_000);
});
