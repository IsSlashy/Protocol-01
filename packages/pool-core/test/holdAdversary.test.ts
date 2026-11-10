/**
 * The adversarial receiver against the hold on money just added (finding F12; founder D39 to D45). A port of the best
 * attacks of the simulation of 2026-11-10 (frontier run, logs/f12/attack/f12_floor_attack.py, report
 * f12-floor-attack.md) to the wallet's REAL functions (hold.holdStatus over a synthetic chain history), deterministic.
 *
 * The world, as in the simulation: real deposits arrive as a Poisson process at a constant rate, each from a distinct
 * wallet able to pay the amount; the payer deposits at time 0 and its payment leaves at the first checkpoint row at
 * which the wallet's hold says 'ready' (rows 161 s apart, a random phase); the receiver knows the wallet's rules, reads
 * every deposit and every row, knows which deposits are its own, and may flood the pool with deposits of its own.
 *
 * The receiver, written apart from hold.ts on purpose (leaf arithmetic only, no shared helper): for every real deposit
 * i before the payment's row J it computes the exact chance that a payer who deposited at t_i leaves at row J,
 *   P_i = Fk(C_i(J)) Ft(T_J - t_i) - Fk(C_i(J-1)) Ft(T_(J-1) - t_i),  Fk(c) = min(c, 40) / 40,  Ft(x) = P(time <= x),
 * and guesses the deposit of highest P. A hit is a guess that is the payer's deposit.
 *
 * Every figure here is a SIMULATION figure under that model, not a measurement. The count is drawn in 1..40 (founder
 * D48 of 2026-11-10; part 1 drew it in 1..20). The reference figures are the simulator's on the same rule (a fixed
 * 7 day secret time next to a count in 1..40; frontier run, run2/hold/sim1b.py over logs/f12/attack/f12_floor_attack.py,
 * logs/run2/hold/b1/sim-s1.txt and sim-s2.txt, 2026-11-10, seeds 20261110 and 97531 pooled), at 1.43 / 3.58 / 10 /
 * 100 / 1,000 real deposits a day: passive 4.9 / 4.9 / 3.1 / 0.3 / 0.0 %, steady flood of 99 deposits per real one 11.7 / 4.6 / 1.6 / 0.1 / 0.0 %.
 * Seed of this test: 20261110 (each cell adds its own number). Tolerances are stated at each assertion.
 *
 * The comparison of the report: P01_HOLD_ADV_KMAX=20 runs the same worlds and the same seeds under the 1..20 draw of
 * part 1 (a mock of two constants, in this file only). The reference assertions are for the shipped draw and are
 * skipped then; the run only prints and writes its figures.
 */
import { describe, expect, it, vi } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import { writeFileSync } from 'node:fs';
import { holdDetail, holdPool, holdStatus, type HoldInput, type HoldPool } from '../src/hold.js';
import { holdKey } from '../src/keys.js';
import { DEFAULT_POOL_PARAMS, HOLD_COUNT_MAX, HOLD_SPREAD_SECONDS } from '../src/constants.js';
import type { PoolDeposit } from '../src/guard.js';

// the report's comparison only (see the header): another largest count for this file, never the default
const KMAX_ENV = Number(process.env.P01_HOLD_ADV_KMAX ?? 0);
vi.mock('../src/constants.js', async (orig) => {
  const real = await orig<Record<string, unknown>>();
  const k = Number(process.env.P01_HOLD_ADV_KMAX ?? 0);
  return k > 0 ? { ...real, HOLD_COUNT_SPREAD: k - 1, HOLD_COUNT_MAX: k } : real;
});
/** the shipped draw is under test (no comparison switch): the reference assertions apply */
const SHIPPED = KMAX_ENV === 0;
/** the worlds are sized for a count of up to 40 whatever the draw under test, so the comparison runs on the same worlds */
const WORLD_K = 40;

