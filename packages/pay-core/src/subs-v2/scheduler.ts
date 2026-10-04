// The wallet's schedule (SPEC-DELTA-SUBSCRIPTIONS 1.4 and 1.6): the horizon of H future
// envelopes, the creation timing rules, the opening message's epoch, the missing-receipt
// take-back, running dry and the top-up delay, the pause take-backs. Pure decisions; the
// orchestration (apps/web/lib/v2subs) executes them.
import type { SubsParams } from './params';

export type Rng = () => number;
export type EnvState = 'created' | 'landed' | 'takenBack' | 'drawn';

export interface WalletEnv {
  run: number;
  m: number;
  tDue: number;
  state: EnvState;
  receipt: boolean;
  handoff: number;
  tree: number;
  openingSent: boolean;
}

export interface WalletSub {
  id: string;
  T: number;
  P: bigint;
  state: 'ACTIVE' | 'PAUSED' | 'STOPPED';
  /** registration (or the run's control) receipt held */
  receiptHeld: boolean;
  run: number;
  /** null: the run begins with an envelope due now */
  anchor: number | null;
  /** the month after the last created envelope of the run */
  nextM: number;
  envs: WalletEnv[];
  /** set after a top-up funds a creation that the balance could not fund: no creation before it */
  waitUntil: number | null;
  dry: boolean;
  /** the next creation waits for this slot (drawn uniformly over creationSpread) */
  targetAt?: number | null;
}

export type Plan =
  | { kind: 'create'; sub: string; m: number; tDue: number | 'handoff'; at: number; openingAt: number | 'after-handoff' }
  | { kind: 'takeBack'; sub: string; envs: WalletEnv[]; at: number; reason: 'missing-receipt' | 'pause' }
  | { kind: 'warnDry'; sub: string; reserveEnd: number | null }
  /** the run lapsed (its next month began with no envelope): a restart message, then a run due now */
  | { kind: 'restart'; sub: string; at: number };

export interface SessionInput {
  subs: WalletSub[];
  now: number;
  sessionEnd: number;
  /** spendable (mature) balance, lamports */
  mature: bigint;
  F: bigint;
  /** slot at which the last top-up matured, if any since the sub went dry */
  topUpMaturedAt: number | null;
  /** epochs already used by this wallet: creations, and messages to any license server */
  busyEpochs: Set<number>;
  /** the latest merchant-visible event per subscription (spacing across subscriptions) */
  lastEventBySub?: Map<string, number>;
  rng: Rng;
  p: SubsParams;
}

/** may subscription `sub` show an event at `t`? no other subscription's event within subsSpacing */
export function spacedFromOthers(last: Map<string, number> | undefined, sub: string, t: number, p: SubsParams): boolean {
  if (!last) return true;
  for (const [o, x] of last) if (o !== sub && Math.abs(t - x) < p.subsSpacing) return false;
  return true;
}

/** the target of an event held back by spacing: uniform over [subsSpacing, subsSpacing +
 *  spacingSpread] from now, never after `latest`. "The next session after the other one" puts two
 *  subscriptions of one wallet a session apart for their merchants (measured: twoSubsOfOneWallet[24h,72h]) */
export function spacingTarget(now: number, rng: Rng, p: SubsParams, latest = Infinity): number {
  return Math.min(latest, now + p.subsSpacing + Math.floor(rng() * (p.spacingSpread + 1)));
}

export const epochOf = (slot: number, E: number): number => Math.floor(slot / E);
export const isLive = (e: WalletEnv): boolean => e.state === 'created' || e.state === 'landed';

export function futureEnvs(s: WalletSub, now: number, p: SubsParams): WalletEnv[] {
  return s.envs.filter((e) => e.run === s.run && isLive(e) && e.tDue > now + p.M_tb);
}

/** the end of the last month set aside (the reserve end) */
export function reserveEnd(s: WalletSub): number | null {
  const live = s.envs.filter((e) => e.run === s.run && e.state !== 'takenBack');
  return live.length ? Math.max(...live.map((e) => e.tDue)) + s.T : null;
}

function pickSlot(now: number, end: number, busy: Set<number>, E: number, rng: Rng): number | null {
  for (let i = 0; i < 16; i++) {
    const at = now + Math.floor(rng() * Math.max(1, end - now));
    if (!busy.has(epochOf(at, E))) return at;
  }
  return null;
}

