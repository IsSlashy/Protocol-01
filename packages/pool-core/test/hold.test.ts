/**
 * The hold on money just added (finding F12; founder D39, D40, D43, D44, D45 of 2026-11-10; src/hold.ts): the draws
 * (uniform, stable, domain-separated, bound to the deposit alone), the count at the proof's row, the two conditions
 * together, the request rule, the two scopes, and what a screen may see.
 */
import { describe, expect, it } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import { holdDetail, holdDraw, holdPool, holdStatus, noteOrigins, originsOf, othersAfter, type HoldInput, type OwnHoldDeposit } from '../src/hold.js';
import { depositKeySeed, deriveKeys, holdKey, wordsLocalKey } from '../src/keys.js';
import { DEFAULT_POOL_PARAMS, F, HOLD_AFTER_REQUEST, HOLD_COUNT_MAX, HOLD_COUNT_MIN, HOLD_COUNT_SPREAD, HOLD_SCOPE, HOLD_SPREAD_SECONDS, HOLD_UNLANDED_SECONDS } from '../src/constants.js';
import { REQUEST_LOOKBACK_SECONDS } from '../src/linkChecks.js';
import type { PoolDeposit } from '../src/guard.js';

const p = DEFAULT_POOL_PARAMS;
const SOL = 1_000_000_000n;
const DAY = 86_400;

/** deterministic PRNG for the property tests (not a wallet secret); the seed is in each test */
function prng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const bytes = (tag: string, i: number) => sha256(new TextEncoder().encode(`${tag}:${i}`));
const KEY = holdKey(bytes('ms', 1));
const hexOf = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** Pearson chi-square of counts against a flat expectation */
function chi2(counts: number[]): number {
  const n = counts.reduce((a, b) => a + b, 0);
  const e = n / counts.length;
  return counts.reduce((a, c) => a + ((c - e) * (c - e)) / e, 0);
}
// chi-square 99.9 % points: 19 degrees of freedom 43.82, 39 degrees of freedom 72.05, 799 degrees of freedom 928.2. The inputs are fixed (no
// random seed at run time), so these tests cannot flake: they pass or fail the same way every run.
const CHI_19 = 43.82;
const CHI_39 = 72.05;
const CHI_799 = 928.2;

describe('hold: the constants the founder decided', () => {
  it('k is 1 + U{0..39} (D39, D48: 1 to 40), the time range is 7 days (D44), the hold is on the whole balance (D46) and the request rule is "never ready" (D47)', () => {
    expect(HOLD_COUNT_MIN).toBe(1);
    expect(HOLD_COUNT_SPREAD).toBe(39);
    expect(HOLD_COUNT_MAX).toBe(40);
    expect(HOLD_SPREAD_SECONDS).toBe(7 * DAY);
    expect(HOLD_SCOPE).toBe('balance');
    expect(HOLD_AFTER_REQUEST).toBe('never-ready');
    expect(HOLD_UNLANDED_SECONDS).toBe(900);
  });
});

