/**
 * The user's OWN withdrawal and its count (founder D49 of 2026-11-10; frontier run, reports/run2-hold.md part 1b).
 *
 * Before: the guard's 'timing' check held an own withdrawal until 19 other wallet groups had entered since the user's
 * latest deposit, the FIXED public threshold. A reader of the chain counted 19 groups back from the withdrawal's
 * public bound and named the deposit (six of six, test/holdOwnExit.test.ts of part 1).
 * Now: that count is a secret draw, 1 to 40, from the same wallet secret as the hold (keys.holdKey) and the deposit's
 * X, under its own tag. This file: the draw (range, flat, stable, apart from the hold's two draws), the guard's use
 * of it (the own withdrawal only, exact on both sides), what the verdict shows (nothing of the draw), and the
 * count-back reader against the real guard function.
 */
import { describe, expect, it } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import { guardSend, type GuardInput, type PoolDeposit } from '../src/guard.js';
import { holdDraw, ownExitDraw } from '../src/hold.js';
import { holdKey } from '../src/keys.js';
import { DEFAULT_POOL_PARAMS, GUARD_THRESHOLD, GUARD_WINDOW_SECONDS, HOLD_COUNT_MAX, HOLD_COUNT_MIN, OWN_EXIT_COUNT_MAX, OWN_EXIT_COUNT_MIN, OWN_EXIT_COUNT_SPREAD } from '../src/constants.js';

const SOL = 1_000_000_000n;
const p = DEFAULT_POOL_PARAMS;
const T = 2_000_000;
const bytes = (tag: string, i: number) => sha256(new TextEncoder().encode(`${tag}:${i}`));
const KEY = holdKey(bytes('ms', 1));

/** Pearson chi-square of counts against a flat expectation */
function chi2(counts: number[]): number {
  const n = counts.reduce((a, b) => a + b, 0);
  const e = n / counts.length;
  return counts.reduce((a, c) => a + ((c - e) * (c - e)) / e, 0);
}
// chi-square 99.9 % points: 39 degrees of freedom 72.05, 1,599 degrees of freedom 1,779.5. Fixed inputs: no flake.
const CHI_39 = 72.05;
const CHI_1599 = 1779.5;

describe('own withdrawal: the constants (D49)', () => {
  it('the count is 1 + U{0..39}: the same range as the hold\'s count, under its own constants', () => {
    expect(OWN_EXIT_COUNT_MIN).toBe(1);
    expect(OWN_EXIT_COUNT_SPREAD).toBe(39);
    expect(OWN_EXIT_COUNT_MAX).toBe(40);
    expect([OWN_EXIT_COUNT_MIN, OWN_EXIT_COUNT_MAX]).toEqual([HOLD_COUNT_MIN, HOLD_COUNT_MAX]);
  });
});

describe('own withdrawal: the secret count', () => {
  it('in range, flat and stable: 40,000 deposits cover 1..40 (chi-square, 99.9 % point); the same key and deposit always give the same count', () => {
    const ks = new Array(40).fill(0);
    let bad = 0;
    for (let i = 0; i < 40_000; i++) {
      const k = ownExitDraw(KEY, bytes('x', i));
      if (!(Number.isInteger(k) && k >= 1 && k <= 40)) bad++;
      ks[k - 1]++;
    }
    expect(bad).toBe(0);
    expect(chi2(ks)).toBeLessThan(CHI_39);
    const x = bytes('x', 7);
    for (let i = 0; i < 5; i++) expect(ownExitDraw(KEY.slice(), x.slice())).toBe(ownExitDraw(KEY, x));
    expect(() => ownExitDraw(KEY.subarray(0, 31), x)).toThrow();
    expect(() => ownExitDraw(KEY, x.subarray(0, 31))).toThrow();
    expect(ownExitDraw.length).toBe(2);
  });

  it('its own tag: it is not the hold\'s count of the same deposit (40 x 40 table flat, equal about 1 time in 40), nor a reading of the hold\'s time', () => {
    const N = 40_000;
    const cells = new Array(1_600).fill(0);
    let same = 0, tied = 0;
    for (let i = 0; i < N; i++) {
      const x = bytes('y', i);
      const k = ownExitDraw(KEY, x);
      const h = holdDraw(KEY, x);
      cells[(k - 1) * 40 + (h.k - 1)]++;
      if (k === h.k) same++;
      if (h.waitSeconds % 40 === k - 1) tied++;
    }
    expect(chi2(cells)).toBeLessThan(CHI_1599);
    expect(same).toBeGreaterThan(850);
    expect(same).toBeLessThan(1_150);
    expect(tied).toBeGreaterThan(850);
    expect(tied).toBeLessThan(1_150);
  });

  it('no public quantity gives it: for one deposit, 4,000 other wallets draw every count, flat; one flipped bit of X draws again', () => {
    const x = bytes('x', 99);
    const ks = new Array(40).fill(0);
    for (let i = 0; i < 4_000; i++) ks[ownExitDraw(holdKey(bytes('other-ms', i)), x) - 1]++;
    expect(chi2(ks)).toBeLessThan(CHI_39);
    let same = 0;
    for (let bit = 0; bit < 256; bit++) {
      const y = x.slice(); y[bit >> 3] ^= 1 << (bit & 7);
      if (ownExitDraw(KEY, y) === ownExitDraw(KEY, x)) same++;
    }
    // 256 other deposits: about 1 in 40 draws the same count by chance (6.4 expected)
    expect(same).toBeLessThan(20);
  });
});