const DAY = 86_400;
const E = 161; // one checkpoint epoch, seconds: 750 slots at 214.25 ms (the simulation's value)
const S = HOLD_SPREAD_SECONDS;
// another seed or more trials for a re-run by hand (the assertions are for the default seed and counts):
// P01_HOLD_ADV_SEED=97531 P01_HOLD_ADV_X=3 vitest run test/holdAdversary.test.ts
const SEED = Number(process.env.P01_HOLD_ADV_SEED ?? 20261110);
const X = Number(process.env.P01_HOLD_ADV_X ?? 1);
const KEY = holdKey(sha256(new TextEncoder().encode('adversary-test-wallet')));
const AMOUNT = 2_500_000n; // with the fee, 3,150,000: the smallest door (0.005 SOL) pays it, the attacker's cheapest case
const DOOR = 5_000_000n;
const OUT = process.env.P01_HOLD_ADV_OUT;
const results: Record<string, unknown> = {};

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

interface World {
  /** every deposit's time, in leaf order (seconds; the payer's is 0) */
  times: Float64Array;
  /** 1 when the deposit is a real user's, 0 when it is the receiver's own */
  real: Uint8Array;
  /** the payer's leaf index */
  v: number;
  pool: HoldPool;
  phase: number;
  horizon: number;
}

/** real deposits at `ratePerDay` over [-back, +fwd], the payer's at 0, and the receiver's flood of `m` per real deposit */
function makeWorld(rnd: () => number, ratePerDay: number, m: number, extra: { t: number; real: boolean }[] = []): World {
  const r = ratePerDay / DAY;
  const span = S + (3 * Math.max(WORLD_K, HOLD_COUNT_MAX)) / r;
  const ev: { t: number; real: boolean; v?: boolean }[] = [{ t: 0, real: true, v: true }, ...extra];
  for (let t = -span - Math.log(1 - rnd()) / r; t < span; t += -Math.log(1 - rnd()) / r) ev.push({ t, real: true });
  if (m > 0) {
    const gap = 1 / (m * r);
    for (let t = -span - E + rnd() * gap; t < span; t += gap) ev.push({ t, real: false });
  }
  ev.sort((a, b) => a.t - b.t);
  const times = new Float64Array(ev.length);
  const real = new Uint8Array(ev.length);
  let v = -1;
  const deps: PoolDeposit[] = ev.map((e, i) => {
    times[i] = e.t;
    real[i] = e.real ? 1 : 0;
    if (e.v) v = i;
    return { address: e.v ? 'payer' : `w${i}`, door: DOOR, time: e.t, g: 0, idx: i };
  });
  return { times, real, v, pool: holdPool(deps, ['payer'], [], undefined), phase: rnd() * E, horizon: span };
}

/** deposits strictly before time T (the row's leaf count) */
function countBefore(times: Float64Array, T: number): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (times[mid] < T) lo = mid + 1; else hi = mid; }
  return lo;
}

const rowAt = (w: World, j: number) => { const T = w.phase + j * E; return { tree: 0, count: countBefore(w.times, T), unixTs: Math.floor(T) }; };

/** The wallet: the first row at which the REAL hold says 'ready' (binary search: the hold never goes back), or -1 */
function releaseRow(w: World, x: Uint8Array, over: Partial<HoldInput> = {}): number {
  const input = (j: number): HoldInput => ({
    key: KEY, amount: AMOUNT, params: DEFAULT_POOL_PARAMS, row: rowAt(w, j), pool: w.pool,
    own: { deposits: [{ x, leaf: 'payer-leaf', g: 0, idx: w.v, time: 0 }], pending: [], addresses: ['payer'] }, ...over,
  });
  let hi = Math.ceil((w.horizon - w.phase) / E);
  if (holdStatus(input(hi)).state !== 'ready') return -1;
  let lo = 0;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (holdStatus(input(mid)).state === 'ready') hi = mid; else lo = mid + 1; }
  return lo;
}

/** the receiver's model of the time draw: an integer number of seconds uniform in [0, S) */
const Ft = (x: number) => (x < 0 ? 0 : Math.min(1, (Math.floor(x) + 1) / S));
const Fk = (c: number) => Math.min(Math.max(c, 0), HOLD_COUNT_MAX) / HOLD_COUNT_MAX;