describe('hold: the secret draws', () => {
  it('the hold key comes from the master secret alone: the same words give the same key, other words another', () => {
    expect(hexOf(holdKey(bytes('ms', 1)))).toBe(hexOf(KEY));
    expect(hexOf(holdKey(bytes('ms', 2)))).not.toBe(hexOf(KEY));
    expect(KEY).toHaveLength(32);
    expect(() => holdKey(new Uint8Array(31))).toThrow();
  });

  it('it is none of the other keys of the wallet: not the spend, backup or self key, not a one-time deposit key, not the words-mode local key', () => {
    const ms = bytes('ms', 1);
    const k = deriveKeys(ms);
    const others = [k.sk, k.bk, k.self, depositKeySeed(ms, 0n), wordsLocalKey(ms), ms].map(hexOf);
    expect(others).not.toContain(hexOf(holdKey(ms)));
    expect(new Set(others).size).toBe(others.length);
  });

  it('stable: the same key and deposit always give the same hold; inputs of the wrong size are refused', () => {
    const x = bytes('x', 7);
    const a = holdDraw(KEY, x);
    for (let i = 0; i < 5; i++) expect(holdDraw(KEY.slice(), x.slice())).toEqual(a);
    expect(() => holdDraw(KEY.subarray(0, 31), x)).toThrow();
    expect(() => holdDraw(KEY, x.subarray(0, 31))).toThrow();
  });

  it('in range and uniform: 40,000 deposits, k covers 1..40 and the time covers [0, 7 d), both flat (chi-square, 99.9 % point)', () => {
    const N = 40_000;
    const ks = new Array(40).fill(0);
    const ts = new Array(20).fill(0);
    let minW = Infinity, maxW = -Infinity, bad = 0;
    for (let i = 0; i < N; i++) {
      const d = holdDraw(KEY, bytes('x', i));
      if (!(Number.isInteger(d.k) && d.k >= 1 && d.k <= 40)) bad++;
      if (!(Number.isInteger(d.waitSeconds) && d.waitSeconds >= 0 && d.waitSeconds < HOLD_SPREAD_SECONDS)) bad++;
      ks[d.k - 1]++;
      ts[Math.floor((d.waitSeconds * 20) / HOLD_SPREAD_SECONDS)]++;
      minW = Math.min(minW, d.waitSeconds); maxW = Math.max(maxW, d.waitSeconds);
    }
    expect(bad).toBe(0);
    expect(chi2(ks)).toBeLessThan(CHI_39);
    expect(chi2(ts)).toBeLessThan(CHI_19);
    // the time is drawn over the whole range, to the second: not a few values, not a part of the range
    expect(minW).toBeLessThan(120);
    expect(maxW).toBeGreaterThan(HOLD_SPREAD_SECONDS - 120);
    expect(ks.every((c) => c > 0)).toBe(true);
  });

  it('domain-separated: the count and the time of one deposit are independent draws (40 x 20 table flat)', () => {
    const N = 40_000;
    const cells = new Array(800).fill(0);
    for (let i = 0; i < N; i++) {
      const d = holdDraw(KEY, bytes('y', i));
      cells[(d.k - 1) * 20 + Math.floor((d.waitSeconds * 20) / HOLD_SPREAD_SECONDS)]++;
    }
    expect(chi2(cells)).toBeLessThan(CHI_799);
    // and not two readings of one number: the time modulo 40 says nothing of the count (equal about 1 time in 40)
    let tied = 0;
    for (let i = 0; i < N; i++) { const d = holdDraw(KEY, bytes('y', i)); if (d.waitSeconds % 40 === d.k - 1) tied++; }
    expect(tied).toBeGreaterThan(850);
    expect(tied).toBeLessThan(1_150);
  });

  it('no public quantity determines the draw: for one deposit, the wallets of 4,000 other secrets draw every k, flat, and a time unrelated to it', () => {
    const x = bytes('x', 99);
    const ks = new Array(40).fill(0);
    const ts = new Array(20).fill(0);
    for (let i = 0; i < 4_000; i++) {
      const d = holdDraw(holdKey(bytes('other-ms', i)), x);
      ks[d.k - 1]++;
      ts[Math.floor((d.waitSeconds * 20) / HOLD_SPREAD_SECONDS)]++;
    }
    expect(chi2(ks)).toBeLessThan(CHI_39);
    expect(chi2(ts)).toBeLessThan(CHI_19);
  });

  it('bound to the deposit alone: one flipped bit of X draws again; the draw takes no amount, payee, time or counter', () => {
    const x = bytes('x', 5);
    let same = 0;
    for (let bit = 0; bit < 256; bit++) {
      const y = x.slice(); y[bit >> 3] ^= 1 << (bit & 7);
      const a = holdDraw(KEY, x), b = holdDraw(KEY, y);
      if (a.k === b.k && a.waitSeconds === b.waitSeconds) same++;
    }
    expect(same).toBe(0);
    expect(holdDraw.length).toBe(2);
  });
});

