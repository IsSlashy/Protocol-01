// A year of a merchant with many subscribers on a simulated quiet pool (principal goal (d), SUBS
// 5 and 6): the wallet's real scheduler (planSession, planPauseTakeBacks), the receiver guard
// (crowd since the sender's latest mature deposit), the merchant's real draw scheduler
// (nextDraw). Output: exactly what the merchant and its license server see, plus all chain data,
// and the ground truth kept apart for scoring.
import { DEFAULT_PARAMS, SLOTS_PER_DAY as DAY, type SubsParams } from '../params';
import { isLive, planPauseTakeBacks, planSession, spacedFromOthers, spacingTarget, type Plan, type WalletSub } from '../scheduler';
import { nextDraw, type DrawCandidate, type DrawState } from '../draws';

export interface SimControls {
  topUpDelayOff?: boolean;
  createAtAppOpen?: boolean;
  drawAtDue?: boolean;
  guardOff?: boolean;
  /** no long absences (diagnostics: the catch-up after a closure) */
  absenceOff?: boolean;
}

export interface SimConfig {
  seed: number;
  days: number;
  others: number;
  subscribers: number;
  /** subscribers holding two subscriptions of the merchant */
  doubles: number;
  otherDepositEveryDays: number;
  vjsPerDay: number;
  guardThreshold: number;
  controls: SimControls;
}

export const SIM_DEFAULT: SimConfig = {
  seed: 1, days: 365, others: 200, subscribers: 60, doubles: 10, otherDepositEveryDays: 60, vjsPerDay: 20,
  guardThreshold: 20, controls: {},
};

export interface SubView {
  sid: string;
  regSlot: number;
  creations: number[];
  takeBacks: number[];
  controls: number[];
  keyChecks: Array<{ slot: number; ip: string }>;
}

export interface Observed {
  deposits: Array<{ addr: string; slot: number }>;
  vjs: Array<{ slot: number; id: number }>;
  draws: Array<{ slot: number; vjsId: number; cms: string[] }>;
  subs: SubView[];
  /** the creation VJS id of each envelope cm (the merchant knows its envelopes' creations) */
  creationOf: Map<string, number>;
  /** every envelope created: its subscription, due slot and creation landing (the projections of views.ts) */
  envelopes: Array<{ cm: string; sid: string; tDue: number; created: number }>;
}

export interface Truth {
  addrOf: Map<string, string>;
  walletOf: Map<string, string>;
  subOfCm: Map<string, string>;
}

export function rngOf(seed: number): () => number {
  let s = (seed * 2654435761) >>> 0;
  return () => {
    s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0;
    return s / 2 ** 32;
  };
}

const poisson = (rng: () => number, ratePerSlot: number, from: number, to: number): number[] => {
  const out: number[] = [];
  for (let t = from - Math.log(1 - rng()) / ratePerSlot; t < to; t += -Math.log(1 - rng()) / ratePerSlot) out.push(Math.floor(t));
  return out;
};

interface Person {
  addr: string;
  rate: number;
  sessions: number[];
  balance: bigint;
  topUps: number[];
  deposits: number[];
  pendingTopUp: number | null;
  /** the latest event the merchant saw (registration, control, creation, take-back) */
  lastEvent: number;
  /** deposits for other purposes the person wants to make */
  wants: number[];
  /** crowd targets drawn uniformly in [thr, 3 thr] at each own deposit and at each event */
  depTarget: number;
  evtTarget: number;
  lastEventBySub: Map<string, number>;
  subs: Array<{ sched: WalletSub; view: SubView; pauseAt: number[]; resumeAt: number | null; regd: boolean; regAt: number }>;
}