/* ---------------- the guard ---------------- */

const ME: PoolDeposit = { address: 'me', door: SOL, time: T - 40_000, g: 0, idx: 30 };
/** 30 older wallets (leaves 0..29), the user's deposit (leaf 30), then `n` other wallets (leaves 31..), all mature */
function pool(n: number): PoolDeposit[] {
  return [
    ...Array.from({ length: 30 }, (_, i) => ({ address: `old${i}`, door: SOL, time: T - 60_000 + i, g: 0, idx: i })),
    ME,
    ...Array.from({ length: n }, (_, i) => ({ address: `new${i}`, door: SOL, time: T - 30_000 + i, g: 0, idx: 31 + i })),
  ];
}
function input(n: number, over: Partial<GuardInput> = {}): GuardInput {
  return {
    kind: 'exit', amount: 300_000_000n, landingTime: T, g: 0, params: p, recipient: 'mine-out', ownWithdrawal: true,
    row: { tree: 0, count: 31 + n, unixTs: T - 100 },
    own: { addresses: ['me'], deposits: [{ address: 'me', door: SOL, time: ME.time, g: 0 }], exits: [], inflows: [], payees: [] },
    pool: { deposits: pool(n), exits: [] },
    ...over,
  };
}
const timing = (v: ReturnType<typeof guardSend>) => v.reasons.find((r) => r.code === 'timing')!;

describe('own withdrawal: the guard waits for the secret count, not for the fixed 19', () => {
  it('exact on both sides for every count 1..40: count - 1 others since the deposit hold, count release', () => {
    for (let k = 1; k <= 40; k++) {
      const below = guardSend(input(k - 1, { ownExitCount: () => k }));
      const at = guardSend(input(k, { ownExitCount: () => k }));
      expect(timing(below).blocking).toBe(true);
      expect(below.verdict).toBe('hold');
      expect(timing(at).blocking).toBe(false);
      expect(at.verdict).toBe('send');
    }
  });

  it('the former threshold decides nothing: 19 others hold a wallet whose count is 30, 5 others release a wallet whose count is 5', () => {
    expect(GUARD_THRESHOLD).toBe(20);
    expect(guardSend(input(19, { ownExitCount: () => 30 })).verdict).toBe('hold');
    expect(guardSend(input(25, { ownExitCount: () => 30 })).verdict).toBe('hold');
    expect(guardSend(input(5, { ownExitCount: () => 5 })).verdict).toBe('send');
  });

  it('the count is asked for the user\'s LATEST deposit, the one the check counts from', () => {
    const first: PoolDeposit = { address: 'me', door: SOL, time: T - 70_000, g: 0 };
    const last: PoolDeposit = { address: 'me', door: SOL, time: ME.time, g: 0 };
    const asked: PoolDeposit[] = [];
    const v = guardSend(input(10, { own: { addresses: ['me'], deposits: [first, last], exits: [], inflows: [], payees: [] }, ownExitCount: (d) => { asked.push(d); return d === last ? 10 : 40; } }));
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((d) => d === last)).toBe(true);
    expect(v.verdict).toBe('send');
  });

  it('two deposits of the user in the same second: the larger of their two counts is waited for', () => {
    const a: PoolDeposit = { address: 'me', door: SOL, time: ME.time, g: 0 };
    const b: PoolDeposit = { address: 'me2', door: SOL, time: ME.time, g: 0 };
    const own = { addresses: ['me', 'me2'], deposits: [a, b], exits: [], inflows: [], payees: [] };
    const count = (d: PoolDeposit) => (d === a ? 5 : 30);
    expect(guardSend(input(5, { own, ownExitCount: count })).verdict).toBe('hold');
    expect(guardSend(input(29, { own, ownExitCount: count })).verdict).toBe('hold');
    expect(guardSend(input(30, { own, ownExitCount: count })).verdict).toBe('send');
    expect(guardSend(input(30, { own: { ...own, deposits: [b, a] }, ownExitCount: count })).verdict).toBe('send');
    expect(guardSend(input(29, { own: { ...own, deposits: [b, a] }, ownExitCount: count })).verdict).toBe('hold');
  });

  it('a payment to someone else never takes the count: its notice keeps the public threshold', () => {
    const base = { ownWithdrawal: false, recipient: 'someone' } as const;
    const a = guardSend(input(5, { ...base, ownExitCount: () => 1 }));
    const b = guardSend(input(5, { ...base }));
    expect(a).toEqual(b);
    expect(timing(a).blocking).toBe(true);
    expect(timing(guardSend(input(19, { ...base, ownExitCount: () => 40 }))).blocking).toBe(false);
  });

  it('a caller that gives no count gets the public threshold, as before (the wallet always gives one)', () => {
    expect(guardSend(input(18)).verdict).toBe('hold');
    expect(guardSend(input(19)).verdict).toBe('send');
  });

  it('the other checks stay: the whole crowd under 20 still holds an own withdrawal whose count is reached', () => {
    // 10 wallets in all besides the user's (5 before, 5 after): the count of 3 is there, the crowd of 20 is not
    const few = [...pool(5).filter((d) => !d.address.startsWith('old') || Number(d.address.slice(3)) < 5)];
    const v = guardSend(input(5, { pool: { deposits: few, exits: [] }, ownExitCount: () => 3 }));
    expect(timing(v).blocking).toBe(false);
    expect(v.reasons.find((r) => r.code === 'crowd')!.blocking).toBe(true);
    expect(v.verdict).toBe('hold');
  });
});

