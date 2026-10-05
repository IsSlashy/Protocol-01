/**
 * Abuse guards of the relayer (founder decision 2026-10-04 point 10). Every
 * guard works WITHOUT the client IP: on the OHTTP and Tor paths the relayer
 * never has one. (a) cheap rejection from local state before any proof
 * verification, RPC call or chain send; (b) one in-flight submission per
 * nullifier, a per-flow transaction limit, global hourly caps, a bounded queue
 * with a circuit breaker, a hard hourly spend cap on the float; (g) counters
 * are aggregate only: no id, no nullifier, no time finer than the hour.
 * Every limit below is a configuration parameter, not a measured figure.
 */
import { toHex } from '../felt';
import { F } from '../constants';
import type { Statement } from '../vjs';

export type CheapReject =
  | 'size' | 'decode' | 'fee' | 'v-out' | 'bounds' | 'era' | 'stale' | 'window' | 'nullifier-pair' | 'nullifier';
export type Shed = 'queue' | 'breaker' | 'hourly' | 'float' | 'discreet-full';

export interface AbuseConfig {
  /** flows running at once */
  maxRunning: number;
  /** flows admitted and waiting for a runner; beyond it new submissions are shed */
  maxQueued: number;
  /** flows (and migrations) started per clock hour, all clients together */
  flowsPerHour: number;
  /** transactions one flow may send: tx A, 46 chunks, 8 fragments, 3 parts, the pool transactions */
  maxTxPerFlow: number;
  /** hard cap of lamports the float may commit per clock hour */
  floatLamportsPerHour: bigint;
  /** lamports reserved against that cap when a flow starts (fees of every transaction of the flow, never refunded) */
  flowCostLamports: bigint;
  /** discreet submissions held for their slot at most */
  maxDiscreetStored: number;
  /** circuit breaker: this many failed flows within windowMs opens it for cooldownMs */
  breaker: { failures: number; windowMs: number; cooldownMs: number };
}

/** Defaults [E]: parameters, set by the operator (WP10 recipe), not measurements. */
export const DEFAULT_ABUSE: AbuseConfig = {
  maxRunning: 4,
  maxQueued: 32,
  flowsPerHour: 600,
  maxTxPerFlow: 1 + 46 + 8 + 3 + 4 + 1, // + 1: the close_per_flow of an abandoned flow (WP10)
  floatLamportsPerHour: 200_000_000n,
  flowCostLamports: 300_000n,
  maxDiscreetStored: 256,
  breaker: { failures: 8, windowMs: 60_000, cooldownMs: 30_000 },
};

/** What the cheap check reads: local state only (the last cached view and the relayer's own sets). */
export interface LocalState {
  era: bigint;
  /** the current slot estimated from the last view, no RPC */
  slot: bigint;
  stageSlots: bigint;
  marginSlots: bigint;
  /** nullifiers known spent (last view) or landed through us */
  known: (nfHex: string) => boolean;
  /** nullifiers of submissions in flight here */
  inFlight: (nfHex: string) => boolean;
  /** pool constants when the relayer knows them (equal or refused) */
  bounds?: { cNote: bigint; vMin: bigint; vExit: bigint; windowSlots: bigint };
}

const LIMIT_40 = 1n << 40n;

/** (a) Cheap rejection: field bounds, freshness, nullifiers. Pure and synchronous; null when it passes. */
export function cheapReject(st: Statement, s: LocalState): CheapReject | null {
  if (st.fee !== F) return 'fee';
  if (st.vOut !== 0n && (st.vOut >= LIMIT_40 || st.vOut % 100_000n !== 0n || (s.bounds && st.vOut < s.bounds.vExit))) return 'v-out';
  if (st.cNote >= LIMIT_40 || st.vMin >= LIMIT_40 || st.vMin > st.cNote || st.a >= LIMIT_40) return 'bounds';
  if (s.bounds && (st.cNote !== s.bounds.cNote || st.vMin !== s.bounds.vMin)) return 'bounds';
  if (st.era !== s.era) return 'era';
  if (st.tHi <= st.tLo || (s.bounds && st.tHi - st.tLo !== s.bounds.windowSlots)) return 'window';
  if (st.tLo > s.slot + 2n || st.tHi < s.slot + s.stageSlots + s.marginSlots) return 'stale';
  const a = toHex(st.nf1);
  const b = toHex(st.nf2);
  if (a === b) return 'nullifier-pair';
  if (s.known(a) || s.known(b) || s.inFlight(a) || s.inFlight(b)) return 'nullifier';
  return null;
}

