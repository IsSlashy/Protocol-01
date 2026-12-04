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
import { F, KAPPA } from '../constants';
import type { Statement } from '../vjs';
import type { KeyValueStore } from '../vault';

export type CheapReject =
  | 'size' | 'decode' | 'fee' | 'v-out' | 'bounds' | 'era' | 'stale' | 'window' | 'nullifier-pair' | 'nullifier';
export type Shed = 'queue' | 'breaker' | 'hourly' | 'float' | 'discreet-full' | 'budget' | 'loss';

/**
 * One fixed budget for the relayer key (founder 2026-10-05 ~21:30, "16 SOL soit le seul budget"): a flow starts only
 * when the key's worth covers every running flow plus this one above the floor, else it waits for a running flow to
 * give its buffer rent back. Worth = balance + the rent locked in the key's own open buffers (it comes back).
 */
export interface BudgetConfig {
  /** the relayer key's balance, read at `confirmed` */
  balance: () => Promise<bigint>;
  /** rent now locked in this relayer's own open buffers (tx A landed, buffer not yet closed); it comes back */
  lockedRent: () => bigint;
  /** what one flow may need at most: buffer rent + every transaction fee of the flow */
  perFlowLamports: bigint;
  /** lamports that stay free after every running flow's need is reserved */
  floorLamports: bigint;
  /**
   * the lifetime loss bound: a flow starts only when the key's worth ON CHAIN, less the fees of every flow this
   * instance runs and of this one, stays at or above it; 0 or unset = off (createService callers; the operator entry
   * points set it through budgetFromEnv, on by default). It holds across restarts and instances because it is read
   * from the chain each time, not kept in memory (verify:wp10b v06-restart-repro).
   */
  stopLossWorthLamports?: bigint;
  /**
   * the key's worth as the chain sees it: its balance plus the rent of EVERY open per-flow buffer of the key, whichever
   * instance holds it (it comes back); the stop-loss reads it. Unset: balance() + lockedRent(). A read error stops.
   */
  chainWorth?: () => Promise<bigint>;
  /** a flow waits at most this long for the budget (default 60 s), and never past its statement's window */
  maxWaitMs?: number;
  /** wait between two balance reads (default 1 s) */
  pollMs?: number;
  /** real-time wait (tests inject a clock) */
  wait?: (ms: number) => Promise<void>;
}

export interface AbuseConfig {
  /** flows running at once */
  maxRunning: number;
  /** flows admitted and waiting for a runner; beyond it new submissions are shed */
  maxQueued: number;
  /** flows (and migrations) started per clock hour, all clients together */
  flowsPerHour: number;
  /**
   * transactions one flow may send: tx A, 61 chunks, 16 fragments, 4 parts, the aggregation, the pool transactions (1 to
   * 3 stage writes, then vp_vjs), and one kept back for the close of an abandoned flow
   */
  maxTxPerFlow: number;
  /** hard cap of lamports the float may commit per clock hour */
  floatLamportsPerHour: bigint;
  /**
   * lamports reserved against that cap when a flow starts, counted in the budget and the stop-loss: the signature fees
   * of one clean flow (never refunded); the rent a flow fronts is counted apart (service.ts perFlowLamports)
   */
  flowCostLamports: bigint;
  /** discreet submissions held for their slot at most */
  maxDiscreetStored: number;
  /** circuit breaker: this many failed flows within windowMs opens it for cooldownMs */
  breaker: { failures: number; windowMs: number; cooldownMs: number };
  /**
   * daily net-loss cap (founder 2026-10-05 ~21:30): the fees of failed flows, net of what landed flows earned over
   * their own fees, may not pass this per clock day; past it new flows are shed as 'loss' with nothing sent
   */
  lossLamportsPerDay: bigint;
  /** what one landed flow pays the relayer key on chain: F - 2 kappa (the treasury share is 0 at launch) */
  flowEarnLamports: bigint;
  /**
   * run2 relayer review (2026-11-09): the most priority fee the pool transactions of one flow may cost (lamports). The
   * fee per pool transaction is ceil(P_CULIM x P_CUPRICE / 1,000,000), both read from the config; P_CUPRICE has no bound
   * on chain. A flow is refused before any transaction when one pool transaction would cost more, and the runner cuts
   * a flow rather than pass it. Default MAX_POOL_PRIORITY_FEE_LAMPORTS.
   */
  maxPriorityFeeLamports: bigint;
}