export function planSession(i: SessionInput): Plan[] {
  const { now, sessionEnd, p, rng } = i;
  const plans: Plan[] = [];
  let balance = i.mature;
  // missing-receipt take-backs first (I8): a day before t_due, while a take-back can still land
  for (const s of i.subs) {
    const late = s.envs.filter((e) => isLive(e) && !e.receipt && now >= e.tDue - p.receiptDeadline && e.tDue - now > 3 * p.E);
    if (late.length) plans.push({ kind: 'takeBack', sub: s.id, envs: late, at: now, reason: 'missing-receipt' });
  }
  // at most one creation per session for the whole wallet unless the next is due within 3 days:
  // two subscriptions' creations in one session would sit minutes apart for their merchant
  let createdThisSession = 0;
  for (const s of i.subs) {
    if (s.state !== 'ACTIVE' || !s.receiptHeld) continue;
    // with a creation spread, the next month may be created AHEAD, at a target drawn before the
    // horizon would drop below H: the horizon stays H after every session (S2), H + 1 meanwhile
    const ahead = (): boolean => p.creationSpread > 0 && s.anchor !== null && futureEnvs(s, now, p).length === p.H;
    while (futureEnvs(s, now, p).length < p.H || (s.anchor === null && s.nextM === 0) || ahead()) {
      const short = futureEnvs(s, now, p).length < p.H;
      const tDue: number | 'handoff' = s.anchor === null && s.nextM === 0 ? 'handoff' : (s.anchor ?? 0) + s.nextM * s.T;
      if (s.anchor === null && s.nextM > 0) break; // wait for the first envelope's landing to anchor the run
      // the next month began with no envelope: the run lapsed and restarts (1.6), never an envelope due in the past
      if (tDue !== 'handoff' && tDue <= now) {
        plans.push({ kind: 'restart', sub: s.id, at: now });
        break;
      }
      // too late to land before its due slot: the month lapses, the restart follows at a later session
      if (tDue !== 'handoff' && tDue <= now + 2 * p.W) break;
      const soon = tDue === 'handoff' || tDue - now < p.soonSlots;
      // a creation held back by another subscription's event draws a fresh target over the spread
      // instead of taking the next session: "the next session after the other one" would put the two
      // subscriptions a session apart for their merchants (measured: twoSubsOfOneWallet[24h,72h])
      const redraw = (): void => {
        if (tDue === 'handoff') s.targetAt = spacingTarget(now, rng, p);
        else if (soon) s.targetAt = spacingTarget(now, rng, p, tDue - 2 * p.W);
        else if (!soon && p.creationSpread > 0) s.targetAt = now + 1 + Math.floor(rng() * (Math.max(0, Math.min(p.creationSpread, (tDue as number) - now - p.soonSlots)) + 1));
      };
      // an envelope due soon (or a run's first) held back by spacing waits for its own target
      if (soon && s.targetAt != null && now < s.targetAt) break;
      if (createdThisSession >= 1 && !soon) {
        // a short horizon refills at the next session (S2); a creation ahead draws a fresh target
        if (!short) redraw();
        break;
      }
      // a creation not due soon waits for a target drawn uniformly over the creationSpread BEFORE
      // the moment the horizon would drop below H (tDue - H T - M_tb): its time then follows neither
      // the wallet's sessions, deposits nor its other subscriptions (measured: topUpWindow14d in the
      // adversarial receiver test), and the horizon never drops below H at a session (S2). A
      // horizon already short (the app was closed) refills at this session, as SUBS 1.4 says.
      if (!soon && p.creationSpread > 0) {
        if (s.targetAt == null && !short) s.targetAt = (tDue as number) - p.H * s.T - p.M_tb - Math.floor(rng() * (p.creationSpread + 1));
        if (s.targetAt != null && now < s.targetAt) break;
      }
      if (balance < s.P + i.F) {
        if (!s.dry) {
          s.dry = true;
          plans.push({ kind: 'warnDry', sub: s.id, reserveEnd: reserveEnd(s) });
        }
        break;
      }
      if (s.dry) {
        // a top-up matured: wait a uniform delay in [0, 3 days] from its maturity
        if (s.waitUntil === null) {
          const from = i.topUpMaturedAt ?? now;
          const slack = tDue === 'handoff' ? 0 : tDue - p.soonSlots - from;
          const D = Math.min(p.topUpDelayCap, Math.max(p.topUpDelayMax, slack));
          s.waitUntil = from + Math.floor(rng() * (D + 1));
        }
        if (now < s.waitUntil) break;
        s.dry = false;
        s.waitUntil = null;
      }
      const at = pickSlot(now, sessionEnd, i.busyEpochs, p.E, rng);
      if (at === null) break;
      if (!spacedFromOthers(i.lastEventBySub, s.id, at, p)) {
        redraw();
        break;
      }
      i.lastEventBySub?.set(s.id, at);
      i.busyEpochs.add(epochOf(at, p.E));
      let openingAt: number | 'after-handoff' = 'after-handoff';
      if (!soon) {
        const o = pickSlot(now, sessionEnd, new Set([...i.busyEpochs]), p.E, rng);
        if (o === null) {
          i.busyEpochs.delete(epochOf(at, p.E));
          break;
        }
        openingAt = o;
        i.busyEpochs.add(epochOf(o, p.E));
      }
      plans.push({ kind: 'create', sub: s.id, m: s.nextM, tDue, at, openingAt });
      balance -= s.P + i.F;
      s.nextM += 1;
      createdThisSession += 1;
      s.targetAt = null;
      if (tDue === 'handoff') break; // the next ones wait for the anchor
    }
  }
  return plans;
}

/** pause or stop: every envelope due more than M_tb ahead is taken back at once */
export function planPauseTakeBacks(s: WalletSub, now: number, p: SubsParams): Plan[] {
  const envs = s.envs.filter((e) => isLive(e) && e.tDue > now + p.M_tb);
  return envs.length ? [{ kind: 'takeBack', sub: s.id, envs, at: now, reason: 'pause' }] : [];
}
