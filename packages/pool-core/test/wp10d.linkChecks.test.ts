/**
 * WP10d pure link checks (points 54, 58 and 59) and the forensic case of point 58: a payer who knows the amount it
 * paid and when must not find the payee's exit wallet (candidate set larger than 3, no rank-1 margin).
 */
import { describe, expect, it } from 'vitest';
import {
  dilutedExit, exactExitRisk, matchesReceived, requestTimeCheck, selfLinkOf, STANDARD_EXIT_SIZES, RECEIVED_MATCH_TOLERANCE,
  EXIT_SPREAD_SECONDS, sourcePayment,
} from '../src/linkChecks.js';
import { DEFAULT_POOL_PARAMS, F } from '../src/constants.js';

const SOL = 1_000_000_000n;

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

describe('self-link (point 54)', () => {
  it('own deposit wallets and their funders are self-links, anything else is not', () => {
    const own = { depositWallets: ['D1', 'D2'], funders: ['F1'] };
    expect(selfLinkOf('D2', own)).toEqual({ kind: 'own-deposit-wallet', address: 'D2' });
    expect(selfLinkOf('F1', own)).toEqual({ kind: 'funder', address: 'F1' });
    expect(selfLinkOf('X', own)).toBeNull();
  });

  it('fix3: funders that could not be read make any other destination "funders-unknown", never a silent pass', () => {
    const own = { depositWallets: ['D1', 'D2'], funders: ['F1'], fundersUnknown: ['D2'] };
    expect(selfLinkOf('X', own)).toEqual({ kind: 'funders-unknown', address: 'X', wallets: ['D2'] });
    // a proven link is still named as such
    expect(selfLinkOf('D2', own)).toEqual({ kind: 'own-deposit-wallet', address: 'D2' });
    expect(selfLinkOf('F1', own)).toEqual({ kind: 'funder', address: 'F1' });
    // none unknown (or an older record without the list): as before
    expect(selfLinkOf('X', { ...own, fundersUnknown: [] })).toBeNull();
    expect(selfLinkOf('X', { depositWallets: ['D1'], funders: [] })).toBeNull();
  });
});

describe('exit amounts (point 58)', () => {
  it('an exact exit equal to a received payment minus the fee (the pass-1 case: paid minus 700,000) is flagged', () => {
    expect(exactExitRisk(123_400_000n - 700_000n, [123_400_000n], F)).toBe('equals-received');
    expect(exactExitRisk(200_000_000n, [], F)).toBeNull();
    expect(exactExitRisk(123_000_000n, [], F)).toBe('not-standard');
  });

  it('a diluted split is standard sizes only, at most 3, and neither its total nor a part equals a received payment', () => {
    const r = prng(7);
    for (let k = 0; k < 2_000; k++) {
      const X = BigInt(Math.floor(10 ** (-1.7 + 2 * r()) * 1e9)); // 0.02 to 2 SOL
      const want = X - F;
      const d = dilutedExit(want, [X], F, r);
      if (d.pieces.length === 0) continue;
      expect(d.pieces.length).toBeLessThanOrEqual(3);
      for (const p of d.pieces) expect(STANDARD_EXIT_SIZES).toContain(p);
      const total = d.pieces.reduce((a, b) => a + b, 0n);
      expect(total + d.kept).toBe(want);
      expect(matchesReceived(total, d.pieces.length, [X], F)).toBeNull();
      for (const p of d.pieces) expect(matchesReceived(p, 1, [X], F)).toBeNull();
    }
  });

  it('a withdrawal of the whole of a received payment draws its total uniformly over the standard totals in [X/2, X]', () => {
    const X = 123_400_000n;
    const r = prng(11);
    const seen = new Map<string, number>();
    for (let k = 0; k < 4_000; k++) {
      const t = dilutedExit(X - F, [X], F, r).pieces.reduce((a, b) => a + b, 0n);
      seen.set(String(t), (seen.get(String(t)) ?? 0) + 1);
    }
    // 0.07 to 0.12 SOL, each about one sixth (the greedy answer 0.12 SOL would be the only one without the draw)
    expect([...seen.keys()].sort()).toEqual(['100000000', '110000000', '120000000', '70000000', '80000000', '90000000']);
    for (const n of seen.values()) expect(Math.abs(n / 4_000 - 1 / 6)).toBeLessThan(0.03);
  });
});