/** the one budget injected in the relayer key (founder 2026-10-05 ~21:30: "16 sol soit le seul budget") */
export const DEFAULT_BUDGET_LAMPORTS = 16_000_000_000n;
/** what the key may lose over its whole life before nothing starts any more: a parameter, not a measurement */
export const DEFAULT_MAX_LOSS_LAMPORTS = 1_000_000_000n;

/**
 * The operator's fixed budget from the environment, the stop-loss ON by default: P01_V2_STOP_LOSS_LAMPORTS when set
 * (it must be above 0), else P01_V2_BUDGET_LAMPORTS (default 16 SOL) minus P01_V2_MAX_LOSS_LAMPORTS (default 1 SOL).
 * A key funded below the stop-loss runs nothing: set the budget to what was injected.
 */
export function budgetFromEnv(env: Record<string, string | undefined>): { floorLamports?: bigint; stopLossWorthLamports: bigint; maxWaitMs?: number } {
  const big = (k: string) => { const v = env[k]?.trim(); return v ? BigInt(v) : undefined; };
  const explicit = big('P01_V2_STOP_LOSS_LAMPORTS');
  if (explicit !== undefined && explicit <= 0n) throw new Error('P01_V2_STOP_LOSS_LAMPORTS must be above 0 (the stop-loss cannot be turned off)');
  const budget = big('P01_V2_BUDGET_LAMPORTS') ?? DEFAULT_BUDGET_LAMPORTS;
  const maxLoss = big('P01_V2_MAX_LOSS_LAMPORTS') ?? DEFAULT_MAX_LOSS_LAMPORTS;
  const stop = explicit ?? budget - maxLoss;
  if (stop <= 0n) throw new Error('P01_V2_MAX_LOSS_LAMPORTS must be below P01_V2_BUDGET_LAMPORTS');
  const wait = env.P01_V2_BUDGET_WAIT_MS?.trim();
  return { floorLamports: big('P01_V2_FLOOR_LAMPORTS'), stopLossWorthLamports: stop, maxWaitMs: wait ? Number(wait) : undefined };
}

/** D29 (founder 2026-11-08): the fees the guards count per flow, 86 signatures at 5,000 lamports */
export const FLOW_COST_LAMPORTS = 430_000n;
/**
 * run2 relayer review (2026-11-09), the ceiling on the priority fee of one flow's pool transactions: what a landed flow
 * earns less the fees the guards count for it, (F - 2 kappa) - FLOW_COST_LAMPORTS = 649,062 - 430,000 = 219,062 lamports
 * [D] from F 650,000 (D25), kappa 469 and D29. Up to it a flow whose signatures stay within D29's count still nets at
 * or above zero; above it every flow would run at a loss, so none starts. At P_CULIM 1,400,000 this is a P_CUPRICE of
 * 156,472 micro-lamports per CU at most [D: floor(219,062 x 1,000,000 / 1,400,000)]. A choice of this lane, put to the
 * founder (reports/run2-relayer.md); the operator can set another (P01_V2_MAX_PRIORITY_FEE_LAMPORTS).
 */
export const MAX_POOL_PRIORITY_FEE_LAMPORTS = F - 2n * KAPPA - FLOW_COST_LAMPORTS;

