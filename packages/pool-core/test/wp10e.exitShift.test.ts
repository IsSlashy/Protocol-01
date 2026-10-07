/**
 * WP10e item 4 (founder 2026-10-07, point 66): the exit amount link. A payer who knows the amount it paid must not
 * find the payee's exit wallet by summing what reaches each wallet. By default the wallet never withdraws a total that
 * matches one received payment within the fees: it shifts the exit total by a random amount drawn from a range that is
 * a constant of the core (EXIT_SHIFT_BPS, point 64: no setting), upward from the payee's other private balance, or
 * downward keeping the difference private. Any amount stays possible: the shifted total is on the 0.0001 SOL grid,
 * not a standard size. The exact exit stays possible after the point-58 warning.
 */
import { describe, expect, it } from 'vitest';
import { dilutedExit, exactExitRisk, EXIT_GRID, EXIT_SHIFT_BPS, EXIT_SPREAD_SECONDS, matchesReceived, RECEIVED_MATCH_TOLERANCE, shiftedExit, shiftedExitWith } from '../src/linkChecks.js';
import { F, V_EXIT } from '../src/constants.js';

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
const sum = (xs: readonly bigint[]) => xs.reduce((a, b) => a + b, 0n);

describe('WP10e item 4: the shifted exit (pure)', () => {
  it('never totals within the fees of a received payment; on the 0.0001 SOL grid; never more than the balance allows', () => {
    const r = prng(7);
    const X = 123_400_000n;
    const others = [20_000_000n, 300_000_000n, 125_100_000n];
    for (let i = 0; i < 2_000; i++) {
      const spendable = X + (i % 2 === 0 ? 0n : others[i % 3]);
      const d = shiftedExit(X - F, [X, ...others], spendable, F, r);
      const t = sum(d.pieces);
      expect(d.pieces.length).toBeGreaterThan(0);
      expect(t).toBe(d.total);
      expect(t % EXIT_GRID).toBe(0n);
      for (const p of d.pieces) expect(p % EXIT_GRID).toBe(0n);
      expect(matchesReceived(t, d.pieces.length, [X, ...others], F)).toBeNull();
      for (const rec of [X, ...others]) expect(t > rec + RECEIVED_MATCH_TOLERANCE || t < rec - BigInt(d.pieces.length) * F - RECEIVED_MATCH_TOLERANCE).toBe(true);
      expect(t + BigInt(d.pieces.length) * F).toBeLessThanOrEqual(spendable);
      expect(d.kept).toBe(t < X - F ? X - F - t : 0n);
      expect(d.topUp).toBe(t > X - F ? t - (X - F) : 0n);
    }
  });

  it('the range is the core constant: totals stay within EXIT_SHIFT_BPS of the asked amount', () => {
    const r = prng(11);
    const A = 500_000_000n;
    const span = (A * BigInt(EXIT_SHIFT_BPS)) / 10_000n;
    let lo = A; let hi = A;
    for (let i = 0; i < 2_000; i++) {
      const t = shiftedExit(A, [A + F], 10n * A, F, r).total;
      if (t < lo) lo = t;
      if (t > hi) hi = t;
      expect(t).toBeGreaterThanOrEqual(A - span - EXIT_GRID);
      expect(t).toBeLessThanOrEqual(A + span);
    }
    // the draws cover both sides of the range when the balance allows it
    expect(A - lo).toBeGreaterThan((span * 8n) / 10n);
    expect(hi - A).toBeGreaterThan((span * 8n) / 10n);
  });

  it('with no other private balance it only shifts down and keeps the rest private; with other received payments about half of the exits mix them', () => {
    const r = prng(13);
    const X = 123_400_000n;
    let down = 0;
    for (let i = 0; i < 500; i++) { const d = shiftedExit(X - F, [X], X, F, r); expect(d.topUp).toBe(0n); if (d.kept > 0n) down++; }
    expect(down).toBe(500);
    const Z = 80_000_000n;
    let mixed = 0;
    for (let i = 0; i < 1_000; i++) { const d = shiftedExit(X - F, [X, Z], X + Z, F, r); if (d.total > X) mixed++; }
    expect(mixed).toBeGreaterThan(350);
    expect(mixed).toBeLessThan(650);
  });

  it('any amount: a tiny or a large withdrawal still gets a shifted exit (no standard size needed), split under the note cap', () => {
    const r = prng(17);
    const small = shiftedExit(3_300_000n, [3_300_000n + F], 3_300_000n + F, F, r);
    expect(small.pieces.length).toBe(1);
    expect(small.total).toBeLessThan(3_300_000n);
    const big = shiftedExit(14_000_000_000n, [14_000_000_000n + F], 30_000_000_000n, F, r);
    expect(big.pieces.length).toBe(2);
    for (const p of big.pieces) expect(p).toBeLessThanOrEqual(10_000_000_000n);
    expect(sum(big.pieces)).toBe(big.total);
  });

  it('never offers a part below the smallest exit the router accepts (V_exit)', () => {
    const r = prng(41);
    for (let i = 0; i < 2_000; i++) {
      const A = V_EXIT + BigInt(i % 50) * EXIT_GRID;
      const d = shiftedExit(A, [A + F], A + F + BigInt(i % 3) * 5_000_000n, F, r);
      for (const p of d.pieces) expect(p).toBeGreaterThanOrEqual(V_EXIT);
    }
  });

  it('value conservation of a split exit: the parts add up to the total, also when the total does not divide on the grid', () => {
    // range 0: the total is exactly the asked amount, so the split itself is what is checked
    for (const t of [14_000_100_000n, 14_000_000_000n, 25_000_100_000n, 29_999_900_000n, 10_000_100_000n]) {
      const d = shiftedExitWith(0, t, [], 40_000_000_000n, F);
      expect(d.total).toBe(t);
      expect(sum(d.pieces)).toBe(t);
      expect(d.pieces.length).toBe(Number((t + 10_000_000_000n - 1n) / 10_000_000_000n));
      for (const p of d.pieces) { expect(p % EXIT_GRID).toBe(0n); expect(p).toBeLessThanOrEqual(10_000_000_000n); }
      expect(d.kept + d.total - d.topUp).toBe(t);
    }
    const r = prng(29);
    let offGrid = 0;
    for (let i = 0; i < 1_000; i++) {
      const A = 10_500_000_000n + BigInt(i) * 7_300_000n;
      const d = shiftedExit(A, [], 60_000_000_000n, F, r);
      expect(sum(d.pieces)).toBe(d.total);
      expect(d.total - d.topUp + d.kept).toBe(A);
      if (d.pieces.length > 1 && (d.total / BigInt(d.pieces.length)) % EXIT_GRID !== 0n) offGrid++;
    }
    expect(offGrid).toBeGreaterThan(100);
  });

  it('over the note cap: no part alone may equal a received payment (the payer sees each part)', () => {
    const R = 7_000_000_000n + F;
    // the top of the range is exactly 14 SOL, in two parts of 7 SOL: each part gives R away, so nothing is offered
    const top = () => 0.9999999;
    expect(shiftedExit(14_000_000_000n, [R], 14_000_000_000n + 2n * F, F, top).pieces).toEqual([]);
    // the same after 1 SOL already sent to that wallet: no running total there matches R (8, 15 SOL), but each 7 SOL
    // part still lands alone and gives R away
    expect(shiftedExit(14_000_000_000n, [R], 14_000_000_000n + 2n * F, F, top, { total: 1_000_000_000n, parts: 1 }).pieces).toEqual([]);
    const r = prng(31);
    let seen = 0;
    for (let i = 0; i < 2_000; i++) {
      const d = shiftedExit(14_000_000_000n, [R], 30_000_000_000n, F, r);
      if (d.pieces.length > 1) seen++;
      for (const p of d.pieces) expect(matchesReceived(p, 1, [R], F)).toBeNull();
    }
    expect(seen).toBeGreaterThan(500);
  });

  it('every running total at the exit wallet, part after part and after earlier exits there, matches no received payment', () => {
    const R = 8_000_000_000n + 2n * F;
    const prior = { total: 1_000_000_000n, parts: 1 };
    // 14 SOL in two parts of 7 SOL after 1 SOL already sent there: after the first part the wallet holds 8 SOL = R less two fees
    const top = () => 0.9999999;
    expect(shiftedExit(14_000_000_000n, [R], 14_000_000_000n + 2n * F, F, top, prior).pieces).toEqual([]);
    const r = prng(37);
    for (let i = 0; i < 2_000; i++) {
      const A = 13_000_000_000n + BigInt(i % 40) * 50_000_000n;
      const d = shiftedExit(A, [R], 30_000_000_000n, F, r, prior);
      let acc = prior.total;
      d.pieces.forEach((p, k) => { acc += p; expect(matchesReceived(acc, prior.parts + k + 1, [R], F)).toBeNull(); });
    }
  });
});