/* ---------------- the count ---------------- */

const T0 = 1_800_000_000;
const dep = (address: string, idx: number, o: Partial<PoolDeposit> = {}): PoolDeposit => ({ address, door: SOL, time: T0 + idx * 10, g: 0, idx, ...o });
const ME: OwnHoldDeposit = { x: bytes('x', 1), leaf: 'leaf-me', g: 0, idx: 10, time: T0 + 100 };
const row = (count: number, unixTs = T0 + count * 10, tree = 0) => ({ tree, count, unixTs });
const NEED = 300_000_000n + F;
const count = (pool: PoolDeposit[], r = row(pool.length + 20), need = NEED, own: string[] = ['me'], links: { address: string; funder: string }[] = []) =>
  othersAfter(holdPool(pool, own, links, undefined), ME, r, need);

describe('hold: the count of other wallet groups after a deposit, at the proof\'s row', () => {
  const mine = dep('me', 10);
  it('counts distinct wallets that added money after the deposit and below the row', () => {
    expect(count([mine, dep('a', 11), dep('b', 12), dep('c', 13)])).toBe(3);
  });
  it('a deposit before the user\'s does not count, nor the user\'s own', () => {
    expect(count([dep('z', 3), dep('y', 9), mine, dep('a', 11)])).toBe(1);
    expect(count([mine, dep('me', 11), dep('me', 12)])).toBe(0);
  });
  it('the bound is exact: the leaf at the row\'s count is out, the one before it is in; the leaf right after the user\'s is in', () => {
    const pool = [mine, dep('a', 11), dep('b', 12), dep('c', 13)];
    expect(count(pool, row(13))).toBe(2);
    expect(count(pool, row(12))).toBe(1);
    expect(count(pool, row(11))).toBe(0);
    expect(count(pool, row(14))).toBe(3);
  });
  it('one wallet counts once, and wallets one first funder links count once', () => {
    expect(count([mine, dep('a', 11), dep('a', 12), dep('a', 13)])).toBe(1);
    expect(count([mine, dep('a', 11, { funder: 'f' }), dep('b', 12, { funder: 'f' }), dep('c', 13)])).toBe(2);
  });
  it('the user\'s group never counts: its other wallets, a wallet it funded, a wallet its funder funded', () => {
    expect(count([mine, dep('me2', 11), dep('ot', 12, { funder: 'me' })], undefined, NEED, ['me', 'me2'])).toBe(0);
    expect(count([dep('me', 10, { funder: 'w' }), dep('sib', 11, { funder: 'w' }), dep('a', 12)])).toBe(1);
    expect(count([mine, dep('ot', 11), dep('a', 12)], undefined, NEED, ['me'], [{ address: 'ot', funder: 'me' }])).toBe(1);
  });
  it('a wallet too small to pay the amount and the fee hides nothing; two deposits that pay it together count', () => {
    const small = 200_000_000n;
    expect(count([mine, dep('a', 11, { door: small }), dep('b', 12)])).toBe(1);
    expect(count([mine, dep('a', 11, { door: small }), dep('a', 12, { door: small })])).toBe(1);
    // the earlier deposits of a wallet count toward what it can pay (the receiver cannot tell what is spent)
    expect(count([dep('a', 2, { door: small }), mine, dep('a', 11, { door: small })])).toBe(1);
    // but only what lies below the row
    expect(count([mine, dep('a', 11, { door: small }), dep('a', 12, { door: small })], row(12))).toBe(0);
  });
  it('able to pay is exact, with the deposit fee: a 0.005 SOL door at 100 bps mints 4,950,000', () => {
    const pool = [mine, dep('a', 11, { door: 5_000_000n })];
    const at = (need: bigint) => othersAfter(holdPool(pool, ['me'], [], 100n), ME, row(20), need);
    expect(at(4_950_000n)).toBe(1);
    expect(at(4_950_001n)).toBe(0);
    expect(othersAfter(holdPool(pool, ['me'], [], undefined), ME, row(20), 5_000_000n)).toBe(1);
  });
  it('capped at 40, the most the hold can ask for', () => {
    const pool = [mine, ...Array.from({ length: 60 }, (_, i) => dep(`o${i}`, 11 + i))];
    expect(count(pool, row(100))).toBe(HOLD_COUNT_MAX);
    expect(count(pool, row(50))).toBe(39);
    expect(count(pool, row(51))).toBe(40);
    expect(count(pool, row(52))).toBe(40);
  });
  it('a deposit with no leaf index cannot be placed and counts for nothing; the order of the input does not matter', () => {
    const noIdx = dep('a', 11);
    delete noIdx.idx;
    expect(count([mine, noIdx, dep('b', 12)])).toBe(1);
    expect(count([dep('c', 13), dep('b', 12), mine, dep('a', 11)])).toBe(3);
  });
  it('trees are in order: a later tree is after, an earlier tree is before, the row bounds its own tree', () => {
    const pool = [mine, dep('a', 0, { g: 1 }), dep('b', 1, { g: 1 }), dep('early', 500, { g: -1 })];
    expect(othersAfter(holdPool(pool, ['me'], [], undefined), ME, row(1, T0, 1), NEED)).toBe(1);
    expect(othersAfter(holdPool(pool, ['me'], [], undefined), ME, row(2, T0, 1), NEED)).toBe(2);
    expect(othersAfter(holdPool(pool, ['me'], [], undefined), ME, row(1_000, T0, 0), NEED)).toBe(0);
  });
});