export interface AbuseCounters {
  received: number;
  rejected: Record<CheapReject, number>;
  shed: Record<Shed, number>;
  flows: { started: number; landed: number; failed: number; txCut: number };
  /** the float committed in the current hour */
  floatCommitted: bigint;
  queued: number;
  running: number;
  maxQueuedSeen: number;
  breakerOpen: boolean;
}

/** Admission control: bounded queue, breaker, hourly caps, float cap. In memory, aggregate only. */
export function createAdmission(cfg: AbuseConfig, now: () => number) {
  let hour = -1;
  let flowsHour = 0;
  let floatHour = 0n;
  let running = 0;
  const queue: (() => Promise<void>)[] = [];
  const failures: number[] = [];
  let openUntil = 0;
  let halfOpenTrial = false;
  const c: AbuseCounters = {
    received: 0,
    rejected: { size: 0, decode: 0, fee: 0, 'v-out': 0, bounds: 0, era: 0, stale: 0, window: 0, 'nullifier-pair': 0, nullifier: 0 },
    shed: { queue: 0, breaker: 0, hourly: 0, float: 0, 'discreet-full': 0 },
    flows: { started: 0, landed: 0, failed: 0, txCut: 0 },
    floatCommitted: 0n, queued: 0, running: 0, maxQueuedSeen: 0, breakerOpen: false,
  };
  const roll = () => {
    const h = Math.floor(now() / 3_600_000);
    if (h !== hour) { hour = h; flowsHour = 0; floatHour = 0n; }
  };
  const breakerState = (): 'closed' | 'open' | 'half-open' => {
    if (openUntil === 0) return 'closed';
    return now() < openUntil ? 'open' : 'half-open';
  };

  function pump() {
    while (running < cfg.maxRunning && queue.length) {
      const job = queue.shift()!;
      running++;
      c.queued = queue.length; c.running = running;
      void job().finally(() => { running--; c.running = running; pump(); });
    }
  }

  return {
    counters: (): AbuseCounters => (roll(), { ...c, rejected: { ...c.rejected }, shed: { ...c.shed }, flows: { ...c.flows }, floatCommitted: floatHour, breakerOpen: breakerState() === 'open' }),
    received() { c.received++; },
    rejected(r: CheapReject) { c.rejected[r]++; },
    shed(s: Shed) { c.shed[s]++; },
    /**
     * Admit one job (proof verification, then the flow) that passed the cheap checks into the bounded queue:
     * returns null and queues it, or the reason it is shed. Nothing is spent here.
     */
    admit(job: () => Promise<void>): Shed | null {
      const b = breakerState();
      if (b === 'open' || (b === 'half-open' && halfOpenTrial)) { c.shed.breaker++; return 'breaker'; }
      if (queue.length >= cfg.maxQueued) { c.shed.queue++; return 'queue'; }
      if (b === 'half-open') halfOpenTrial = true;
      queue.push(job);
      c.queued = queue.length; c.maxQueuedSeen = Math.max(c.maxQueuedSeen, queue.length);
      pump();
      return null;
    },
    /**
     * Commit the hourly caps and the float for one flow whose proof verified, before any transaction is sent:
     * null when it may start, or the reason it is shed (no fee is ever spent on a shed flow).
     */
    commit(cost: bigint = cfg.flowCostLamports): Shed | null {
      roll();
      if (flowsHour + 1 > cfg.flowsPerHour) { c.shed.hourly++; return 'hourly'; }
      if (floatHour + cost > cfg.floatLamportsPerHour) { c.shed.float++; return 'float'; }
      flowsHour++; floatHour += cost; c.flows.started++;
      return null;
    },
    /** a flow's outcome feeds the breaker */
    outcome(ok: boolean, txCut = false) {
      if (txCut) c.flows.txCut++;
      if (ok) {
        c.flows.landed++;
        if (openUntil !== 0) { openUntil = 0; halfOpenTrial = false; failures.length = 0; }
        return;
      }
      c.flows.failed++;
      const t = now();
      failures.push(t);
      while (failures.length && failures[0] < t - cfg.breaker.windowMs) failures.shift();
      if (breakerState() === 'half-open' || failures.length >= cfg.breaker.failures) {
        openUntil = t + cfg.breaker.cooldownMs; halfOpenTrial = false; failures.length = 0;
      }
    },
  };
}

export type Admission = ReturnType<typeof createAdmission>;