/* ---------------- the forensic case, re-run for item 4 (300 trials, 60 and 200 other users, 2 h window) ---------------- */

interface Exit { recipient: string; amount: bigint; time: number }
type Mode = 'control' | number;

/**
 * One user who received `X` at `t`, maybe holds another received payment `Z` (its other private balance), and
 * withdraws X - F to a fresh wallet with the wallet's rule: the control is WP10d's standard-size split (dilutedExit,
 * same draws as test/wp10d.linkChecks.test.ts); a number is the shifted exit with that range in bps. The first part
 * starts at a uniform moment of the next EXIT_SPREAD_SECONDS, each part lands at a random slot of its discreet window.
 */
function withdraw(id: string, X: bigint, Z: bigint, t: number, r: () => number, mode: Mode): Exit[] {
  const want = ((X - F) / 100_000n) * 100_000n;
  const pieces = mode === 'control' ? dilutedExit(want, [X], F, r).pieces : shiftedExitWith(mode, want, Z > 0n ? [X, Z] : [X], X + Z, F, r).pieces;
  const out: Exit[] = [];
  let ready = t + EXIT_SPREAD_SECONDS * r();
  pieces.forEach((a) => { const at = ready + 300 + 600 * r(); out.push({ recipient: id, amount: a, time: at }); ready = at + 300; });
  return out;
}