/* ---------------- the two conditions ---------------- */

function crowdAfter(n: number, from = 11): PoolDeposit[] {
  return Array.from({ length: n }, (_, i) => dep(`o${i}`, from + i));
}
function inputFor(d: OwnHoldDeposit, pool: PoolDeposit[], r: ReturnType<typeof row> | undefined, over: Partial<HoldInput> = {}): HoldInput {
  return { key: KEY, amount: 300_000_000n, params: p, row: r, own: { deposits: [d], pending: [], addresses: ['me'] }, pool, ...over };
}

describe('hold: a payment leaves only when the count AND the time are both there', () => {
  const draw = holdDraw(KEY, ME.x);
  const pool = [dep('me', 10), ...crowdAfter(50)];
  const rowAt = (others: number, secondsAfter: number) => row(11 + others, ME.time + secondsAfter);

  it('exact on both sides: k - 1 others hold, k release; one second before the time holds, the second itself releases', () => {
    const st = (others: number, s: number) => holdStatus(inputFor(ME, pool, rowAt(others, s))).state;
    expect(st(draw.k - 1, draw.waitSeconds)).toBe('held');
    expect(st(draw.k, draw.waitSeconds - 1)).toBe('held');
    expect(st(draw.k, draw.waitSeconds)).toBe('ready');
    expect(st(draw.k - 1, HOLD_SPREAD_SECONDS * 10)).toBe('held');
    expect(st(45, draw.waitSeconds - 1)).toBe('held');
    expect(st(45, HOLD_SPREAD_SECONDS)).toBe('ready');
  });

  it('property, 3,000 random cases (seed 20261110): ready exactly when others >= k and the row\'s time >= landing + wait; never before both', () => {
    const rnd = prng(20261110);
    let ready = 0, heldByCount = 0, heldByTime = 0, wrong = 0;
    for (let n = 0; n < 3_000; n++) {
      const me: OwnHoldDeposit = { x: bytes('prop', n), leaf: `l${n}`, g: 0, idx: 10, time: T0 + 100 };
      const d = holdDraw(KEY, me.x);
      const others = Math.floor(rnd() * 46);
      const s = Math.floor(rnd() * HOLD_SPREAD_SECONDS * 1.2);
      const det = holdDetail(inputFor(me, pool, row(11 + others, me.time + s)));
      const want = others >= d.k && s >= d.waitSeconds;
      if (det.ready !== want || det.deposits[0].ready !== want) wrong++;
      if (det.deposits[0].others !== Math.min(others, HOLD_COUNT_MAX)) wrong++;
      if (det.deposits[0].countDone !== (others >= d.k) || det.deposits[0].timeDone !== (s >= d.waitSeconds)) wrong++;
      if (holdStatus(inputFor(me, pool, row(11 + others, me.time + s))).state !== (want ? 'ready' : 'held')) wrong++;
      if (want) ready++; else if (others < d.k) heldByCount++; else heldByTime++;
    }
    expect(wrong).toBe(0);
    // the three outcomes all occur: the property is not vacuous
    expect(ready).toBeGreaterThan(300);
    expect(heldByCount).toBeGreaterThan(300);
    expect(heldByTime).toBeGreaterThan(300);
  });

  it('never back: once ready at a row, ready at every later row (500 random walks, seed 97531)', () => {
    const rnd = prng(97531);
    let back = 0, reached = 0;
    for (let n = 0; n < 500; n++) {
      const me: OwnHoldDeposit = { x: bytes('walk', n), leaf: `w${n}`, g: 0, idx: 10, time: T0 + 100 };
      let others = 0, s = 0, was = false;
      for (let step = 0; step < 40; step++) {
        others += Math.floor(rnd() * 5);
        s += Math.floor(rnd() * DAY);
        const now = holdStatus(inputFor(me, pool, row(11 + Math.min(others, 45), me.time + s))).state === 'ready';
        if (was && !now) back++;
        was = now;
      }
      if (was) reached++;
    }
    expect(back).toBe(0);
    expect(reached).toBe(500);
  });

  it('the clock is the row\'s, not the device\'s: the status takes no "now"', () => {
    const i = inputFor(ME, pool, rowAt(45, HOLD_SPREAD_SECONDS));
    expect(Object.keys(i).sort()).toEqual(['amount', 'key', 'own', 'params', 'pool', 'row']);
    expect(holdStatus(i).state).toBe('ready');
  });

  it('no row yet, or a row that does not hold the deposit yet: held, nobody counted', () => {
    expect(holdStatus(inputFor(ME, pool, undefined))).toEqual({ state: 'held', others: 0, of: 40, held: 1, afterRequest: false });
    expect(holdStatus(inputFor(ME, pool, row(10, ME.time + 30 * DAY)))).toEqual({ state: 'held', others: 0, of: 40, held: 1, afterRequest: false });
    expect(holdStatus(inputFor(ME, pool, row(11, ME.time + 30 * DAY))).others).toBe(0);
  });

  it('a wallet with no deposit of its own (it only received money) is ready', () => {
    expect(holdStatus({ key: KEY, amount: 1n, params: p, row: undefined, own: { deposits: [], pending: [], addresses: [] }, pool: [] })).toEqual({ state: 'ready', others: 40, of: 40, held: 0, afterRequest: false });
  });

  it('several deposits: every one must be through its hold; the count shown is the one after the newest', () => {
    const a: OwnHoldDeposit = { x: bytes('two', 1), leaf: 'a', g: 0, idx: 10, time: T0 };
    const b: OwnHoldDeposit = { x: bytes('two', 2), leaf: 'b', g: 0, idx: 25, time: T0 + 5 * DAY };
    const pl = [dep('me', 10), ...crowdAfter(14), dep('me', 25), ...crowdAfter(45, 26).map((d) => ({ ...d, address: `p${d.idx}` }))];
    const own = { deposits: [a, b], pending: [], addresses: ['me'] };
    const at = (n: number, t: number) => holdDetail({ key: KEY, amount: 300_000_000n, params: p, row: row(n, t), own, pool: pl });
    const late = T0 + 30 * DAY;
    // 14 others after a, none after b yet
    let d = at(26, late);
    expect(d.deposits.map((x) => x.others)).toEqual([14, 0]);
    expect(d.ready).toBe(false);
    expect(holdStatus({ key: KEY, amount: 300_000_000n, params: p, row: row(26, late), own, pool: pl }).others).toBe(0);
    // everything in: both ready
    d = at(71, late);
    expect(d.deposits.map((x) => x.others)).toEqual([40, 40]);
    expect(d.ready).toBe(true);
    // b's time not over: held although a is through
    const db = holdDraw(KEY, b.x);
    d = at(71, b.time + db.waitSeconds - 1);
    expect(d.deposits[0].ready).toBe(true);
    expect(d.deposits[1].ready).toBe(false);
    expect(d.ready).toBe(false);
    expect(holdStatus({ key: KEY, amount: 300_000_000n, params: p, row: row(71, b.time + db.waitSeconds - 1), own, pool: pl }).held).toBe(1);
  });

  it('the amount matters only through who can pay it: a larger payment counts fewer others', () => {
    const pl = [dep('me', 10), dep('s1', 11, { door: 100_000_000n }), dep('s2', 12, { door: 100_000_000n }), dep('big', 13)];
    const r = row(20, ME.time + HOLD_SPREAD_SECONDS);
    expect(holdStatus(inputFor(ME, pl, r, { amount: 50_000_000n })).others).toBe(3);
    expect(holdStatus(inputFor(ME, pl, r, { amount: 300_000_000n })).others).toBe(1);
  });

  it('able to pay means the amount AND the fee: a wallet that holds exactly the amount does not count', () => {
    const r = row(20, ME.time + HOLD_SPREAD_SECONDS);
    const pl = (door: bigint) => [dep('me', 10), dep('a', 11, { door })];
    expect(holdStatus(inputFor(ME, pl(300_000_000n), r, { amount: 300_000_000n })).others).toBe(0);
    expect(holdStatus(inputFor(ME, pl(300_000_000n + F - 1n), r, { amount: 300_000_000n })).others).toBe(0);
    expect(holdStatus(inputFor(ME, pl(300_000_000n + F), r, { amount: 300_000_000n })).others).toBe(1);
    // and the pool's deposit fee is taken off what a deposit minted
    const bps = { ...p, depositFeeBps: 100n };
    expect(holdStatus(inputFor(ME, pl(310_000_000n), r, { amount: 300_000_000n, params: bps })).others).toBe(1);
    expect(holdStatus(inputFor(ME, pl(303_000_000n), r, { amount: 300_000_000n, params: bps })).others).toBe(0);
  });

  it('the pool may be given as the index built once from it: the same answer', () => {
    const r = rowAt(12, 2 * DAY);
    const a = holdDetail(inputFor(ME, pool, r));
    const b = holdDetail(inputFor(ME, pool, r, { pool: holdPool(pool, ['me'], [], undefined) }));
    expect(b).toEqual(a);
    expect(a.deposits[0].others).toBe(12);
  });
});