/** The receiver: the posterior over the real deposits for a payment that names row J; returns the guess and P of each */
function receiver(w: World, J: number, rnd: () => number, prior?: (i: number) => number): { guess: number; pv: number; max: number; sum: number } {
  const TJ = w.phase + J * E;
  const TJm = TJ - E;
  const nJ = countBefore(w.times, TJ);
  const nJm = countBefore(w.times, TJm);
  let best = -1, bestP = -1, sum = 0, pv = 0;
  for (let i = 0; i < nJ; i++) {
    if (!w.real[i]) continue; // the receiver knows its own deposits
    const t = w.times[i];
    // the others after deposit i below the row: every later leaf is another wallet able to pay (leaf arithmetic)
    let P = Fk(nJ - 1 - i) * Ft(Math.floor(TJ) - t);
    if (i < nJm) P -= Fk(nJm - 1 - i) * Ft(Math.floor(TJm) - t);
    if (P < 0) P = 0;
    if (prior) P *= prior(i);
    sum += P;
    if (i === w.v) pv = P;
    const jit = P * (1 + 1e-9 * rnd());
    if (jit > bestP) { bestP = jit; best = i; }
  }
  return { guess: best, pv: sum > 0 ? pv / sum : 0, max: sum > 0 ? bestP / sum : 0, sum };
}

interface Cell { trials: number; hits: number; hit: number; halfWidth: number; meanMaxPosterior: number; censored: number; mismatch: number; waitMeanDays: number; waitMedianDays: number; waitP95Days: number }

/**
 * One cell. It gives the event loop a turn every two seconds: a test that computes for a long time without one cuts the
 * test worker off from the runner (seen 2026-11-10 on the cells of 20 s and more: "Timeout calling onTaskUpdate",
 * "Channel closed").
 */
async function runCell(name: string, seedOffset: number, ratePerDay: number, m: number, trials0: number): Promise<Cell> {
  const trials = trials0 * X;
  const rnd = prng(SEED + seedOffset);
  let hits = 0, n = 0, censored = 0, mismatch = 0, maxSum = 0, waitSum = 0;
  const waits: number[] = [];
  let turn = Date.now();
  for (let t = 0; t < trials; t++) {
    if (Date.now() - turn > 2_000) { await new Promise<void>((done) => setImmediate(done)); turn = Date.now(); }
    const w = makeWorld(rnd, ratePerDay, m);
    const J = releaseRow(w, sha256(new TextEncoder().encode(`${name}:${t}`)));
    if (J < 0) { censored++; continue; }
    const a = receiver(w, J, rnd);
    // the receiver's model gives the payer's own row no chance: the wallet did not follow the public rule
    if (a.pv <= 0) { mismatch++; hits++; n++; continue; }
    n++;
    if (a.guess === w.v) hits++;
    maxSum += a.max;
    waitSum += w.phase + J * E;
    waits.push(w.phase + J * E);
  }
  waits.sort((a, b) => a - b);
  const q = (f: number) => (waits.length ? waits[Math.min(waits.length - 1, Math.floor(f * waits.length))] / DAY : 0);
  const hit = hits / n;
  const c: Cell = { trials: n, hits, hit, halfWidth: 1.96 * Math.sqrt((hit * (1 - hit)) / n), meanMaxPosterior: maxSum / n, censored, mismatch, waitMeanDays: waitSum / n / DAY, waitMedianDays: q(0.5), waitP95Days: q(0.95) };
  results[name] = { ratePerDay, flood: m, seed: SEED + seedOffset, countMax: HOLD_COUNT_MAX, ...c };
  console.log(`[hold adversary] ${name}: hit ${(100 * hit).toFixed(1)} % (+- ${(100 * c.halfWidth).toFixed(1)}), n ${n}, mean max posterior ${(100 * c.meanMaxPosterior).toFixed(1)} %, wait mean ${c.waitMeanDays.toFixed(2)} d median ${c.waitMedianDays.toFixed(2)} d 95 % under ${c.waitP95Days.toFixed(2)} d, count 1..${HOLD_COUNT_MAX}, censored ${censored}, mismatch ${mismatch}`);
  if (OUT) writeFileSync(OUT, JSON.stringify(results, null, 1));
  return c;
}

const RATES = [1.4286, 3.5833, 10, 100, 1000];

describe('adversarial receiver: the draw under test', () => {
  it('is the shipped one, 1 to 40 (D48), unless the comparison switch of the report is set', () => {
    expect(HOLD_COUNT_MAX).toBe(SHIPPED ? 40 : KMAX_ENV);
  });
});