describe('sourcePayment: the received payment a withdrawal comes from (mutant v16)', () => {
  it('only when the amount is at least half of it and at most all of it; the smallest such payment wins', () => {
    expect(sourcePayment(40n * SOL / 100n, [SOL])).toBeNull();
    expect(sourcePayment(SOL / 2n, [SOL])).toBe(SOL);
    expect(sourcePayment(SOL, [SOL])).toBe(SOL);
    expect(sourcePayment(SOL + 1n, [SOL])).toBeNull();
    expect(sourcePayment(9n * SOL / 10n, [3n * SOL, SOL, 17n * SOL / 10n])).toBe(SOL);
  });
});

describe('request time (point 59)', () => {
  const p = DEFAULT_POOL_PARAMS;
  it('the f1 / f3 case: the only deposit right after the request warns; deposits before it do not', () => {
    const base = { now: 10_000, amount: 50_000_000n, params: p, ownAddresses: ['me'], threshold: 20 };
    const w = requestTimeCheck({ ...base, requestSeenAt: 9_000, ownDeposits: [{ address: 'me', door: 100_000_000n, time: 9_020, g: 0 }], poolDeposits: [{ address: 'me', door: 100_000_000n, time: 9_020, g: 0 }] });
    expect(w).toEqual({ ownDepositsAfter: 1, othersSince: 0, threshold: 20 });
    expect(requestTimeCheck({ ...base, requestSeenAt: 9_000, ownDeposits: [{ address: 'me', door: 100_000_000n, time: 1_000, g: 0 }], poolDeposits: [] })).toBeNull();
  });
  it('others able to pay it since (20 with the payer) clear it; others too small do not', () => {
    const own = [{ address: 'me', door: 100_000_000n, time: 9_020, g: 0 }];
    const big = Array.from({ length: 19 }, (_, k) => ({ address: `o${k}`, door: 100_000_000n, time: 9_100 + k, g: 0 }));
    const small = Array.from({ length: 40 }, (_, k) => ({ address: `s${k}`, door: 5_000_000n, time: 9_100 + k, g: 0 }));
    const base = { now: 10_000, amount: 50_000_000n, params: p, ownAddresses: ['me'], threshold: 20, requestSeenAt: 9_000, ownDeposits: own };
    expect(requestTimeCheck({ ...base, poolDeposits: [...own, ...big] })).toBeNull();
    expect(requestTimeCheck({ ...base, poolDeposits: [...own, ...small] })?.othersSince).toBe(0);
  });
  it('others count by the value their notes minted (door minus the deposit fee), as the guard does', () => {
    const pf = { ...p, depositFeeBps: 100n };
    const own = [{ address: 'me', door: 200_000_000n, time: 9_020, g: 0 }];
    // each door covers amount + F gross, but its minted note (door minus 1 percent) does not
    const amount = 100_000_000n - pf.F;
    const short = Array.from({ length: 19 }, (_, k) => ({ address: `o${k}`, door: 100_000_000n, time: 9_100 + k, g: 0 }));
    const base = { now: 10_000, amount, params: pf, ownAddresses: ['me'], threshold: 20, requestSeenAt: 9_000, ownDeposits: own };
    expect(requestTimeCheck({ ...base, poolDeposits: [...own, ...short] })).toEqual({ ownDepositsAfter: 1, othersSince: 0, threshold: 20 });
    const enough = short.map((d) => ({ ...d, door: 102_000_000n }));
    expect(requestTimeCheck({ ...base, poolDeposits: [...own, ...enough] })).toBeNull();
  });
});

/* ---------------- the forensic case of point 58 ---------------- */

interface Exit { recipient: string; amount: bigint; time: number }

/** the spread of the first part (linkChecks EXIT_SPREAD_SECONDS by default) */
let SPREAD = EXIT_SPREAD_SECONDS;