describe('hold: a deposit sent and not on chain yet', () => {
  const pool = [dep('z', 1)];
  const base = (r: ReturnType<typeof row> | undefined, sentAt: number, scope?: 'balance' | 'notes'): HoldInput => ({ key: KEY, amount: 1n, params: p, row: r, own: { deposits: [], pending: [{ sentAt }], addresses: ['me'] }, pool, scope });
  it('holds the wallet\'s payments until a synced row is 900 s past its sending; then it never landed', () => {
    expect(holdStatus(base(undefined, T0))).toEqual({ state: 'held', others: 0, of: 40, held: 1, afterRequest: false });
    expect(holdStatus(base(row(2, T0 + HOLD_UNLANDED_SECONDS - 1), T0)).state).toBe('held');
    expect(holdStatus(base(row(2, T0 + HOLD_UNLANDED_SECONDS), T0))).toEqual({ state: 'ready', others: 40, of: 40, held: 0, afterRequest: false });
  });
  it('under the per-note scope it funds no note yet and holds nothing', () => {
    expect(holdStatus(base(undefined, T0, 'notes')).state).toBe('ready');
  });
});

describe('hold: the request rule (D45)', () => {
  const pool = [dep('me', 10), ...crowdAfter(45)];
  const r = row(56, ME.time + 30 * DAY); // 45 others, 30 days: the hold itself is over
  it('a deposit made after the wallet saw the request never becomes ready for that request, whatever it waited', () => {
    const v = holdStatus(inputFor(ME, pool, r, { requestSeenAt: ME.time - 60 }));
    expect(v).toEqual({ state: 'held', others: 40, of: 40, held: 1, afterRequest: true });
    expect(holdStatus(inputFor(ME, pool, row(56, ME.time + 3_650 * DAY), { requestSeenAt: ME.time - 60 })).state).toBe('held');
  });
  it('the lookback is one hour: the request may be that much older than the moment the wallet saw it', () => {
    expect(REQUEST_LOOKBACK_SECONDS).toBe(3_600);
    expect(holdStatus(inputFor(ME, pool, r, { requestSeenAt: ME.time + REQUEST_LOOKBACK_SECONDS })).state).toBe('held');
    expect(holdStatus(inputFor(ME, pool, r, { requestSeenAt: ME.time + REQUEST_LOOKBACK_SECONDS + 1 }))).toEqual({ state: 'ready', others: 40, of: 40, held: 0, afterRequest: false });
  });
  it('money added before the request pays it as soon as its own hold is over; with no request there is no such rule', () => {
    expect(holdStatus(inputFor(ME, pool, r, { requestSeenAt: ME.time + 2 * DAY })).state).toBe('ready');
    expect(holdStatus(inputFor(ME, pool, r)).state).toBe('ready');
  });
  it('the other answer of Q2 ("as any deposit") drops the rule', () => {
    expect(holdStatus(inputFor(ME, pool, r, { requestSeenAt: ME.time - 60, afterRequest: 'as-any-deposit' }))).toEqual({ state: 'ready', others: 40, of: 40, held: 0, afterRequest: false });
  });
});