describe('adversarial receiver: the passive receiver (it reads the chain and the payment\'s row)', () => {
  // reference (simulation, sim1b.py "fixed7d.k40.passive", 2026-11-10, two seeds pooled)
  const REF = [0.049, 0.049, 0.031, 0.003, 0.000];
  const TOL = [0.02, 0.02, 0.02, 0.01, 0.005];
  const TRIALS = [4_000, 4_000, 4_000, 4_000, 2_000];
  for (let k = 0; k < RATES.length; k++) {
    it(`at ${RATES[k]} real deposits a day the receiver's best guess is right about ${(100 * REF[k]).toFixed(1)} % of the time (${TRIALS[k]} trials, tolerance ${(100 * TOL[k]).toFixed(1)} points)`, async () => {
      const c = await runCell(`passive-r${RATES[k]}`, 10 + k, RATES[k], 0, TRIALS[k]);
      expect(c.mismatch).toBe(0);
      expect(c.censored).toBeLessThan(10);
      if (!SHIPPED) return;
      expect(Math.abs(c.hit - REF[k])).toBeLessThan(TOL[k]);
      // the receiver's rule is the exact one for this wallet: its mean confidence equals its hit rate (within 2 points)
      expect(Math.abs(c.meanMaxPosterior - c.hit)).toBeLessThan(0.02);
    }, 600_000);
  }
});

describe('adversarial receiver: the receiver that deposits itself (a steady flood of 99 deposits per real one)', () => {
  // reference (simulation, sim1b.py "fixed7d.k40.steady-m99", 2026-11-10, two seeds pooled). A larger count does not
  // help here: the receiver's own deposits fill any count, what is left is the secret time
  const REF = [0.117, 0.046, 0.016, 0.001, 0.000];
  const TOL = [0.025, 0.02, 0.015, 0.01, 0.02];
  // one world holds 100 deposits per real one over 14 days and more: fewer trials where that is 164,000 and 1,420,000.
  // 3,000 at 3.58 a day: the first 1,500 trials of the default seed are a low stretch (2.3 % where the receiver's own
  // model says 4.4 %; 6,000 trials of the same seed give 3.8 %, two other seeds 4.2 and 4.3 %; logs of 2026-11-10)
  const TRIALS = [1_500, 3_000, 1_500, 600, 60];
  const WAIT_TOL = [0.25, 0.25, 0.25, 0.3, 0.8];
  for (let k = 0; k < RATES.length; k++) {
    it(`at ${RATES[k]} real deposits a day it stays at about ${(100 * REF[k]).toFixed(1)} %: its deposits fill the count, the secret time does not move (${TRIALS[k]} trials, tolerance ${(100 * TOL[k]).toFixed(1)} points)`, async () => {
      const c = await runCell(`flood99-r${RATES[k]}`, 20 + k, RATES[k], 99, TRIALS[k]);
      expect(c.mismatch).toBe(0);
      expect(c.censored).toBe(0);
      // under the flood the count is filled within hours: what is left is the time alone, half the range on average
      expect(Math.abs(c.waitMeanDays - 3.5)).toBeLessThan(WAIT_TOL[k]);
      if (!SHIPPED) return;
      expect(Math.abs(c.hit - REF[k])).toBeLessThan(TOL[k]);
    }, 1_800_000);
  }
});