/** Defaults [E]: parameters, set by the operator (WP10 recipe), not measurements. */
export const DEFAULT_ABUSE: AbuseConfig = {
  maxRunning: 4,
  maxQueued: 32,
  flowsPerHour: 600,
  // D28 (founder 2026-11-08): at most 88 = tx A 1 + chunks 61 + fragments 16 + parts 4 + the aggregation 1 (D12, lane
  // ext4-2) + the pool transactions 4 (at most 3 stage writes: the largest stage payload is 2,200 bytes, two nullifier
  // witnesses with all 26 siblings, in writes of STAGE_WRITE_BYTES 900; then vp_vjs) + 1 kept for the close of an
  // abandoned flow (WP10). Pinned against the constants in test/relayerCosts.test.ts.
  maxTxPerFlow: 1 + 61 + 16 + 4 + 1 + 4 + 1,
  // at 430,000 per flow this cap admits at most 465 flows per clock hour, below flowsPerHour (it admitted 666 at 300,000)
  floatLamportsPerHour: 200_000_000n,
  // D29 (founder 2026-11-08, lane ext4-2 D14): 86 signatures at 5,000 lamports, the fees of one clean flow on the
  // costlier path: a per-flow buffer (tx A signed by the key and the new buffer) with one stage write. A clean flow
  // signs 84 + s times on an operator buffer and 85 + s on a per-flow buffer, s the stage writes (1 to 3, by the
  // nullifier tree's fill): covered are operator flows with s <= 2 and per-flow flows with s = 1; NOT covered are a third
  // stage write, any extra transaction (a resend that lands and fails, a 9123 or a config re-stage, an abort's release
  // or close, opening the next tree), a priority fee (none today) and the rent a flow fronts (counted apart).
  flowCostLamports: FLOW_COST_LAMPORTS,
  maxPriorityFeeLamports: MAX_POOL_PRIORITY_FEE_LAMPORTS,
  maxDiscreetStored: 256,
  breaker: { failures: 8, windowMs: 60_000, cooldownMs: 30_000 },
  lossLamportsPerDay: 250_000_000n,
  flowEarnLamports: F - 2n * KAPPA,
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
  /**
   * I1 2026-10-19: the discreet path, counted instead of logged (a log line dates a hand-over, which its random release
   * hides): stored, released to a flow, refused late or for want of a window at the hand-over, refused at the release
   */
  discreet: { stored: number; released: number; late: number; window: number; refusedAtRelease: number };
  /** the float committed in the current hour */
  floatCommitted: bigint;
  queued: number;
  running: number;
  maxQueuedSeen: number;
  breakerOpen: boolean;
  /** net loss of the current clock day (failed flows' fees minus landed flows' margin); negative = a gain */
  lossToday: bigint;
}

/**
 * Audit 2026-12-04 (R-13): the key under which the relayer's store keeps the caps of the current hour and day (the
 * hour's flows and float, the day's net loss), so a restart in the same hour or day does not start them from zero.
 * Aggregate only: no job, no key, no amount of any one flow.
 */
export const ADMISSION_CAPS_KEY = 'guards:caps';

/** what `restore` found in the store */
export type CapsRestore = 'restored' | 'none' | 'other-day' | 'unreadable' | 'already';

/**
 * Admission control: bounded queue, breaker, hourly caps, float cap. Aggregate only. In memory, except the hourly and
 * daily caps once `restore` has named a store (audit 2026-12-04, R-13): they are written there after each change.
 */