describe('hold: the two scopes (Q1)', () => {
  const a: OwnHoldDeposit = { x: bytes('sc', 1), leaf: 'la', g: 0, idx: 10, time: T0 };
  const b: OwnHoldDeposit = { x: bytes('sc', 2), leaf: 'lb', g: 0, idx: 60, time: T0 + 20 * DAY };
  const pl = [dep('me', 10), ...crowdAfter(45), dep('me', 60)];
  const r = row(61, T0 + 20 * DAY + 60);
  const base = (over: Partial<HoldInput>): HoldInput => ({ key: KEY, amount: 300_000_000n, params: p, row: r, own: { deposits: [a, b], pending: [], addresses: ['me'] }, pool: pl, ...over });
  it('balance (the default): a fresh deposit holds every payment, also one that spends only old money', () => {
    expect(holdStatus(base({})).state).toBe('held');
    expect(holdStatus(base({ origins: new Set(['la']) })).state).toBe('held');
  });
  it('notes: only the deposits the spent notes come from hold the payment', () => {
    expect(holdStatus(base({ scope: 'notes', origins: new Set(['la']) })).state).toBe('ready');
    expect(holdStatus(base({ scope: 'notes', origins: new Set(['lb']) })).state).toBe('held');
    expect(holdStatus(base({ scope: 'notes', origins: new Set(['la', 'lb']) })).state).toBe('held');
    expect(holdStatus(base({ scope: 'notes', origins: new Set() })).state).toBe('ready');
  });
  it('notes: a history that cannot be read, or none given, holds on every deposit', () => {
    expect(holdStatus(base({ scope: 'notes', origins: 'unknown' })).state).toBe('held');
    expect(holdStatus(base({ scope: 'notes' })).state).toBe('held');
  });
});