/**
 * One user who received `X` at `t` and withdraws it all to a fresh wallet: exactly and at once (the control), or
 * with exitDiluted's rule: the first part starts at a uniform moment of the next SPREAD seconds, each part lands at a
 * random slot of its discreet window (5 to 15 min), the next one once the change of the previous one matured (5 min).
 */
function withdraw(id: string, X: bigint, t: number, r: () => number, exact: boolean): Exit[] {
  const want = ((X - F) / 100_000n) * 100_000n;
  if (exact) return [{ recipient: id, amount: want, time: t + 60 * r() }];
  const d = dilutedExit(want, [X], F, r);
  const out: Exit[] = [];
  let ready = t + SPREAD * r();
  d.pieces.forEach((a) => {
    const at = ready + 300 + 600 * r();
    out.push({ recipient: id, amount: a, time: at });
    ready = at + 300;
  });
  return out;
}

/** the world of one trial: `others` users and the target, all with the same wallet; the attacker knows X and t0 */
function trial(seed: number, others: number, exact: boolean) {
  const r = prng(seed);
  const exits: Exit[] = [];
  for (let u = 0; u < others; u++) {
    const Y = BigInt(Math.floor(10 ** (-1.7 + 2 * r()) * 1e9));
    exits.push(...withdraw(`u${u}`, Y, 43_200 * r(), r, exact));
  }
  const X = 123_400_000n;
  const t0 = 21_600;
  exits.push(...withdraw('target', X, t0, r, exact));
  // group by recipient, keep those whose first exit is after the payment
  const by = new Map<string, Exit[]>();
  for (const e of exits) by.set(e.recipient, [...(by.get(e.recipient) ?? []), e]);
  const cands: { id: string; total: bigint; first: number }[] = [];
  for (const [id, es] of by) {
    const first = Math.min(...es.map((e) => e.time));
    if (first < t0) continue;
    cands.push({ id, total: es.reduce((a, e) => a + e.amount, 0n), first });
  }
  // attacker 1, amount: totals consistent with withdrawing X (at most X less the fees), closest to X first
  const a1 = cands.filter((c) => c.total <= X - F).map((c) => ({ ...c, score: -Number(X - c.total) }));
  // attacker 2, the wallet's own rule: totals in [X/2, X - 3F - tolerance] are all equally likely; earliest first
  const a2 = cands.filter((c) => c.total * 2n >= X && c.total <= X - 3n * F - RECEIVED_MATCH_TOLERANCE).map((c) => ({ ...c, score: -c.first }));
  const rank = (xs: { id: string; score: number }[]) => {
    const t = xs.find((x) => x.id === 'target');
    if (!t) return { rank: null as number | null, set: xs.length, margin: false };
    const better = xs.filter((x) => x.score > t.score).length;
    const tied = xs.filter((x) => x.score === t.score).length;
    return { rank: better + 1, set: xs.length, margin: better === 0 && tied === 1 && xs.length > 1 ? true : better === 0 && xs.length === 1 };
  };
  return { a1: rank(a1), a2: rank(a2) };
}

/** the deterministic a1 measurement of 2026-10-07 (logs/v2f-wp10d-fix/x01-green-current.log): an OPEN amount link */
const A1_PIN: Record<number, { rankOne: number; margins: number }> = { 60: { rankOne: 74, margins: 27 }, 200: { rankOne: 64, margins: 3 } };

