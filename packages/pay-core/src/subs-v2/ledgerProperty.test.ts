// M22 (SUBS 12.5): the ledger invariants as property tests of the license server's ledger driven
// by the wallet's scheduler and a chain model, over random sessions, closures, dry balances,
// pauses, stops, resumes, restarts, tokens and a server sync lag. Grid: three prices, H of 1, 3
// and 6, 0.2, 1 and 3 sessions a day. Positive controls: the env-03 mutants turn a check red (S13: ledger.test.ts).
import { describe, expect, it } from 'vitest';
import { DEFAULT_PARAMS, SLOTS_PER_DAY as DAY, type SubsParams } from './params';
import { SubLedger, type LedgerControls } from './ledger';
import { planPauseTakeBacks, planSession, type WalletEnv, type WalletSub } from './scheduler';
import { nextDraw, type DrawCandidate, type DrawState } from './draws';
import { rngOf } from './sim/world';

const F = 650_000n;
const T = 30 * DAY;
const G_c = 9_000;
const TTL = 9_000;
const STEP = 9_000;

export interface LedgerRun {
  P: bigint; H: number; rate: number; years: number; seed: number; lag: number;
  ctl?: LedgerControls;
  /** chain without the take-back time check (t_hi < t_due) */
  tbAfterDue?: boolean;
  /** chain without the draw time check (t_lo >= t_due) */
  drawBeforeDue?: boolean;
}

interface Env { cm: string; tDue: number; w: WalletEnv; chain: 'live' | 'tb' | 'drawn'; spent?: number }