describe('adversarial receiver: counting back from a fixed threshold', () => {
  it('the receiver that counts back 40 (or any fixed number of) deposits from the payment finds the payer no more often than chance among 40: the count is a secret draw (1.43 a day, 3,000 trials)', () => {
    const rnd = prng(SEED + 31);
    const hitsAt = new Array(HOLD_COUNT_MAX + 1).fill(0);
    let n = 0, countEnded = 0;
    for (let t = 0; t < 3_000; t++) {
      const w = makeWorld(rnd, RATES[0], 0);
      const x = sha256(new TextEncoder().encode(`countback:${t}`));
      const J = releaseRow(w, x);
      if (J < 0) continue;
      n++;
      const nJ = countBefore(w.times, w.phase + J * E);
      const nJm = countBefore(w.times, w.phase + (J - 1) * E);
      // "the payment left when its K-th follower landed": the K-th leaf before the newest one below the row, when a
      // deposit landed in the row's own epoch (else the count did not end the hold and the attacker has no guess)
      if (nJ > nJm) { countEnded++; for (let K = 1; K <= HOLD_COUNT_MAX; K++) if (nJ - 1 - K === w.v) hitsAt[K]++; }
    }
    const best = Math.max(...hitsAt) / n;
    const atMax = hitsAt[HOLD_COUNT_MAX] / n;
    results['count-back-r1.4286'] = { trials: n, seed: SEED + 31, bestFixedK: best, atMax, countMax: HOLD_COUNT_MAX, countEndedShare: countEnded / n, byK: hitsAt.slice(1).map((h: number) => h / n) };
    console.log(`[hold adversary] count-back at 1.43 a day: best fixed K ${(100 * best).toFixed(1)} %, K = ${HOLD_COUNT_MAX} ${(100 * atMax).toFixed(1)} %, a deposit landed in the row's epoch in ${(100 * countEnded / n).toFixed(1)} % of payments, n ${n}`);
    if (OUT) writeFileSync(OUT, JSON.stringify(results, null, 1));
    expect(n).toBeGreaterThan(2_900);
    // a fixed public threshold would give this attacker every payment the count releases (most of them at this
    // traffic); with the secret draw each K gets about one payment in 40 of those: under 5 % for every K
    expect(best).toBeLessThan(SHIPPED ? 0.05 : 0.08);
    expect(atMax).toBeLessThan(SHIPPED ? 0.05 : 0.08);
    // and the attack had its chance: at this traffic the count, not the time, ends most holds
    expect(countEnded / n).toBeGreaterThan(0.5);
  }, 600_000);
});

describe('adversarial receiver: reading the send time', () => {
  it('the payment leaves at the first row at which both conditions hold, never one row sooner, and that row tells the receiver no more than its model already uses (6,000 payments, three traffic levels)', () => {
    const rnd = prng(SEED + 41);
    let n = 0, early = 0, late = 0, byCount = 0, byTime = 0;
    for (let t = 0; t < 6_000; t++) {
      const w = makeWorld(rnd, RATES[t % 3], t % 2 ? 3 : 0);
      const x = sha256(new TextEncoder().encode(`sendtime:${t}`));
      const J = releaseRow(w, x);
      if (J < 0) continue;
      n++;
      // the closed form, from the draws themselves: the k-th leaf after the payer's and the secret second
      const d = holdDetail({ key: KEY, amount: AMOUNT, params: DEFAULT_POOL_PARAMS, row: rowAt(w, J), pool: w.pool, own: { deposits: [{ x, leaf: 'l', g: 0, idx: w.v, time: 0 }], pending: [], addresses: ['payer'] } }).deposits[0].draw;
      const Tk = w.times[w.v + d.k];
      const TJ = w.phase + J * E;
      const TJm = TJ - E;
      // row J holds the k-th follower (it landed before T_J) and its whole second is at or past the secret second
      if (!(Tk < TJ && Math.floor(TJ) >= d.waitSeconds)) early++;
      // row J - 1 did not: one of the two was missing there
      if (J > 0 && Tk < TJm && Math.floor(TJm) >= d.waitSeconds) late++;
      if (Tk >= TJm) byCount++; else byTime++;
    }
    results['send-time'] = { trials: n, seed: SEED + 41, beforeBoth: early, laterThanFirst: late, endedByCount: byCount, endedByTime: byTime };
    console.log(`[hold adversary] send time: ${n} payments, ${early} left before both conditions, ${late} left later than the first row allowed, ended by the count ${byCount}, by the time ${byTime}`);
    if (OUT) writeFileSync(OUT, JSON.stringify(results, null, 1));
    expect(n).toBeGreaterThan(5_900);
    expect(early).toBe(0);
    expect(late).toBe(0);
    expect(byCount).toBeGreaterThan(500);
    expect(byTime).toBeGreaterThan(500);
  }, 600_000);
});

