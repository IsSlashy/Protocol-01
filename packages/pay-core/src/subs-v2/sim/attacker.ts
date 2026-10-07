// Attackers on what a merchant and its license server hold (plus all chain data), and on what
// our relayer or a chain observer sees. Each angle outputs one guess per target; scored against
// uniform guessing (bits = log2(rate / baseline)) with a one-sided binomial p-value.
import { SLOTS_PER_DAY as DAY } from '../params';
import type { Observed, SubView, Truth } from './world';

export interface AngleScore {
  angle: string;
  trials: number;
  hits: number;
  baseline: number;
  rate: number;
  bits: number;
  p: number;
}

function lnFact(n: number): number {
  let s = 0;
  for (let i = 2; i <= n; i++) s += Math.log(i);
  return s;
}
/** P(X >= k), X ~ Binomial(n, q) */
export function binomTail(n: number, k: number, q: number): number {
  if (k <= 0) return 1;
  let s = 0;
  const lf = lnFact(n);
  for (let i = k; i <= n; i++) s += Math.exp(lf - lnFact(i) - lnFact(n - i) + i * Math.log(q) + (n - i) * Math.log(1 - q));
  return Math.min(1, s);
}

export function score(angle: string, trials: number, hits: number, baseline: number): AngleScore {
  const rate = trials ? hits / trials : 0;
  return { angle, trials, hits, baseline, rate, bits: rate > 0 ? Math.log2(rate / baseline) : -Infinity, p: binomTail(trials, hits, baseline) };
}

type Votes = Map<string, number>;
const vote = (v: Votes, a: string | undefined, w = 1) => a !== undefined && v.set(a, (v.get(a) ?? 0) + w);
function top(v: Votes, rng: () => number): string | undefined {
  let best: string[] = [];
  let bw = -Infinity;
  for (const [a, w] of v) {
    if (w > bw + 1e-12) {
      bw = w;
      best = [a];
    } else if (Math.abs(w - bw) <= 1e-12) best.push(a);
  }
  return best.length ? best[Math.floor(rng() * best.length)] : undefined;
}

const lastBefore = (obs: Observed, t: number) => {
  let lo = 0;
  let hi = obs.deposits.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (obs.deposits[mid].slot < t) lo = mid + 1;
    else hi = mid;
  }
  return obs.deposits[lo - 1];
};
const firstAfter = (obs: Observed, t: number) => obs.deposits.find((d) => d.slot > t);
const inWindow = (obs: Observed, a: number, b: number) => obs.deposits.filter((d) => d.slot >= a && d.slot < b);

export type Guesser = (s: SubView, obs: Observed, rng: () => number) => string | undefined;

export const ANGLES: Record<string, Guesser> = {
  /** creation landing vs the last deposit that was mature (5 minutes) before it */
  creationVsMatureDeposit: (s, obs, rng) => {
    const v: Votes = new Map();
    for (const c of s.creations) vote(v, lastBefore(obs, c - 750)?.addr);
    return top(v, rng);
  },
  /** the last deposit before any landing (mature or not) */
  creationVsAnyDeposit: (s, obs, rng) => {
    const v: Votes = new Map();
    for (const c of s.creations) vote(v, lastBefore(obs, c)?.addr);
    return top(v, rng);
  },
  /** the first envelope of a run right after registration or a resume */
  runStart: (s, obs, rng) => {
    const v: Votes = new Map();
    for (const t of [s.regSlot, ...s.controls]) vote(v, lastBefore(obs, t)?.addr);
    return top(v, rng);
  },
  /** the take-back burst at a pause: deposits just before and just after it */
  takeBackBurst: (s, obs, rng) => {
    const v: Votes = new Map();
    for (const t of s.takeBacks) {
      vote(v, lastBefore(obs, t)?.addr);
      vote(v, firstAfter(obs, t)?.addr);
    }
    return top(v, rng);
  },
  /** top-up timing: weighted votes for deposits in the 0 to 3 day window before each creation */
  topUpWindow3d: (s, obs, rng) => windowVotes(s, obs, rng, 3 * DAY),
  topUpWindow1d: (s, obs, rng) => windowVotes(s, obs, rng, DAY),
  topUpWindow7d: (s, obs, rng) => windowVotes(s, obs, rng, 7 * DAY),
  topUpWindow14d: (s, obs, rng) => windowVotes(s, obs, rng, 14 * DAY),
  /** recurrence of session times: deposits within 30 minutes of the subscriber's known times */
  sessionRecurrence: (s, obs, rng) => {
    const known = [s.regSlot, ...s.controls, ...s.creations.map((c) => c - 75), ...s.keyChecks.map((k) => k.slot)].sort((a, b) => a - b);
    const near = (t: number) => {
      let lo = 0;
      let hi = known.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (known[mid] < t) lo = mid + 1;
        else hi = mid;
      }
      return [known[lo - 1], known[lo]].some((x) => x !== undefined && Math.abs(x - t) <= 4_500);
    };
    const hit = new Map<string, number>();
    const all = new Map<string, number>();
    for (const d of obs.deposits) {
      all.set(d.addr, (all.get(d.addr) ?? 0) + 1);
      if (near(d.slot)) hit.set(d.addr, (hit.get(d.addr) ?? 0) + 1);
    }
    const v: Votes = new Map();
    for (const [a, h] of hit) v.set(a, h / Math.sqrt(all.get(a)!));
    return top(v, rng);
  },
};