describe('hold: where a note\'s money comes from (the per-note scope)', () => {
  const notes = [
    { cm: 'd1', nf: 'n-d1', deposit: true }, { cm: 'd2', nf: 'n-d2', deposit: true },
    { cm: 'c1', nf: 'n-c1', deposit: false }, { cm: 'c2', nf: 'n-c2', deposit: false }, { cm: 'm', nf: 'n-m', deposit: false },
    { cm: 'rcv', nf: 'n-rcv', deposit: false }, { cm: 'c3', nf: 'n-c3', deposit: false }, { cm: 'lost', nf: 'n-lost', deposit: false },
  ];
  const vjs = [
    { nf1: 'n-d1', nf2: 'pad', cm1: 'paid-out', cm2: 'c1' }, // a payment from d1: change c1
    { nf1: 'n-c1', nf2: 'pad2', cm1: 'paid-2', cm2: 'c2' }, // a payment from c1: change c2
    { nf1: 'n-c2', nf2: 'n-d2', cm1: 'm', cm2: 'x' }, // c2 and d2 merged into m
    { nf1: 'theirs', nf2: 'theirs2', cm1: 'rcv', cm2: 'their-change' }, // someone paid rcv
    { nf1: 'n-rcv', nf2: 'pad3', cm1: 'p3', cm2: 'c3' }, // a payment from received money: change c3
  ];
  const o = noteOrigins(notes, vjs);
  it('a deposit note is its own origin; a change has the origins of what its payment spent, along the whole chain', () => {
    expect([...(o('d1') as Set<string>)]).toEqual(['d1']);
    expect([...(o('c1') as Set<string>)]).toEqual(['d1']);
    expect([...(o('c2') as Set<string>)]).toEqual(['d1']);
    expect([...(o('m') as Set<string>)].sort()).toEqual(['d1', 'd2']);
  });
  it('money someone else paid has no deposit of the user behind it, nor has its change', () => {
    expect((o('rcv') as Set<string>).size).toBe(0);
    expect((o('c3') as Set<string>).size).toBe(0);
  });
  it('unknown when the payment that made the note is not in the synced data, or when an own note has no nullifier recorded', () => {
    expect(o('lost')).toBe('unknown');
    const blind = noteOrigins([...notes, { cm: 'nonf', deposit: false }], vjs);
    expect(blind('c1')).toBe('unknown');
    expect([...(blind('d1') as Set<string>)]).toEqual(['d1']);
  });
  it('several notes together: the union, unknown when any is', () => {
    expect([...(originsOf(['c1', 'd2'], o) as Set<string>)].sort()).toEqual(['d1', 'd2']);
    expect(originsOf(['c1', 'lost'], o)).toBe('unknown');
    expect((originsOf([], o) as Set<string>).size).toBe(0);
  });
});