export function simulateLedger(c: LedgerRun): { violations: string[]; draws: number; sessions: number } {
  const rng = rngOf(c.seed);
  const p: SubsParams = { ...DEFAULT_PARAMS, H: c.H };
  const pm: SubsParams = c.drawBeforeDue ? { ...p, drawMin: -2 * DAY, drawMax: 0 } : p;
  const L = new SubLedger({ T, G_c, R_ret: 365 * DAY }, c.ctl ?? {});
  const end = Math.floor(c.years * 365 * DAY);
  const v: string[] = [];
  const bad = (s: string) => v.length < 20 && v.push(s);
  const closures: Array<[number, number]> = [];
  for (let s = 0; s < end; s += 180 * DAY) {
    const a = s + Math.floor(rng() * 180 * DAY);
    closures.push([a, a + Math.floor((20 + rng() * 130) * DAY)]);
  }
  const sessions: number[] = [];
  for (let t = 1; t < end; ) {
    t += Math.max(1, Math.floor((-Math.log(1 - rng()) / c.rate) * DAY));
    if (!closures.some(([a, b]) => t >= a && t < b)) sessions.push(t);
  }
  const sub: WalletSub = { id: 's', T, P: c.P, state: 'ACTIVE', receiptHeld: true, run: 0, anchor: null, nextM: 0, envs: [], waitUntil: null, dry: false };
  L.register(0);
  let balance = BigInt(c.H + 2) * (c.P + F);
  let topUpAt: number | null = null;
  let matured: number | null = null;
  let resumeAt: number | null = null;
  let ended = false;
  const envs = new Map<string, Env>();
  const byW = new Map<WalletEnv, Env>();
  const pending: DrawCandidate[] = [];
  const st: DrawState = { lastLanding: new Map(), lastDrawEpoch: null };
  const tokens: Array<[number, number]> = [];
  const pauses: Array<[number, number]> = [];
  let draws = 0;
  let si = 0;
  const busy = new Set<number>();
  const takeBack = (e: Env, at: number) => {
    if (e.chain !== 'live') return;
    if (!(at < e.tDue) && !c.tbAfterDue) return; // the chain refuses: t_hi < t_due
    e.chain = 'tb';
    e.spent = at;
    e.w.state = 'takenBack';
    L.spent(e.cm, at);
    const i = pending.findIndex((d) => d.cm === e.cm);
    if (i >= 0) pending.splice(i, 1);
    st.lastLanding.set('s', at);
    balance += c.P;
  };
  for (let now = 0; now < end && !ended; now += STEP) {
    const pick = nextDraw(pending, now, st, rng, pm);
    for (const d of pick ?? []) {
      const e = envs.get(d.cm)!;
      pending.splice(pending.indexOf(d), 1);
      if (e.chain !== 'live') continue;
      if (now + 75 < e.tDue && !c.drawBeforeDue) continue; // the chain refuses: t_lo >= t_due
      e.chain = 'drawn';
      e.spent = now + 75;
      e.w.state = 'drawn';
      L.spent(e.cm, now + 75);
      draws += 1;
    }
    while (si < sessions.length && sessions[si] <= now) {
      const t = sessions[si++];
      L.advance(t - c.lag);
      if (topUpAt !== null && t >= topUpAt) {
        balance += BigInt(c.H + 1) * (c.P + F);
        matured = t + 750;
        topUpAt = null;
      }
      if (sub.state === 'ACTIVE') {
        const exp = L.token(t, TTL);
        if (exp !== null) tokens.push([t, exp]);
        if (rng() < 1 / (c.rate * 120) || rng() < 1 / (c.rate * 720)) {
          const stop = rng() < 0.15;
          try {
            L.pauseOrStop(t, stop);
          } catch {
            continue;
          }
          const tbM = c.tbAfterDue ? { ...p, M_tb: -T } : p;
          for (const pl of planPauseTakeBacks(sub, t, tbM)) if (pl.kind === 'takeBack') for (const w of pl.envs) takeBack(byW.get(w)!, t + 75);
          sub.state = stop ? 'STOPPED' : 'PAUSED';
          pauses.push([t, Infinity]);
          resumeAt = rng() < 0.15 ? t : t + Math.floor((5 + rng() * (stop ? 300 : 55)) * DAY);
        }
      }
      if (sub.state !== 'ACTIVE' && resumeAt !== null && t >= resumeAt) {
        try {
          L.resume(t);
        } catch {
          ended = true;
          break;
        }
        pauses[pauses.length - 1][1] = t;
        const view = L.view();
        Object.assign(sub, { state: 'ACTIVE', run: view.run, anchor: view.anchor, nextM: 0, targetAt: null, dry: false, waitUntil: null });
        resumeAt = null;
      }
      const mature = matured !== null && matured > t ? balance - BigInt(c.H + 1) * (c.P + F) : balance;
      const plans = planSession({ subs: [sub], now: t, sessionEnd: t + 9_000, mature: mature < 0n ? 0n : mature, F, topUpMaturedAt: matured, busyEpochs: busy, rng, p });
      for (const pl of plans) {
        if (pl.kind === 'warnDry') {
          if (topUpAt === null) topUpAt = t + Math.floor(rng() * 20 * DAY);
        } else if (pl.kind === 'restart') {
          try {
            L.restart(t);
            const view = L.view();
            Object.assign(sub, { run: view.run, anchor: view.anchor, nextM: 0, targetAt: null });
          } catch {
            /* the key is still valid: a later session */
          }
        } else if (pl.kind === 'create') {
          const tDue = pl.tDue === 'handoff' ? pl.at : pl.tDue;
          if (pl.tDue === 'handoff') sub.anchor = tDue;
          const cm = `${sub.run}/${pl.m}/${pl.at}`;
          const w: WalletEnv = { run: sub.run, m: pl.m, tDue, state: 'landed', receipt: true, handoff: pl.at, tree: 0, openingSent: true };
          sub.envs.push(w);
          const e: Env = { cm, tDue, w, chain: 'live' };
          envs.set(cm, e);
          byW.set(w, e);
          if (!L.addEnvelope({ run: sub.run, m: pl.m, tDue, cm })) bad(`opening refused ${cm}`);
          L.landed(cm, pl.at + 75);
          pending.push({ cm, sub: 's', tDue, tree: 0 });
          st.lastLanding.set('s', pl.at + 75);
          balance -= c.P + F;
        }
      }
      if (!L.valueHolds()) bad(`I7 at ${t}`);
    }
  }
  L.advance(end + 40 * DAY);
  // I4: placed intervals never overlap
  const iv = [...L.placed].sort((a, b) => a[0] - b[0]);
  if (iv.some((x, i) => i > 0 && x[0] < iv[i - 1][1])) bad('I4 overlap');
  for (const e of envs.values()) {
    const row = L.rows.get(e.cm)!;
    // I1: every draw is a paid month, at or after its due slot
    if (e.chain === 'drawn' && (!row.paid || e.spent! < e.tDue)) bad(`I1 draw ${e.cm}`);
    // I1: a paid month was never taken back
    if (row.paid && e.chain === 'tb') bad(`I1 paid but taken back ${e.cm}`);
    // I2: nothing paid while paused, except one due within M_tb of the pause
    if (row.paid && pauses.some(([a, b]) => e.tDue > a + p.M_tb && e.tDue < b)) bad(`I2 ${e.cm}`);
    // I8: no envelope stuck: taken back, drawn or waiting in its window
    if (e.chain === 'live' && e.tDue + p.drawMax + 2 * DAY < end) bad(`I8 stuck ${e.cm}`);
  }
  // I3: token slots outside the placed time: 0 with a live sync, at most G_c per due slot with a lag
  let free = 0;
  for (const [s, e] of tokens) {
    let covered = 0;
    for (const [a, b] of iv) covered += Math.max(0, Math.min(b, e) - Math.max(a, s));
    free += e - s - Math.min(e - s, covered);
  }
  const allowed = c.lag > 0 ? G_c * envs.size : 0;
  if (free > allowed) bad(`I3 free ${free} > ${allowed}`);
  if (!L.valueHolds()) bad('I7 end');
  return { violations: v, draws, sessions: sessions.length };
}