function windowVotes(s: SubView, obs: Observed, rng: () => number, w: number): string | undefined {
  const v: Votes = new Map();
  for (const c of s.creations) {
    const ds = inWindow(obs, c - 750 - w, c - 750);
    const addrs = new Set(ds.map((d) => d.addr));
    for (const a of addrs) vote(v, a, 1 / addrs.size);
  }
  return top(v, rng);
}

/** the merchant links each subscriber to a depositing address */
export function scoreDepositLinks(runs: Array<{ obs: Observed; truth: Truth }>, rng: () => number): AngleScore[] {
  const out: AngleScore[] = [];
  for (const [name, g] of Object.entries(ANGLES)) {
    let trials = 0;
    let hits = 0;
    let base = 0;
    for (const { obs, truth } of runs) {
      const addrs = new Set(obs.deposits.map((d) => d.addr)).size;
      for (const s of obs.subs) {
        trials += 1;
        base += 1 / addrs;
        if (g(s, obs, rng) === truth.addrOf.get(s.sid)) hits += 1;
      }
    }
    out.push(score(name, trials, hits, base / trials));
  }
  return out;
}

/** the merchant links two subscriptions of one wallet from creation and control times (IP excluded) */
export function scoreTwoSubs(runs: Array<{ obs: Observed; truth: Truth }>, rng: () => number, lo = 0, hi = 9_000): AngleScore {
  let trials = 0;
  let hits = 0;
  let base = 0;
  for (const { obs, truth } of runs) {
    const times = (s: SubView) => [...s.creations, ...s.controls, s.regSlot];
    for (const a of obs.subs) {
      if (![...truth.walletOf.values()].filter((w) => w === truth.walletOf.get(a.sid)).length) continue;
      const hasPartner = obs.subs.some((b) => b !== a && truth.walletOf.get(b.sid) === truth.walletOf.get(a.sid));
      if (!hasPartner) continue;
      const v: Votes = new Map();
      for (const b of obs.subs) {
        if (b === a) continue;
        let sc = 0;
        for (const x of times(a)) for (const y of times(b)) if (Math.abs(x - y) >= lo && Math.abs(x - y) <= hi) sc += 1;
        if (sc > 0) v.set(b.sid, sc);
      }
      trials += 1;
      base += 1 / (obs.subs.length - 1);
      const g = top(v, rng) ?? obs.subs[Math.floor(rng() * obs.subs.length)].sid;
      if (g !== a.sid && truth.walletOf.get(g) === truth.walletOf.get(a.sid)) hits += 1;
    }
  }
  return score(`twoSubsOfOneWallet[${lo / 9_000}h,${hi / 9_000}h]`, trials, hits, base / Math.max(1, trials));
}

/** our relayer or a chain observer links a draw to the creation that funded it (monthly periodicity) */
export function scoreDrawToCreation(runs: Array<{ obs: Observed; truth: Truth }>, T: number): AngleScore {
  let trials = 0;
  let hits = 0;
  let base = 0;
  for (const { obs, truth } of runs) {
    const creationIds = new Set(obs.creationOf.values());
    for (const d of obs.draws) {
      const prior = obs.vjs.filter((x) => x.slot < d.slot - 75 && x.id !== d.vjsId);
      if (!prior.length) continue;
      let best = prior[0];
      let bd = Infinity;
      for (const x of prior) {
        for (let k = 0; k <= 3; k++) {
          const dist = Math.abs(d.slot - 75 - (x.slot - 75 + k * T));
          if (dist < bd) {
            bd = dist;
            best = x;
          }
        }
      }
      const subs = new Set(d.cms.map((c) => truth.subOfCm.get(c)));
      const good = [...obs.creationOf.entries()].filter(([cm]) => subs.has(truth.subOfCm.get(cm))).map(([, id]) => id);
      trials += 1;
      base += good.length / prior.length;
      if (creationIds.has(best.id) && good.includes(best.id)) hits += 1;
    }
  }
  return score('drawToCreation', trials, hits, base / Math.max(1, trials));
}