describe('hold: what a screen may see', () => {
  it('the view has five fields and none is a draw', () => {
    const v = holdStatus(inputFor(ME, [dep('me', 10), ...crowdAfter(5)], row(16, ME.time + 60)));
    expect(Object.keys(v).sort()).toEqual(['afterRequest', 'held', 'of', 'others', 'state']);
    expect(v.of).toBe(40);
  });

  it('a held view is the same for every secret: 2,000 wallets with the same public history that are held show the same thing', () => {
    const pool = [dep('me', 10), ...crowdAfter(7)];
    const r = row(18, ME.time + 3 * DAY);
    const seen = new Set<string>();
    let held = 0, ready = 0;
    for (let i = 0; i < 2_000; i++) {
      const v = holdStatus({ ...inputFor(ME, pool, r), key: holdKey(bytes('wallet', i)) });
      if (v.state === 'held') { held++; seen.add(JSON.stringify(v)); } else ready++;
    }
    // 7 others, 3 days: some wallets are through (k <= 7 and a wait under 3 days: about 7.5 %), most are not
    expect(held).toBeGreaterThan(1_500);
    expect(ready).toBeGreaterThan(90);
    expect([...seen]).toEqual([JSON.stringify({ state: 'held', others: 7, of: 40, held: 1, afterRequest: false })]);
  });
});