function trial(seed: number, others: number, mode: Mode, targetOther: 'like-others' | 'none') {
  const r = prng(seed);
  const exits: Exit[] = [];
  const otherBalance = () => (mode !== 'control' && r() < 0.5 ? BigInt(Math.floor(10 ** (-1.7 + 2 * r()) * 1e9)) : 0n);
  for (let u = 0; u < others; u++) {
    const Y = BigInt(Math.floor(10 ** (-1.7 + 2 * r()) * 1e9));
    const Z = otherBalance();
    exits.push(...withdraw(`u${u}`, Y, Z, 43_200 * r(), r, mode));
  }
  const X = 123_400_000n;
  const t0 = 21_600;
  const Zt = targetOther === 'none' ? 0n : otherBalance();
  exits.push(...withdraw('target', X, Zt, t0, r, mode));
  const by = new Map<string, Exit[]>();
  for (const e of exits) by.set(e.recipient, [...(by.get(e.recipient) ?? []), e]);
  const cands: { id: string; total: bigint; first: number }[] = [];
  for (const [id, es] of by) {
    const first = Math.min(...es.map((e) => e.time));
    if (first < t0) continue;
    cands.push({ id, total: es.reduce((a, e) => a + e.amount, 0n), first });
  }
  const want = X - F;
  // a1: totals at or below X - F, closest first (WP10d); a1s: closest to X - F on either side
  const a1 = cands.filter((c) => c.total <= want).map((c) => ({ ...c, score: -Number(want - c.total) }));
  const a1s = cands.map((c) => ({ ...c, score: -Math.abs(Number(want - c.total)) }));
  // a2: the wallet's own rule (it knows the range): every total the rule can give is equally likely; earliest first
  const span = mode === 'control' ? 0n : (want * BigInt(mode)) / 10_000n;
  const inRule = (t: bigint) => (mode === 'control' ? t * 2n >= X && t <= X - 3n * F - RECEIVED_MATCH_TOLERANCE : t >= want - span - EXIT_GRID && t <= want + span);
  const a2 = cands.filter((c) => inRule(c.total)).map((c) => ({ ...c, score: -c.first }));
  // a3 (WP10e verifier): the rule's amount range AND the time window the rule allows for the first exit
  // [t0 + 300 s, t0 + EXIT_SPREAD_SECONDS + 900 s]; the attacker then picks uniformly in that set
  const a3 = cands.filter((c) => inRule(c.total) && c.first >= t0 + 300 && c.first <= t0 + EXIT_SPREAD_SECONDS + 900).map((c) => ({ ...c, score: 0 }));
  const rank = (xs: { id: string; score: number }[]) => {
    const t = xs.find((x) => x.id === 'target');
    if (!t) return { rank: null as number | null, set: xs.length, alone: false };
    const better = xs.filter((x) => x.score > t.score).length;
    const tied = xs.filter((x) => x.score === t.score).length;
    return { rank: better + 1, set: xs.length, alone: better === 0 && tied === 1 };
  };
  return { a1: rank(a1), a1s: rank(a1s), a2: rank(a2), a3: rank(a3), all: cands.length };
}

function measure(others: number, mode: Mode, targetOther: 'like-others' | 'none', N = 300) {
  const st: Record<string, number> = {};
  for (const k of ['a1', 'a1s', 'a2']) Object.assign(st, { [`${k}RankOne`]: 0, [`${k}Chance`]: 0, [`${k}Alone`]: 0, [`${k}InSet`]: 0 });
  // a3 picks uniformly in its set: its expected rank-1 hits are the sum of 1 / set size; blindChance: 1 / every wallet
  // whose first exit came after the payment
  Object.assign(st, { a3Expected: 0, a3Alone: 0, a3InSet: 0, blindChance: 0 });
  for (let s = 1; s <= N; s++) {
    const t = trial(1_000 * others + s, others, mode, targetOther);
    st.blindChance += 1 / t.all;
    if (t.a3.rank !== null) { st.a3InSet++; st.a3Expected += 1 / t.a3.set; if (t.a3.alone) st.a3Alone++; }
    for (const k of ['a1', 'a1s', 'a2'] as const) {
      const x = t[k];
      if (x.rank === null) continue;
      st[`${k}InSet`]++; st[`${k}Chance`] += 1 / x.set;
      if (x.rank === 1) st[`${k}RankOne`]++;
      if (x.alone) st[`${k}Alone`]++;
    }
  }
  for (const k of ['a1', 'a1s', 'a2']) st[`${k}Chance`] = Math.round(st[`${k}Chance`]);
  st.a3Expected = Math.round(st.a3Expected * 10) / 10;
  st.blindChance = Math.round(st.blindChance * 10) / 10;
  return { others, mode, targetOther, trials: N, ...st };
}