const PRICES = [10_000_000n, 100_000_000n, 1_000_000_000n];
const grid = (years: number, extra: Partial<LedgerRun> = {}) => {
  const out: LedgerRun[] = [];
  let seed = 1;
  for (const P of PRICES) for (const H of [1, 3, 6]) for (const rate of [0.2, 1, 3]) out.push({ P, H, rate, years, seed: seed++, lag: seed % 2 ? 0 : 3_000, ...extra });
  return out;
};
const YEARS = Number(process.env.SUBS_M22_YEARS ?? 10);

describe('M22 subscription ledger: invariants over the grid (three prices, H 1/3/6, 0.2/1/3 sessions a day)', () => {
  it(`no violation over ${YEARS} simulated years per grid point`, () => {
    let draws = 0;
    for (const r of grid(YEARS)) {
      const o = simulateLedger(r);
      draws += o.draws;
      expect(o.violations, JSON.stringify({ P: String(r.P), H: r.H, rate: r.rate, lag: r.lag })).toEqual([]);
    }
    console.log(`[M22] grid 27 points x ${YEARS} years: ${draws} draws, 0 violations`);
    expect(draws).toBeGreaterThan(27 * YEARS * 6);
  });
  const red = (name: string, extra: Partial<LedgerRun>) =>
    it(`positive control red: ${name}`, () => {
      const hits = grid(2, extra).map((r) => simulateLedger(r).violations.length).filter((n) => n > 0).length;
      console.log(`[M22 control] ${name}: ${hits} of 27 grid points red`);
      expect(hits).toBeGreaterThan(0);
    });
  red('credit at landing (S2a)', { ctl: { creditAtLanding: true } });
  red('pause without the token-time charge (S3)', { ctl: { noTokenCharge: true } });
  red('resume that ignores tokens still valid (S9)', { ctl: { resumeIgnoresTokens: true } });
  red('chain without the take-back time check (S14)', { tbAfterDue: true });
  red('chain without the draw time check (S15)', { drawBeforeDue: true });
  // grace without continuity (S13): the random model never takes back two months in a row inside
  // the sync lag, so its control is the scripted case of ledger.test.ts (S2b / S13), red there
});