describe('forensic case (point 58): the payer knows the amount and the time and looks for the exit wallet', () => {
  it('control: exact exits of the paid amount minus the fee are found at rank 1, with a margin, every time', () => {
    for (let s = 1; s <= 50; s++) {
      const t = trial(s, 60, true);
      expect(t.a1.rank).toBe(1);
      expect(t.a1.margin).toBe(true);
    }
  });

  // measured, not asserted: shorter spans (the time attacker beats chance clearly at 1 h to 4 h, see EXIT_SPREAD_SECONDS)
  for (const [others, spread] of [[60, 3_600], [200, 3_600], [60, 7_200], [60, 14_400]] as const) {
    it(`measurement only: ${others} other users, spread ${spread} s`, () => {
      SPREAD = spread;
      const N = 300; let rank1 = 0; let chance = 0;
      for (let s = 1; s <= N; s++) { const t = trial(1_000 * others + s, others, false); if (t.a2.rank !== null) { chance += 1 / t.a2.set; if (t.a2.rank === 1) rank1++; } }
      console.log(`WP10D-EXIT-SPREAD ${JSON.stringify({ others, spread, trials: N, a2RankOne: rank1, a2Chance: Math.round(chance) })}`);
      SPREAD = EXIT_SPREAD_SECONDS;
    });
  }
  // the 6 h acceptance of WP10d, kept on a 6 h span (the product span is 2 h since WP10e point 65: see below)
  for (const [others, spread] of [[60, 21_600], [200, 21_600]] as const) {
    it(`diluted exits, ${others} other users of the same wallet over 12 hours, spread ${spread} s: the target is always a candidate; the amount attacker a1 still beats chance (OPEN founder item, point 58)`, () => {
      SPREAD = spread;
      const N = 300;
      const st = { a1RankOne: 0, a1Chance: 0, a1Margins: 0, a2RankOne: 0, a2Chance: 0, a2Margins: 0, a2InSet: 0 };
      const sets1: number[] = []; const sets2: number[] = [];
      for (let s = 1; s <= N; s++) {
        const t = trial(1_000 * others + s, others, false);
        if (t.a1.rank !== null) { sets1.push(t.a1.set); st.a1Chance += 1 / t.a1.set; if (t.a1.rank === 1) st.a1RankOne++; if (t.a1.margin) st.a1Margins++; }
        if (t.a2.rank !== null) { st.a2InSet++; sets2.push(t.a2.set); st.a2Chance += 1 / t.a2.set; if (t.a2.rank === 1) st.a2RankOne++; if (t.a2.margin) st.a2Margins++; }
      }
      const med = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)];
      const out = { others, spread, trials: N, ...st, a1Chance: Math.round(st.a1Chance), a2Chance: Math.round(st.a2Chance), a1SetMedian: med(sets1), a2SetMin: Math.min(...sets2), a2SetMedian: med(sets2) };
      console.log(`WP10D-EXIT-FORENSIC ${JSON.stringify(out)}`);
      expect(st.a2InSet).toBe(N); // the target is always inside the attacker's own rule: nothing excludes it
      expect(out.a2SetMedian).toBeGreaterThan(3);
      expect(st.a2RankOne).toBeLessThanOrEqual(2 * st.a2Chance + 5);
      // NOT an acceptance. The point 58 acceptance (candidate set above 3, no rank-1 margin, a1 at chance) is NOT met:
      // a1 (closest total at or below X - F) is at rank 1 in 74 of 300 (chance 14) at 60 users and 64 of 300 (chance 4)
      // at 200 users, alone at rank 1 in 27 and 3; a2's smallest set is 2 at 60 users (WP10d verify 2026-10-07, open
      // founder item). These pins hold the deterministic measurement so that a change can only make it better.
      const pin = A1_PIN[others];
      expect(st.a1RankOne).toBeLessThanOrEqual(pin.rankOne);
      expect(st.a1Margins).toBeLessThanOrEqual(pin.margins);
    });
  }
});

/**
 * WP10e point 65 (founder 2026-10-07): the product span EXIT_SPREAD_SECONDS is 2 h. Measured on the same deterministic
 * case (logs/v2f-wp10e/x01-poolcore-all.log, 2026-10-07): the time attacker a2 is at rank 1 in 141 of 300 trials
 * (chance 55) at 60 other users and 40 of 300 (chance 17) at 200; the amount attacker a1 in 86 (chance 17) and 68
 * (chance 5). Both beat chance: the 6 h bound above does NOT hold at 2 h. This is the founder's trade-off, reported, not
 * an acceptance; the pins only forbid a regression.
 */