export function createAdmission(cfg: AbuseConfig, now: () => number) {
  let hour = -1;
  let flowsHour = 0;
  let floatHour = 0n;
  let day = -1;
  let lossDay = 0n;
  let running = 0;
  let drainWaiters: (() => void)[] = [];
  const queue: (() => Promise<void>)[] = [];
  const failures: number[] = [];
  let openUntil = 0;
  let halfOpenTrial = false;
  // R-13: the store the caps are kept in (set by restore), and the chain of writes (each write takes the state at its
  // own turn, so the last write always holds the latest state, whatever order the callers ran in)
  let capsStore: KeyValueStore | undefined;
  let saving: Promise<void> = Promise.resolve();
  const saveCaps = () => {
    const store = capsStore;
    if (!store) return;
    saving = saving
      .then(() => store.put(ADMISSION_CAPS_KEY, new TextEncoder().encode(JSON.stringify({
        hour, flowsHour, floatHour: floatHour.toString(), day, lossDay: lossDay.toString(),
      }))))
      .catch(() => {}); // a failed write is redone by the next change; nothing waits on it
  };
  const c: AbuseCounters = {
    received: 0,
    rejected: { size: 0, decode: 0, fee: 0, 'v-out': 0, bounds: 0, era: 0, stale: 0, window: 0, 'nullifier-pair': 0, nullifier: 0 },
    shed: { queue: 0, breaker: 0, hourly: 0, float: 0, 'discreet-full': 0, budget: 0, loss: 0 },
    flows: { started: 0, landed: 0, failed: 0, txCut: 0 },
    discreet: { stored: 0, released: 0, late: 0, window: 0, refusedAtRelease: 0 },
    floatCommitted: 0n, queued: 0, running: 0, maxQueuedSeen: 0, breakerOpen: false, lossToday: 0n,
  };
  const roll = () => {
    const h = Math.floor(now() / 3_600_000);
    if (h !== hour) { hour = h; flowsHour = 0; floatHour = 0n; }
    const d = Math.floor(now() / 86_400_000);
    if (d !== day) { day = d; lossDay = 0n; }
  };
  const breakerState = (): 'closed' | 'open' | 'half-open' => {
    if (openUntil === 0) return 'closed';
    return now() < openUntil ? 'open' : 'half-open';
  };

  function start(job: () => Promise<void>) {
    running++;
    c.queued = queue.length; c.running = running;
    void job().finally(() => {
      running--; c.running = running; pump();
      if (running === 0 && queue.length === 0) { const w = drainWaiters; drainWaiters = []; for (const r of w) r(); }
    });
  }
  function pump() {
    while (running < cfg.maxRunning && queue.length) start(queue.shift()!);
  }

  return {
    counters: (): AbuseCounters => (roll(), { ...c, rejected: { ...c.rejected }, shed: { ...c.shed }, flows: { ...c.flows }, discreet: { ...c.discreet }, floatCommitted: floatHour, breakerOpen: breakerState() === 'open', lossToday: lossDay }),
    /** resolves once no admitted job is queued or running */
    drained(): Promise<void> {
      if (running === 0 && queue.length === 0) return Promise.resolve();
      return new Promise<void>((r) => drainWaiters.push(r));
    },
    /**
     * R-13: take back the caps a previous run of this relayer kept in `store` for the current hour and day, and keep
     * them there from now on. Called once at start, before any job is taken back or admitted (relayer resume()). A
     * record of another hour or day counts nothing; an unreadable one counts nothing and is overwritten.
     */
    async restore(store: KeyValueStore): Promise<CapsRestore> {
      if (capsStore) return 'already';
      capsStore = store;
      roll();
      const raw = await store.get(ADMISSION_CAPS_KEY).catch(() => undefined);
      if (!raw) return 'none';
      let rec: { hour: number; flowsHour: number; floatHour: bigint; day: number; lossDay: bigint };
      try {
        const o = JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>;
        if (!Number.isSafeInteger(o.hour) || !Number.isSafeInteger(o.day) || !Number.isSafeInteger(o.flowsHour) || (o.flowsHour as number) < 0) throw new Error('shape');
        if (typeof o.floatHour !== 'string' || typeof o.lossDay !== 'string') throw new Error('shape');
        rec = { hour: o.hour as number, flowsHour: o.flowsHour as number, floatHour: BigInt(o.floatHour), day: o.day as number, lossDay: BigInt(o.lossDay) };
        if (rec.floatHour < 0n) throw new Error('shape');
      } catch {
        saveCaps();
        return 'unreadable';
      }
      let took = false;
      if (rec.hour === hour) { flowsHour += rec.flowsHour; floatHour += rec.floatHour; took = true; }
      if (rec.day === day) { lossDay += rec.lossDay; took = true; }
      saveCaps();
      return took ? 'restored' : 'other-day';
    },
    /** resolves once every write of the caps asked so far has settled (tests, and a clean stop) */
    capsSaved(): Promise<void> { return saving; },
    received() { c.received++; },
    rejected(r: CheapReject) { c.rejected[r]++; },
    shed(s: Shed) { c.shed[s]++; },
    discreet(k: keyof AbuseCounters['discreet']) { c.discreet[k]++; },
    /**
     * Admit one job (proof verification, then the flow) that passed the cheap checks into the bounded queue:
     * returns null and queues it, or the reason it is shed. Nothing is spent here.
     * `now` (run2 relayer review 2026-11-09): a job a restarted worker kept a lease for starts at once, past the queue
     * and the running bound (at most one per operator buffer, and only at a start): behind maxRunning jobs that wait
     * for a buffer it alone may take, it would never run.
     */
    admit(job: () => Promise<void>, now = false): Shed | null {
      const b = breakerState();
      if (b === 'open' || (b === 'half-open' && halfOpenTrial)) { c.shed.breaker++; return 'breaker'; }
      if (now) { start(job); return null; }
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
      if (lossDay + cost > cfg.lossLamportsPerDay) { c.shed.loss++; return 'loss'; }
      flowsHour++; floatHour += cost; c.flows.started++;
      saveCaps();
      return null;
    },
    /** a flow's outcome feeds the breaker */
    outcome(ok: boolean, txCut = false, cost: bigint = cfg.flowCostLamports, earned: bigint = cfg.flowEarnLamports) {
      if (txCut) c.flows.txCut++;
      roll();
      // the day's net loss: a failed flow's fees count in full, a landed flow's margin over its fees counts against it
      lossDay += ok ? cost - earned : cost;
      saveCaps();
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