describe('adversarial receiver: the request time (D45) and the scope of the hold (Q1)', () => {
  it('a payer who adds money after being asked: with the request rule the payment never leaves by waiting; without it the receiver who knows when it asked finds the payer almost always (1.43 a day, 1,500 trials)', () => {
    const rnd = prng(SEED + 51);
    let n = 0, hits = 0, leftUnderRule = 0;
    for (let t = 0; t < 1_500; t++) {
      // the receiver asked `delay` seconds before the payer's deposit (lognormal, median 180 s, sigma 1: the simulation's)
      const delay = Math.exp(Math.log(180) + Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd()));
      const w = makeWorld(rnd, RATES[0], 0);
      const x = sha256(new TextEncoder().encode(`request:${t}`));
      // the shipped rule: the wallet saw the request `delay` seconds before its deposit landed
      if (releaseRow(w, x, { requestSeenAt: -delay }) >= 0) leftUnderRule++;
      // the other answer of Q2: held like any deposit, the payment leaves; the receiver weighs each deposit by how
      // soon after its request it came
      const J = releaseRow(w, x, { requestSeenAt: -delay, afterRequest: 'as-any-deposit' });
      if (J < 0) continue;
      n++;
      const a = receiver(w, J, rnd, (i) => {
        const since = w.times[i] + delay;
        return since > 0 ? Math.exp(-((Math.log(since) - Math.log(180)) ** 2) / 2) / since : 0;
      });
      if (a.guess === w.v) hits++;
    }
    results['request-r1.4286'] = { trials: n, seed: SEED + 51, hitWithoutRule: hits / n, releasedUnderRule: leftUnderRule };
    console.log(`[hold adversary] request time at 1.43 a day: without the rule the receiver is right ${(100 * hits / n).toFixed(1)} % (n ${n}); with the rule ${leftUnderRule} payments left`);
    if (OUT) writeFileSync(OUT, JSON.stringify(results, null, 1));
    // reference (simulation 4.7, request time known, passive): 99.6 % at 1.43 a day
    expect(hits / n).toBeGreaterThan(0.97);
    expect(leftUnderRule).toBe(0);
  }, 600_000);

  it('a user who adds money and pays at once from OLDER money: under the per-note scope the newest deposit before the payment is the payer almost always; under the balance scope it is not (1.43 a day, 1,500 trials)', () => {
    const rnd = prng(SEED + 61);
    let n = 0, notesHits = 0, balHits = 0, nb = 0;
    for (let t = 0; t < 1_500; t++) {
      const w = makeWorld(rnd, RATES[0], 0);
      const x = sha256(new TextEncoder().encode(`scope:${t}`));
      // per-note scope: the payment spends old money whose hold is long over (no origin in play): it leaves at the
      // first row that holds the user's new deposit
      const own = { deposits: [{ x, leaf: 'new', g: 0, idx: w.v, time: 0 }], pending: [], addresses: ['payer'] };
      const ready = (j: number, scope: 'balance' | 'notes') => holdStatus({ key: KEY, amount: AMOUNT, params: DEFAULT_POOL_PARAMS, row: rowAt(w, j), pool: w.pool, own, scope, origins: new Set<string>() }).state === 'ready';
      expect(ready(0, 'notes')).toBe(true);
      n++;
      // the receiver's simplest guess: the newest real deposit below the payment's row
      if (countBefore(w.times, w.phase) - 1 === w.v) notesHits++;
      // balance scope: the same payment waits out the new deposit's hold; the receiver uses its full model
      const J = releaseRow(w, x);
      if (J < 0) continue;
      expect(ready(J, 'balance')).toBe(true);
      if (J > 0) expect(ready(J - 1, 'balance')).toBe(false);
      nb++;
      if (receiver(w, J, rnd).guess === w.v) balHits++;
    }
    results['scope-r1.4286'] = { trials: n, seed: SEED + 61, hitPerNoteScope: notesHits / n, hitBalanceScope: balHits / nb };
    console.log(`[hold adversary] top-up then pay from older money at 1.43 a day: per-note scope ${(100 * notesHits / n).toFixed(1)} %, balance scope ${(100 * balHits / nb).toFixed(1)} % (n ${n})`);
    if (OUT) writeFileSync(OUT, JSON.stringify(results, null, 1));
    expect(notesHits / n).toBeGreaterThan(0.97);
    // (the balance scope's figure is the passive one at this traffic: reference 4.9 %)
    if (SHIPPED) expect(Math.abs(balHits / nb - 0.049)).toBeLessThan(0.02);
  }, 600_000);
});