const SPAN_2H_PIN: Record<number, { a1RankOne: number; a1Margins: number; a2RankOne: number }> = { 60: { a1RankOne: 86, a1Margins: 44, a2RankOne: 141 }, 200: { a1RankOne: 68, a1Margins: 7, a2RankOne: 40 } };
describe('WP10e point 65: diluted exits on the product span (2 h), measured against chance', () => {
  for (const others of [60, 200] as const) {
    it(`${others} other users, spread EXIT_SPREAD_SECONDS: the target is always a candidate; the measured ranks are pinned (above chance, founder item)`, () => {
      expect(EXIT_SPREAD_SECONDS).toBe(7_200);
      SPREAD = EXIT_SPREAD_SECONDS;
      const N = 300;
      const st = { a1RankOne: 0, a1Chance: 0, a1Margins: 0, a2RankOne: 0, a2Chance: 0, a2InSet: 0 };
      const sets2: number[] = [];
      for (let s = 1; s <= N; s++) {
        const t = trial(1_000 * others + s, others, false);
        if (t.a1.rank !== null) { st.a1Chance += 1 / t.a1.set; if (t.a1.rank === 1) st.a1RankOne++; if (t.a1.margin) st.a1Margins++; }
        if (t.a2.rank !== null) { st.a2InSet++; sets2.push(t.a2.set); st.a2Chance += 1 / t.a2.set; if (t.a2.rank === 1) st.a2RankOne++; }
      }
      const med = sets2.sort((a, b) => a - b)[Math.floor(sets2.length / 2)];
      console.log(`WP10E-EXIT-2H ${JSON.stringify({ others, spread: SPREAD, trials: N, ...st, a1Chance: Math.round(st.a1Chance), a2Chance: Math.round(st.a2Chance), a2SetMin: Math.min(...sets2), a2SetMedian: med })}`);
      expect(st.a2InSet).toBe(N);
      expect(med).toBeGreaterThan(3);
      const pin = SPAN_2H_PIN[others];
      expect(st.a1RankOne).toBeLessThanOrEqual(pin.a1RankOne);
      expect(st.a1Margins).toBeLessThanOrEqual(pin.a1Margins);
      expect(st.a2RankOne).toBeLessThanOrEqual(pin.a2RankOne);
    });
  }
});

/** mutant v10 of the WP10d verify: an amount exactly equal to a received payment is matched */
describe('an exit or a part exactly equal to a received payment is flagged (mutant v10)', () => {
  it('exactExitRisk(r, [r]) is equals-received, and matchesReceived(r, 1, [r]) is r', () => {
    for (const r of [20_000_000n, 100_000_000n, 123_400_000n]) {
      expect(exactExitRisk(r, [r], F)).toBe('equals-received');
      expect(matchesReceived(r, 1, [r], F)).toBe(r);
    }
  });
  it('a diluted exit never has a part, nor a total, exactly equal to another received payment', () => {
    const r = prng(10);
    for (let k = 0; k < 300; k++) {
      // 20,000,000 and 100,000,000 are standard sizes: a part of 0.02 SOL or a total of 0.1 SOL would equal them
      const d = dilutedExit(122_700_000n, [123_400_000n, 20_000_000n, 100_000_000n], F, r);
      for (const x of d.pieces) expect(x).not.toBe(20_000_000n);
      expect(d.pieces.reduce((a, b) => a + b, 0n)).not.toBe(100_000_000n);
    }
  });
});

/** targeted mutants m13 and m19 of the WP10d run (logs/v2f-wp10d/mut) */
describe('diluted exits keep their margins (mutants m13 and m19)', () => {
  it('m13: a total never comes within three fees and the tolerance of the payment it withdraws', () => {
    const X = 52_600_000n;
    const r = prng(13);
    for (let k = 0; k < 300; k++) {
      const d = dilutedExit(X - F, [X], F, r);
      const total = d.pieces.reduce((a, b) => a + b, 0n);
      expect(total <= X - 3n * F - RECEIVED_MATCH_TOLERANCE - 1n).toBe(true);
    }
  });
  it('m19: no single part equals another payment the wallet received, within the fee', () => {
    const X = 100_000_000n; const other = 20_500_000n;
    const r = prng(19);
    for (let k = 0; k < 300; k++) {
      const d = dilutedExit(99_000_000n, [X, other], F, r);
      for (const x of d.pieces) expect(x <= other && x >= other - F - RECEIVED_MATCH_TOLERANCE).toBe(false);
    }
  });
});