describe('WP10e item 4: the forensic case (the payer knows the amount and the time), control and candidate ranges', () => {
  for (const others of [60, 200] as const) {
    for (const targetOther of ['like-others', 'none'] as const) {
      it(`measurement: ${others} other users, target other balance ${targetOther}`, () => {
        for (const mode of ['control', 1_000, 2_500, 5_000, 7_500, 10_000, 15_000, 20_000, 30_000] as const) console.log(`WP10E-EXIT-SHIFT ${JSON.stringify(measure(others, mode, targetOther))}`);
      });
    }
  }
});

describe('WP10e item 4: the payer sums by destination', () => {
  it('a shifted exit counts what this wallet already sent to the same exit wallet: the running total never matches a received payment', () => {
    const r = prng(23);
    const X = 123_400_000n;
    for (let i = 0; i < 1_000; i++) {
      const first = 70_000_000n;
      const d = shiftedExit(X - F - first, [X], X - first - F, F, r, { total: first, parts: 1 });
      if (d.pieces.length === 0) continue;
      expect(matchesReceived(first + d.total, 1 + d.pieces.length, [X], F)).toBeNull();
    }
  });
  it('exactExitRisk with what was already sent to that wallet: completing the received amount there is equals-received', () => {
    const X = 123_400_000n;
    expect(exactExitRisk(X - 2n * F - 70_000_000n, [X], F, { total: 70_000_000n, parts: 1 })).toBe('equals-received');
    expect(exactExitRisk(X - 2n * F - 70_000_000n, [X], F)).not.toBe('equals-received');
  });
});

/**
 * the measurement at the chosen range (logs/v2f-wp10e-repair/r08-measure.log, 2026-10-07, after the V_exit floor of the
 * shifted exit, which redraws totals below the smallest exit the router accepts): pins forbid a regression. a3 is the
 * strongest attacker measured (amount range plus time window, uniform pick): about 4.6 times blind chance at 60 users
 * (38.1 for 8.2) and 4.8 times at 200 users (12.0 for 2.5). Not at chance: a founder item.
 */
const SHIFT_PIN: Record<string, { a1: number; a1s: number; a2: number; a3: number }> = {
  '60:like-others': { a1: 17, a1s: 11, a2: 22, a3: 38.1 }, '60:none': { a1: 38, a1s: 21, a2: 22, a3: 38.1 },
  '200:like-others': { a1: 10, a1s: 4, a2: 1, a3: 12.0 }, '200:none': { a1: 10, a1s: 5, a2: 0, a3: 12.0 },
};
describe('WP10e item 4: the chosen range (EXIT_SHIFT_BPS) against the control', () => {
  for (const others of [60, 200] as const) {
    for (const targetOther of ['like-others', 'none'] as const) {
      it(`${others} other users, target other balance ${targetOther}: far below the control, pinned (not at chance at 60 users: founder item)`, () => {
        expect(EXIT_SHIFT_BPS).toBe(10_000);
        const m = measure(others, EXIT_SHIFT_BPS, targetOther) as unknown as Record<string, number>;
        const c = measure(others, 'control', targetOther) as unknown as Record<string, number>;
        const pin = SHIFT_PIN[`${others}:${targetOther}`];
        expect(m.a1RankOne).toBeLessThanOrEqual(pin.a1);
        expect(m.a1sRankOne).toBeLessThanOrEqual(pin.a1s);
        expect(m.a2RankOne).toBeLessThanOrEqual(pin.a2);
        expect(m.a1RankOne * 2).toBeLessThan(c.a1RankOne);
        expect(m.a2RankOne * 2).toBeLessThan(c.a2RankOne);
        expect(m.a2InSet).toBe(300); // the target is always inside the rule-aware attacker's set: nothing excludes it
        expect(m.a3Expected).toBeLessThanOrEqual(pin.a3);
        expect(m.a3Expected * 2).toBeLessThan(c.a3Expected);
        expect(m.a3InSet).toBe(300);
        expect(m.a3Alone).toBe(0); // never the only wallet in the amount range and the time window
        // the founder item, said by the test: the strongest attacker is still well above blind chance
        expect(m.a3Expected).toBeGreaterThan(3 * m.blindChance);
      });
    }
  }
});