describe('own withdrawal: what the verdict shows of the count', () => {
  it('nothing: two wallets held on the same public history show the same verdict whatever their counts, and so do two released ones', () => {
    const held = [12, 13, 25, 40].map((k) => guardSend(input(11, { ownExitCount: () => k })));
    for (const v of held) expect(v).toEqual(held[0]);
    expect(held[0].verdict).toBe('hold');
    const sent = [1, 2, 7, 11].map((k) => guardSend(input(11, { ownExitCount: () => k })));
    for (const v of sent) expect(v).toEqual(sent[0]);
    expect(sent[0].verdict).toBe('send');
    // the public count is there (anyone counts it); no field holds a count asked for
    expect(timing(held[0]).crowd).toBe(12);
    expect(Object.keys(timing(held[0])).sort()).toEqual(['blocking', 'code', 'crowd', 'detail']);
    expect(Object.keys(held[0]).sort()).toEqual(['crowd', 'reasons', 'threshold', 'verdict', 'waitSeconds', 'youngNote']);
  });

  it('the wait it gives is computed from the largest count anyone can draw, never from the wallet\'s own', () => {
    const a = guardSend(input(11, { ownExitCount: () => 12 }));
    const b = guardSend(input(11, { ownExitCount: () => 40 }));
    expect(a.waitSeconds).toBe(b.waitSeconds);
    // with 25 others in (past the former threshold) a held wallet still gets a wait of more than one missing wallet
    const c = guardSend(input(25, { ownExitCount: () => 26 }));
    const d = guardSend(input(25, { ownExitCount: () => 40 }));
    expect(c.verdict).toBe('hold');
    expect(c.waitSeconds).toBe(d.waitSeconds);
    // exactly: 40 less the 25 in = 15 wallets missing at the window's entry rate (56 wallets in 7 days), plus the maturity
    expect(c.waitSeconds).toBe(Math.ceil(15 / (56 / GUARD_WINDOW_SECONDS)) + p.maturitySeconds);
    // and with 11 in: 40 less 11 = 29 missing (42 wallets in the window)
    expect(a.waitSeconds).toBe(Math.ceil(29 / (42 / GUARD_WINDOW_SECONDS)) + p.maturitySeconds);
  });
});

describe('own withdrawal: the reader who counts back', () => {
  it('2,000 wallets, each released by the real guard at its own count: counting back any fixed number K names under 5 % of them (the fixed 19 named all of them)', () => {
    const N = 2_000;
    const releasedAt = new Array(41).fill(0);
    for (let i = 0; i < N; i++) {
      const key = holdKey(bytes('wallet', i));
      const x = bytes('deposit', i);
      const count = (): number => ownExitDraw(key, x);
      // the others enter one at a time; the withdrawal leaves at the first row at which the guard says 'send'
      let lo = 1, hi = 40;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (guardSend(input(mid, { ownExitCount: count })).verdict === 'send') hi = mid; else lo = mid + 1; }
      expect(guardSend(input(lo, { ownExitCount: count })).verdict).toBe('send');
      if (lo > 1) expect(guardSend(input(lo - 1, { ownExitCount: count })).verdict).toBe('hold');
      releasedAt[lo]++;
    }
    // the reader's rule "the deposit with exactly K other wallets after it below the withdrawal's bound" is right for
    // the wallets released at K, and only for them
    const best = Math.max(...releasedAt) / N;
    console.log(`[own exit] count-back over ${N} wallets: best fixed K ${(100 * best).toFixed(1)} %, K = 19 ${(100 * releasedAt[19] / N).toFixed(1)} %`);
    expect(best).toBeLessThan(0.05);
    expect(releasedAt[19] / N).toBeLessThan(0.05);
    expect(releasedAt.slice(1).every((c: number) => c > 0)).toBe(true);
  });
});