export function simulate(cfg: SimConfig = SIM_DEFAULT, p: SubsParams = DEFAULT_PARAMS): { obs: Observed; truth: Truth } {
  const rng = rngOf(cfg.seed);
  const end = cfg.days * DAY;
  const T = 30 * DAY;
  const P = 100_000_000n;
  const F = 650_000n;
  const obs: Observed = { deposits: [], vjs: [], draws: [], subs: [], creationOf: new Map(), envelopes: [] };
  const truth: Truth = { addrOf: new Map(), walletOf: new Map(), subOfCm: new Map() };
  let vjsId = 0;
  const vjs = (slot: number) => {
    obs.vjs.push({ slot, id: vjsId });
    return vjsId++;
  };
  // other users: deposits and internal VJS
  for (let i = 0; i < cfg.others; i++) {
    for (const s of poisson(rng, 1 / (cfg.otherDepositEveryDays * DAY), 0, end)) obs.deposits.push({ addr: `o${i}`, slot: s });
  }
  for (const s of poisson(rng, cfg.vjsPerDay / DAY, 0, end)) vjs(s);
  // subscribers
  const people: Person[] = [];
  for (let i = 0; i < cfg.subscribers; i++) {
    const rate = [0.2, 1, 3][Math.floor(rng() * 3)];
    let sessions = poisson(rng, rate / DAY, 0, end);
    for (let c = poisson(rng, 1 / (180 * DAY), 0, end)[0]; c !== undefined && c < end && !cfg.controls.absenceOff; c = Infinity) {
      const len = (20 + rng() * 130) * DAY;
      sessions = sessions.filter((s) => s < c || s > c + len);
    }
    const nSubs = i < cfg.doubles ? 2 : 1;
    const per: Person = { addr: `s${i}`, rate, sessions, balance: 0n, topUps: [], deposits: [], pendingTopUp: sessions[0] ?? null, lastEvent: -1, wants: [], depTarget: 0, evtTarget: 0, lastEventBySub: new Map(), subs: [] };
    for (let k = 0; k < nSubs; k++) {
      const sid = `sid${i}.${k}`;
      truth.addrOf.set(sid, per.addr);
      truth.walletOf.set(sid, per.addr);
      const view: SubView = { sid, regSlot: -1, creations: [], takeBacks: [], controls: [], keyChecks: [] };
      for (const s of poisson(rng, 1 / DAY, 0, end)) view.keyChecks.push({ slot: s, ip: `ip${i}` });
      obs.subs.push(view);
      per.subs.push({
        sched: { id: sid, T, P, state: 'ACTIVE', receiptHeld: false, run: 0, anchor: null, nextM: 0, envs: [], waitUntil: null, dry: false },
        view, pauseAt: poisson(rng, 1 / (150 * DAY), 0, end), resumeAt: null, regd: false, regAt: k === 0 ? 0 : Math.floor(rng() * 180 * DAY),
      });
    }
    // other deposits of this person, for payments elsewhere (they count for the guard, not for the subscription)
    for (const s of poisson(rng, 1 / (90 * DAY), 0, end)) if (sessions.length) per.wants.push(nearestSession(sessions, s));
    people.push(per);
  }
  const busy = new Map<string, Set<number>>();
  const notBefore = new Map<string, number>();
  const pending: Array<DrawCandidate & { cm: string }> = [];
  const dst: DrawState = { lastLanding: new Map(), lastDrawEpoch: null };
  const events: Array<{ t: number; kind: 'session' | 'tick'; who?: Person }> = [];
  for (const per of people) for (const s of per.sessions) events.push({ t: s, kind: 'session', who: per });
  for (let t = Math.floor(rng() * 9_000); t < end; t += 9_000) events.push({ t, kind: 'tick' });
  events.sort((a, b) => a.t - b.t);
  const depositsSorted = () => obs.deposits.slice().sort((a, b) => a.slot - b.slot);
  let depCache = depositsSorted();
  const crowdSince = (addr: string, now: number): number => {
    // every own deposit counts for timing, mature or not (a fresh deposit minutes before a landing is a link)
    const own = depCache.filter((d) => d.addr === addr && d.slot <= now);
    if (!own.length) return Infinity;
    const t0 = own[own.length - 1].slot;
    return new Set(depCache.filter((d) => d.slot >= t0 && d.slot <= now && d.addr !== addr).map((d) => d.addr)).size + 1;
  };
  for (const ev of events) {
    const now = ev.t;
    if (ev.kind === 'tick') {
      for (const c of pending) if (cfgDrawAtDue(cfg) && c.drawAt === undefined) c.drawAt = c.tDue;
      const pick = nextDraw(pending, now, dst, rng, p);
      if (pick) {
        const id = vjs(now + 75);
        obs.draws.push({ slot: now + 75, vjsId: id, cms: pick.map((c) => c.cm) });
        for (const c of pick) pending.splice(pending.indexOf(c as never), 1);
      }
      continue;
    }
    const per = ev.who!;
    const thr = cfg.guardThreshold;
    const guardOk = (t: number) => !!cfg.controls.guardOff || crowdSince(per.addr, t) >= Math.max(thr, per.depTarget);
    const draw = () => thr + Math.floor(rng() * (2 * thr + 1));
    // a registration, pause or resume held back by another subscription's event waits for a fresh
    // target (spacingTarget), never past its own deadline (a pause before the next take-back limit)
    const gate = (sid: string, t: number, latest = Infinity): boolean => {
      if (cfg.controls.guardOff) return true;
      const nb = notBefore.get(sid);
      if (nb !== undefined && t < nb && t < latest) return false;
      if (t >= latest || spacedFromOthers(per.lastEventBySub, sid, t, p)) {
        notBefore.delete(sid);
        return true;
      }
      notBefore.set(sid, spacingTarget(t, rng, p, latest));
      return false;
    };
    const event = (sid: string, t: number) => {
      per.lastEvent = t;
      per.evtTarget = draw();
      per.lastEventBySub.set(sid, t);
    };
    // (b) a deposit waits until the crowd since the latest event the merchant saw reaches the threshold
    const eventOk = () =>
      !!cfg.controls.guardOff || per.lastEvent < 0 ||
      new Set(depCache.filter((d) => d.slot >= per.lastEvent && d.slot <= now && d.addr !== per.addr).map((d) => d.addr)).size + 1 >= Math.max(thr, per.evtTarget);
    while (per.wants.length && per.wants[0] <= now && eventOk()) {
      per.wants.shift();
      per.depTarget = draw();
      obs.deposits.push({ addr: per.addr, slot: now });
      depCache = depositsSorted();
    }
    // a top-up the person decided to make: deposit now
    if (per.pendingTopUp !== null && now >= per.pendingTopUp && eventOk()) {
      const k = 3n + BigInt(Math.floor(rng() * 6));
      per.balance += k * (P + F);
      per.topUps.push(now + 750);
      per.depTarget = draw();
      obs.deposits.push({ addr: per.addr, slot: now });
      depCache = depositsSorted();
      per.pendingTopUp = null;
    }
    const mature = per.topUps.some((m) => m <= now) ? per.balance : 0n;
    for (const s of per.subs) {
      if (!s.regd) {
        // (a) the registration is a message the merchant sees: held by the guard like a send
        if (now < s.regAt || !guardOk(now) || !gate(s.sched.id, now)) continue;
        s.regd = true;
        s.sched.receiptHeld = true;
        s.view.regSlot = now;
        event(s.sched.id, now);
      }
      if (!guardOk(now)) continue;
      const nextTb = Math.min(...s.sched.envs.filter((e) => isLive(e) && e.tDue > now + p.M_tb).map((e) => e.tDue - p.M_tb - 1));
      if (s.sched.state === 'ACTIVE' && s.pauseAt.length && s.pauseAt[0] <= now && gate(s.sched.id, now, nextTb)) {
        event(s.sched.id, now + 75);
        s.pauseAt.shift();
        s.view.controls.push(now);
        for (const pl of planPauseTakeBacks(s.sched, now, p)) {
          if (pl.kind !== 'takeBack') continue;
          for (let i = 0; i < pl.envs.length; i += 2) {
            const id = vjs(now + 75);
            void id;
            s.view.takeBacks.push(now + 75);
            for (const e of pl.envs.slice(i, i + 2)) {
              e.state = 'takenBack';
              const idx = pending.findIndex((c) => c.cm === cmOf(s.sched.id, e.run, e.m));
              if (idx >= 0) pending.splice(idx, 1);
              per.balance += P;
            }
          }
        }
        dst.lastLanding.set(s.sched.id, now + 75);
        s.sched.state = 'PAUSED';
        s.resumeAt = now + Math.floor((5 + rng() * 55) * DAY);
      } else if (s.sched.state === 'PAUSED' && s.resumeAt !== null && now >= s.resumeAt && gate(s.sched.id, now)) {
        event(s.sched.id, now);
        s.view.controls.push(now);
        const paidEnd = Math.max(0, ...s.sched.envs.filter((e) => e.state !== 'takenBack').map((e) => e.tDue + T));
        s.sched.state = 'ACTIVE';
        s.sched.run += 1;
        s.sched.nextM = 0;
        s.sched.anchor = paidEnd > now ? paidEnd : null;
        s.resumeAt = null;
      }
    }
    const subs = per.subs.map((s) => s.sched);
    const sessionEnd = now + 9_000;
    const plans: Plan[] = planSession({
      subs, now, sessionEnd, mature, F, topUpMaturedAt: cfg.controls.topUpDelayOff ? null : Math.max(0, ...per.topUps.filter((m) => m <= now)),
      busyEpochs: busy.get(per.addr) ?? busy.set(per.addr, new Set()).get(per.addr)!, lastEventBySub: cfg.controls.guardOff ? undefined : per.lastEventBySub, rng, p: cfg.controls.topUpDelayOff ? { ...p, topUpDelayMax: 0, topUpDelayCap: 0 } : p,
    });
    for (const pl of plans) {
      if (pl.kind === 'warnDry') {
        if (per.pendingTopUp === null && !per.topUps.some((m) => m > now)) per.pendingTopUp = now + Math.floor(rng() * 20 * DAY);
        continue;
      }
      if (pl.kind === 'restart') {
        const r = per.subs.find((x) => x.sched.id === pl.sub)!;
        if (!guardOk(now) || !gate(r.sched.id, now)) continue;
        event(r.sched.id, now);
        r.view.controls.push(now);
        r.sched.run += 1;
        r.sched.nextM = 0;
        r.sched.anchor = null;
        r.sched.targetAt = null;
        continue;
      }
      if (pl.kind !== 'create') continue;
      const s = per.subs.find((x) => x.sched.id === pl.sub)!;
      const at = cfg.controls.createAtAppOpen ? now : pl.at;
      if (!guardOk(at)) {
        s.sched.nextM -= 1;
        continue;
      }
      const tDue = pl.tDue === 'handoff' ? at : pl.tDue;
      if (pl.tDue === 'handoff') s.sched.anchor = at;
      per.balance -= P + F;
      const landed = at + 75;
      const id = vjs(landed);
      const cm = cmOf(s.sched.id, s.sched.run, pl.m);
      s.sched.envs.push({ run: s.sched.run, m: pl.m, tDue, state: 'landed', receipt: true, handoff: at, tree: 0, openingSent: true });
      s.view.creations.push(landed);
      obs.creationOf.set(cm, id);
      obs.envelopes.push({ cm, sid: s.sched.id, tDue, created: landed });
      truth.subOfCm.set(cm, s.sched.id);
      dst.lastLanding.set(s.sched.id, landed);
      event(s.sched.id, landed);
      pending.push({ cm, sub: s.sched.id, tDue, tree: 0 });
    }
  }
  obs.deposits.sort((a, b) => a.slot - b.slot);
  return { obs, truth };
}

const cfgDrawAtDue = (c: SimConfig) => !!c.controls.drawAtDue;
const cmOf = (sid: string, run: number, m: number) => `${sid}/${run}/${m}`;

function nearestSession(sessions: number[], t: number): number {
  let best = sessions[0];
  for (const s of sessions) if (Math.abs(s - t) < Math.abs(best - t)) best = s;
  return best + 100;
}
