/**
 * Our relayer (SD 8, D-V17), Node only. Principal goal (c): no stored record
 * joins an IP address, or its hash, to a submission, a transaction or a time
 * finer than the rate-limit window. The rate limiter lives in memory, keyed by
 * window, and forgets each window when it closes; logs carry no IP; the only
 * persistent store holds discreet submissions waiting for their slot, keyed by
 * a random id. Every answer is one fixed-size acknowledgment after one fixed
 * delay, real or cover, accepted or refused (M16); it never reports a result.
 */
import type { PublicKey } from '@solana/web3.js';
import { checkMigration, checkSweep, decodeMigration, decodeSweep, migrationPda, type MigrationRequest, type SweepRequest } from '../migrate';
import { toHex } from '../felt';
import { randomBytes, type Csprng } from '../rng';
import type { KeyValueStore } from '../vault';
import { preUploadChecks, type RelayerPoolView } from './checks';
import { ACK_BYTES, ACK_DELAY_MS, decodeSubmission, SUBMISSION_BYTES, type Submission } from './submission';
import { decodeStatement, type Statement } from '../vjs';
import { cheapReject, createAdmission, DEFAULT_ABUSE, type AbuseConfig, type AbuseCounters, type BudgetConfig, type CheapReject, type LocalState } from './guards';

import { sha256 } from '@noble/hashes/sha2.js';
export * from './submission';
export * from './checks';
export * from './guards';

/** The chain side of one flow (lease or tx A, 61 chunks, 16 fragments + 4 parts, pool tx). */
export interface FlowTransport {
  /** runs the whole flow; chunk and fragment sends fan out over the endpoint list; resolves with the pool tx signature */
  runFlow(sub: Submission, opts: { openNextTree: boolean; endpoints: readonly string[]; maxTx?: number; jobId?: string }): Promise<string>;
  /** migrate_v1: the C7 uploads signed as buffer authority, then vp_migrate_v1; resolves with its signature */
  runMigration?(m: MigrationRequest): Promise<string>;
  /** sweep_migrate: the lamports a migration PDA holds (one RPC read) */
  heldAt?(pda: PublicKey): Promise<bigint>;
  /** sweep_migrate of PDA(era, X) into the current era; resolves with its signature */
  runSweep?(era: bigint, x: Uint8Array): Promise<string>;
  /** WP10c: the job's place in the operator buffer queue (0 holding a buffer, n >= 1 waiting), null when unknown */
  position?(jobId: string): number | null;
  /**
   * run2 relayer (D25): the signature of a pool transaction an earlier run of this job (a killed worker) sent and that
   * landed, or null. A restarted worker asks it before taking a persisted job in again: once that transaction landed,
   * its nullifiers are spent and the cheap checks would refuse the job ('nullifier') although its payment went through.
   * Rejects when such a transaction may still land and its wait ran out (runner.ts UNSETTLED).
   */
  landedBefore?(jobId: string): Promise<string | null>;
  /**
   * run2 relayer review (2026-11-09): the job left this relayer (landed, refused, shed, failed, or stored for a
   * discreet release). What a restarted worker kept for it and it never took (D25: the lease of its flow) is given back.
   */
  ended?(jobId: string): void;
}

/** WP10c: what a sender may learn of its own job, by the id only it and the relayer can compute (jobIdOf) */
export interface JobStatus {
  state: 'queued' | 'running' | 'landed' | 'refused' | 'failed' | 'discreet' | 'unknown';
  /** jobs ahead of it (0 once it runs or holds a buffer) */
  position?: number;
  /** a reason the client can act on (a precheck reason, 'reserved', 'stale', ...) */
  reason?: string;
  signature?: string;
}

/** WP10c: the job id of a submission: the first 16 bytes of SHA-256 of its statement, hex (no IP, no time) */
export function jobIdOf(statement: Uint8Array): string {
  return Buffer.from(sha256(statement).subarray(0, 16)).toString('hex');
}

export interface RelayerConfig {
  /** fan-out endpoints (several providers; each provider's terms of service are an open item) */
  endpoints: readonly string[];
  transport: FlowTransport;
  view: () => Promise<RelayerPoolView>;
  verifyProof: (s: Submission) => boolean;
  /** claims: the signature check (relayer/claimSig.ts claimSigOk with the statement digest); without it a claim is refused */
  claimOk?: (s: Submission) => boolean;
  rng: Csprng;
  /** discreet window per epoch: [t_lo + E, t_hi - margin] in slots */
  epochSlots: bigint;
  store: KeyValueStore;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  rateWindowMs?: number;
  ratePerWindow?: number;
  /** the OHTTP path's one global bucket per window (no client address there) */
  ohttpPerWindow?: number;
  log?: (line: string) => void;
  /** the relayer's key (fee payer and C7 buffer authority of a migration) */
  relayerKey?: PublicKey;
  /** abuse guards (founder point 10): limits that need no client IP */
  abuse?: Partial<AbuseConfig>;
  /** pool constants for the cheap checks (C_note, V_min, V_exit, W in slots) */
  bounds?: LocalState['bounds'];
  /** slot length used to age the cached view (ms) */
  slotMs?: number;
  /** the cached view is refreshed in the background past this age; the cheap checks never wait for it */
  viewMaxAgeMs?: number;
  /** A profile-pinned worker re-reads the live configuration before admitting a payment. */
  requireEnvelopeProfile?: boolean;
  /** real-time wait before the next view refresh a newer statement waits for (default setTimeout; tests inject a clock) */
  refreshWait?: (ms: number) => Promise<void>;
  /** WP10c: the precheck headroom in slots; a discreet release slot is chosen at least this far before t_hi */
  discreetHeadroomSlots?: bigint;
  /** one fixed budget for the relayer key (founder 2026-10-05): flows wait for it instead of failing */
  budget?: BudgetConfig;
  /**
   * w1fix-2026-10-17 (finding W1): false while the worker's replica catches up (a fresh volume). A submission, a
   * migration or a sweep is then neither checked nor kept: after the same fixed delay the answer is NotReadyError (the
   * handlers send NOT_READY_BODY) instead of the ack. Unset: always ready (the site's own service, the tests).
   */
  ready?: () => boolean;
}

/** w1fix: thrown by submit, migrate and sweep, after the ack's fixed delay, while the worker is not ready (nothing kept) */
export class NotReadyError extends Error {
  constructor() { super('the relayer is catching up with the pool'); this.name = 'NotReadyError'; }
}

export interface Relayer {
  /** ip is used only by the in-memory limiter of the current window; NotReadyError while the worker catches up */
  submit(ip: string, body: Uint8Array): Promise<Uint8Array>;
  /** migrate_v1 request (one v1 note into v2): the same fixed answer after the same delay */
  migrate(ip: string, body: Uint8Array): Promise<Uint8Array>;
  /** sweep_migrate request (era, X of a migration PDA): the same fixed answer after the same delay */
  sweep(ip: string, body: Uint8Array): Promise<Uint8Array>;
  /** M9: every field the relayer received, by name (never the IP: it is listed as received, not stored) */
  receivedFields(): readonly string[];
  /** releases discreet submissions whose slot has come */
  tick(slot: bigint): Promise<string[]>;
  /** WP10c: the status of one job by its id (jobIdOf of its statement) */
  status(id: string): JobStatus;
  /**
   * WP10c durable worker: after a restart, the jobs accepted before it (persisted in the store) run again through
   * every check, and the stored discreet sends are counted again. Returns the number of jobs taken back. Before that
   * (audit 2026-12-04, R-13) the hourly and daily caps a previous run kept in the store are taken back, and from then
   * on every change of them is written there.
   * `first` (run2 relayer, D25): the ids of the jobs a lease was kept for; they are taken first and start at once.
   */
  resume(first?: readonly string[]): Promise<number>;
  /** (a) the cheap path alone, synchronous: the reason a body is refused before any work, or null */
  screen(body: Uint8Array): CheapReject | null;
  /** (g) aggregate counters: numbers by reason, no id, no nullifier, no address, no time finer than the hour */
  counters(): AbuseCounters;
  /** resolves once every submission received so far has been refused, shed, stored for a discreet release, or has
   *  ended on chain: a serverless host awaits it after the ack so the detached flow is never frozen mid-way */
  idle(): Promise<void>;
}

/** RPC-side failures that say nothing about the submission itself */
const TRANSIENT = /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|timed? ?out|\b(?:429|502|503|504)\b|block height exceeded|Blockhash not found|TransactionExpired|no fresh blockhash|earlier pool transaction of this job is not settled/i;
/** errors the program gave about the submission itself: final whatever else the text carries */
const PROGRAM_ERROR = /custom program error|InstructionError/;
/**
 * Audit 2026-12-04 (R-2): VpError::VOut (9127), Recipient (9128) and Ext (9129) of vp_vjs, refusals that depend on the
 * submission alone (its payout, its recipient, its records), never on shared state: an honest wallet does not cause
 * them, and the same note fails the same way however often it is proved again.
 */
const SUBMISSION_FAULT = /"Custom":912[789](?!\d)|Custom\(912[789]\)|custom program error: 0x23a[789](?![0-9a-f])/i;
/** audit 2026-12-04 (R-2): how long a quarantined body or nullifier is refused (one hour, the job status lifetime) */
export const QUARANTINE_MS = 3_600_000;

/** an error and its cause (a network failure's code), one line, no submission data */
const errText = (e: unknown): string => {
  const c = (e as { cause?: { code?: string; message?: string } }).cause;
  return `${(e as Error).message}${c ? ` (${c.code ?? ''} ${c.message ?? ''})`.slice(0, 120) : ''}`;
};

/** The limiter key of every submission that came through the OHTTP gateway. */
export const OHTTP_LIMIT_KEY = 'ohttp-gateway';
/** WP10c: the one bucket of the direct path when every POST carries a proof of work (point 47b) */
export const POW_LIMIT_KEY = 'pow-global';

export function createRelayer(cfg: RelayerConfig): Relayer {
  const now = cfg.now ?? (() => Date.now());
  const sleep = cfg.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const windowMs = cfg.rateWindowMs ?? 60_000;
  const perWindow = cfg.ratePerWindow ?? 30;
  const log = cfg.log ?? (() => {});
  let limiterWindow = -1;
  let limiter = new Map<string, number>();
  const fields = new Set<string>();

  const ack = () => randomBytes(cfg.rng, ACK_BYTES);

  function allow(ip: string): boolean {
    const wdx = Math.floor(now() / windowMs);
    if (wdx !== limiterWindow) { limiterWindow = wdx; limiter = new Map(); }
    const c = (limiter.get(ip) ?? 0) + 1;
    limiter.set(ip, c);
    return c <= (ip === OHTTP_LIMIT_KEY || ip === POW_LIMIT_KEY ? cfg.ohttpPerWindow ?? 600 : perWindow);
  }

  const abuse: AbuseConfig = { ...DEFAULT_ABUSE, ...cfg.abuse };
  const adm = createAdmission(abuse, now);
  const slotMs = cfg.slotMs ?? 400;
  const viewMaxAge = cfg.viewMaxAgeMs ?? 2_000;

  // local state of the cheap path: the last view (refreshed in the background, one fetch at a time) and our own sets
  let cached: { view: RelayerPoolView; at: number } | null = null;
  let fetching: Promise<RelayerPoolView> | null = null;
  // when each view was read: a view is aged from its OWN read time, never from a newer refresh that landed meanwhile
  // (verify:wp10b I12: an old view aged from the new read time looked fresh and a stale statement was sent again)
  const fetchedAt = new WeakMap<RelayerPoolView, number>();
  function refresh(): Promise<RelayerPoolView> {
    if (!fetching) {
      // one more read on a transient network failure (a kept-alive socket the server had closed: ECONNRESET), so a
      // submission is never dropped by one reset connection (WP10b litesvm and devnet 'fetch failed')
      const keep = (v: RelayerPoolView) => { cached = { view: v, at: now() }; fetchedAt.set(v, cached.at); return v; };
      fetching = cfg.view().then(keep, (e) => { if (!TRANSIENT.test(errText(e))) throw e; return cfg.view().then(keep); }).finally(() => { fetching = null; });
    }
    return fetching;
  }
  // a statement newer than the cached view waits for the next refresh: at most one refresh per REFRESH_GAP_MS
  // whatever the load, and every newer statement arriving meanwhile shares it (no valid submission refused as stale)
  const REFRESH_GAP_MS = 500;
  const refreshWait = cfg.refreshWait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let pendingNewer: Promise<RelayerPoolView> | null = null;
  function refreshForNewer(): Promise<RelayerPoolView> {
    if (pendingNewer) return pendingNewer;
    const since = cached ? now() - cached.at : REFRESH_GAP_MS;
    const p = since >= REFRESH_GAP_MS
      ? refresh()
      : refreshWait(REFRESH_GAP_MS - since).then(() => (cached && now() - cached.at < REFRESH_GAP_MS ? cached.view : refresh()));
    pendingNewer = p.finally(() => { pendingNewer = null; });
    return pendingNewer;
  }
  async function localView(): Promise<RelayerPoolView> {
    if (!cached) return refresh();
    if (now() - cached.at > viewMaxAge) void refresh().catch(() => {});
    return cached.view;
  }
  const inFlight = new Set<string>();
  // WP10c: the status of recent jobs by id (bounded, an hour at most; no IP, no submission content)
  const jobs = new Map<string, { s: JobStatus; at: number }>();
  const JOBS_MAX = 10_000;
  function mark(id: string, s: JobStatus): void {
    jobs.delete(id);
    jobs.set(id, { s, at: now() });
    while (jobs.size > JOBS_MAX) jobs.delete(jobs.keys().next().value as string);
  }
  const persist = async (id: string, body: Uint8Array) => { await cfg.store.put(`job:${id}`, new TextEncoder().encode(toHex(body))); };
  const unpersist = async (id: string) => { await cfg.store.delete(`job:${id}`).catch(() => {}); };
  const landedNf = new Set<string>();
  const LANDED_MAX = 200_000;
  const remember = (st: Statement) => {
    for (const nf of [toHex(st.nf1), toHex(st.nf2)]) {
      landedNf.add(nf);
      if (landedNf.size > LANDED_MAX) landedNf.delete(landedNf.values().next().value as string);
    }
  };
  const reserve = (st: Statement) => { inFlight.add(toHex(st.nf1)); inFlight.add(toHex(st.nf2)); };
  const release = (st: Statement) => { inFlight.delete(toHex(st.nf1)); inFlight.delete(toHex(st.nf2)); };
  /** `own`: the statement of a job a restart took back, whose nullifiers this relayer itself holds in flight for it */
  function localState(v: RelayerPoolView, own?: Statement): LocalState {
    const at = fetchedAt.get(v) ?? cached?.at;
    const age = at !== undefined ? Math.max(0, Math.floor((now() - at) / slotMs)) : 0;
    const mine = own ? new Set([toHex(own.nf1), toHex(own.nf2)]) : null;
    return {
      era: v.era, slot: v.slot + BigInt(age), stageSlots: v.stageSlots, marginSlots: v.marginSlots,
      known: (h) => landedNf.has(h) || v.nullifiers.has(h), inFlight: (h) => inFlight.has(h) && !mine?.has(h), bounds: cfg.bounds ?? v.bounds,
    };
  }
  /** whether job `id` is held here now (queued, running or stored): its status and its persisted copy are its own */
  const heldNow = (id: string): boolean => {
    const j = jobs.get(id);
    return !!j && now() - j.at <= 3_600_000 && /^(queued|running|discreet)$/.test(j.s.state);
  };
  /** D25: the jobs a restarted worker kept a lease for (resume): they start at once, past the queue */
  const keptFor = new Set<string>();
  /** the part of the cheap checks that needs no state at all (field bounds, the pair of nullifiers) */
  function structural(st: Statement): CheapReject | null {
    return cheapReject(st, {
      era: st.era, slot: st.tLo, stageSlots: 0n, marginSlots: 0n, known: () => false, inFlight: () => false, bounds: cfg.bounds,
    });
  }
  /** size and decode */
  function parse(body: Uint8Array): { sub: Submission; st: Statement | null } | CheapReject {
    if (body.length !== SUBMISSION_BYTES) return 'size';
    try {
      const sub = decodeSubmission(body);
      return { sub, st: sub.kind === 'cover' ? null : decodeStatement(sub.statement) };
    } catch { return 'decode'; }
  }
  function reject(r: CheapReject) { adm.rejected(r); log(`refused: ${r}`); }

  const migrating = new Set<string>();
  async function handleMigration(body: Uint8Array): Promise<void> {
    adm.received();
    let m: MigrationRequest;
    try { m = decodeMigration(body); } catch { reject('decode'); return; }
    fields.add('migration');
    if (!cfg.transport.runMigration || !cfg.relayerKey) { log('refused: migration not served'); return; }
    const nf = toHex(m.args.nullifier);
    if (migrating.has(nf) || landedNf.has(nf)) { reject('nullifier'); return; }
    migrating.add(nf);
    const shed = adm.admit(async () => {
      try {
        const view = await localView();
        const fails = checkMigration(m, cfg.relayerKey!, view.era, new Set());
        if (fails.length) { log(`refused: migration ${fails.join(',')}`); return; }
        if (await stopLossShed(abuse.flowCostLamports)) return;
        const sh = adm.commit();
        if (sh) { log(`shed: ${sh}`); return; }
        try {
          await cfg.transport.runMigration!(m);
          landedNf.add(nf);
          adm.outcome(true, false, abuse.flowCostLamports, 0n);
        } catch (e) {
          adm.outcome(false, false, abuse.flowCostLamports, 0n);
          log(`migration failed: ${(e as Error).message}`);
          // SD 7.4: the C7 proof is public once uploaded; when someone landed it first through the ordinary
          // v1 unshield, its payout sits at PDA(era, X) and sweep_migrate turns it into X's note
          if (cfg.transport.runSweep && cfg.transport.heldAt) await sweepNow({ era: m.args.era, x: m.args.x });
        }
      } finally { migrating.delete(nf); }
    });
    if (shed) { migrating.delete(nf); log(`shed: ${shed}`); }
  }

  /** a sweep costs our relayer one signature fee and kappa (469) */
  const SWEEP_COST = 5_469n;
  const sweeping = new Set<string>();
  /** sweep_migrate of PDA(era, X) when it holds at least one v1 payout; nothing is sent otherwise */
  async function sweepNow(s: SweepRequest): Promise<void> {
    const key = migrationPda(s.era, s.x).toBase58();
    if (sweeping.has(key)) { log('refused: sweep in flight'); return; }
    sweeping.add(key);
    try {
      const view = await localView();
      const pre = checkSweep(s, view.era);
      if (pre.length) { log(`refused: sweep ${pre.join(',')}`); return; }
      const low = checkSweep(s, view.era, await cfg.transport.heldAt!(migrationPda(s.era, s.x)));
      if (low.length) { log(`refused: sweep ${low.join(',')}`); return; }
      if (await stopLossShed(SWEEP_COST)) return;
      const sh = adm.commit(SWEEP_COST);
      if (sh) { log(`shed: ${sh}`); return; }
      try {
        await cfg.transport.runSweep!(s.era, s.x);
        adm.outcome(true, false, SWEEP_COST, 0n);
        log('swept');
      } catch (e) {
        adm.outcome(false, false, SWEEP_COST, 0n);
        log(`sweep failed: ${(e as Error).message}`);
      }
    } finally { sweeping.delete(key); }
  }
  async function handleSweep(body: Uint8Array): Promise<void> {
    adm.received();
    let s: SweepRequest;
    try { s = decodeSweep(body); } catch { reject('decode'); return; }
    fields.add('sweep');
    if (!cfg.transport.runSweep || !cfg.transport.heldAt) { log('refused: sweep not served'); return; }
    const shed = adm.admit(() => sweepNow(s));
    if (shed) log(`shed: ${shed}`);
  }

  let discreetStored = 0;
  // the handlers in progress (parse, cheap checks, admission), for idle()
  const handling = new Set<Promise<void>>();
  const track = (p: Promise<void>) => { handling.add(p); void p.finally(() => handling.delete(p)); };
  // fix-2026-10-11 D1: the ids of the jobs being taken in (parse to admission), before their status is listed, and the
  // digest of the body each listed job came with (a copy is the same bytes; no IP, kept in memory like the status)
  const taking = new Set<string>();
  const bodyOf = new Map<string, string>();
  /**
   * Audit 2026-12-04 (R-2): a flow a program error ended cost the relayer every transaction before it. Its body is
   * refused for QUARANTINE_MS (a wallet proves again after a failure, it never sends the failed bytes again), and after
   * a SUBMISSION_FAULT both nullifiers too, so the same note is not replayed at flow price with a new proof. A program
   * error of shared state (a stale leaf, a config apply, an epoch limit reached meanwhile) quarantines the body only.
   * Keys 'body:<digest>' and 'nf:<hex>', value the time it ends; in memory, like the job status.
   */
  const quarantine = new Map<string, number>();
  function quarantined(digest: string, st: Statement): 'body' | 'nullifier' | null {
    const t = now();
    const live = (k: string) => { const u = quarantine.get(k); if (u === undefined) return false; if (u > t) return true; quarantine.delete(k); return false; };
    if (live(`body:${digest}`)) return 'body';
    return live(`nf:${toHex(st.nf1)}`) || live(`nf:${toHex(st.nf2)}`) ? 'nullifier' : null;
  }
  function quarantineAfter(id: string, st: Statement, msg: string): void {
    if (!PROGRAM_ERROR.test(msg)) return;
    const until = now() + QUARANTINE_MS;
    const put = (k: string) => { quarantine.delete(k); quarantine.set(k, until); };
    const digest = bodyOf.get(id);
    if (digest) put(`body:${digest}`);
    if (SUBMISSION_FAULT.test(msg)) { put(`nf:${toHex(st.nf1)}`); put(`nf:${toHex(st.nf2)}`); }
    while (quarantine.size > JOBS_MAX) quarantine.delete(quarantine.keys().next().value as string);
  }
  /**
   * `own` (run2 relayer review 2026-11-09): the body is a persisted job a restarted worker takes back (resume): its
   * nullifiers are already held in flight for it, its status reads 'running' and its copy is still in the store; every
   * way out of here that does not run it gives all three back.
   */
  async function handle(body: Uint8Array, own = false): Promise<void> {
    adm.received();
    const p = parse(body);
    if (typeof p === 'string') { reject(p); return; }
    const { sub, st } = p;
    for (const f of ['mode', 'kind', 'statement', 'proof', 'record_1', 'record_2', 'recipient']) fields.add(f);
    if (sub.kind === 'cover' || !st) return;
    const id = jobIdOf(sub.statement);
    // (a) cheap checks: field bounds first (no state), then the cached view and our own sets (no RPC on this path)
    const pre = structural(st);
    if (pre) {
      reject(pre);
      if (own) { release(st); mark(id, { state: 'refused', reason: pre }); await unpersist(id); cfg.transport.ended?.(id); }
      return;
    }
    // fix-2026-10-11 D1: a submission the sender sent again (its answer was lost: a timeout or a 5xx on the way) is the
    // job this relayer already holds: never a second flow, and its status and its persisted copy stay that job's. Only
    // the same bytes are a copy (another body for the same statement, an invalid proof for instance, is checked as
    // before), and only of a job still held or landed (a refused or failed one is checked again, as before: R1)
    const digest = toHex(sha256(body).subarray(0, 16));
    const held = jobs.get(id);
    const holds = !!held && now() - held.at <= 3_600_000 && /^(queued|running|discreet|landed)$/.test(held.s.state);
    if (!own && bodyOf.get(id) === digest && (taking.has(id) || holds)) { adm.rejected('nullifier'); log('duplicate: the job is already held'); return; }
    // audit 2026-12-04 (R-2): the body of a flow a program error ended keeps that job's status; another body of a
    // quarantined note is refused with a reason the wallet reads at once
    const q = own ? null : quarantined(digest, st);
    if (q) {
      adm.rejected('nullifier');
      log(`refused: quarantined (${q})`);
      if (q === 'nullifier' && !heldNow(id)) mark(id, { state: 'refused', reason: 'quarantine' });
      return;
    }
    bodyOf.delete(id);
    bodyOf.set(id, digest);
    while (bodyOf.size > JOBS_MAX) bodyOf.delete(bodyOf.keys().next().value as string);
    taking.add(id);
    try { await take(body, sub, st, id, own); } finally { taking.delete(id); }
  }
  async function take(body: Uint8Array, sub: Submission, st: Statement, id: string, own = false): Promise<void> {
    let v = await localView();
    let local = cheapReject(st, localState(v, own ? st : undefined));
    // a statement newer than the cached view waits for the next refresh (one per half second whatever the load)
    if (local === 'stale' && st.tLo > localState(v).slot && cached) {
      v = await refreshForNewer();
      local = cheapReject(st, localState(v, own ? st : undefined));
    }
    if (local) {
      reject(local);
      // review 2026-11-09: another body for the statement of a job held here (queued, running, stored, or waiting on a
      // restart) is refused without touching that job: its status and its persisted copy stay
      if (!own && heldNow(id)) return;
      if (own) release(st);
      mark(id, { state: 'refused', reason: local });
      await unpersist(id);
      cfg.transport.ended?.(id);
      return;
    }
    // (b) one in-flight submission per nullifier; the bounded queue and the breaker come before any verification
    reserve(st);
    // WP10c: an accepted job is persisted before anything runs, so a restarted worker finishes it (resume)
    await persist(id, body);
    mark(id, { state: 'queued' });
    const shed = adm.admit(async () => {
      let keep = false;
      try {
        const view = await (cfg.requireEnvelopeProfile ? refresh() : localView());
        const res = preUploadChecks(sub, view, cfg.verifyProof, cfg.claimOk);
        if (!res.ok) { log(`refused: ${res.failures.join(',')}`); mark(id, { state: 'refused', reason: res.failures.join(',') }); return; }
        if (sub.mode === 'discreet') {
          // I1 2026-10-19: no line on this path, counters only (the hand-over time is what the random release hides, and
          // the host keeps process logs for 90 days)
          if (discreetStored >= abuse.maxDiscreetStored) { adm.shed('discreet-full'); return; }
          if (view.slot >= st.tLo + cfg.epochSlots) { adm.discreet('late'); return; }
          const lo = st.tLo + cfg.epochSlots;
          // WP10c: a release must still pass the precheck headroom (the measured p99 flow plus a margin) at its slot
          const tail = view.marginSlots + view.stageSlots;
          const hi = st.tHi - (cfg.discreetHeadroomSlots && cfg.discreetHeadroomSlots > tail ? cfg.discreetHeadroomSlots : tail);
          if (hi < lo) { adm.discreet('window'); return; }
          const span = hi - lo + 1n;
          const r = BigInt('0x' + toHex(randomBytes(cfg.rng, 8))) % span;
          const did = toHex(randomBytes(cfg.rng, 16));
          await cfg.store.put(`discreet:${did}`, new TextEncoder().encode(JSON.stringify({ at: (lo + r).toString(), body: toHex(body) })));
          discreetStored++;
          adm.discreet('stored');
          keep = true; // its nullifiers stay in flight until its release
          // the job's own id (a shadowed random id was marked before: the job showed 'queued' for its whole wait)
          mark(id, { state: 'discreet' });
          return;
        }
        await run(sub, st, res.openNextTree, id);
      } finally {
        if (!keep) release(st);
        await unpersist(id);
        keptFor.delete(id);
        cfg.transport.ended?.(id);
      }
    }, own && keptFor.has(id));
    if (shed) { release(st); log(`shed: ${shed}`); mark(id, { state: 'refused', reason: `shed-${shed}` }); await unpersist(id); keptFor.delete(id); cfg.transport.ended?.(id); }
  }

  // the budget reserved by the flows running now (one perFlowLamports each, from start to end)
  let reserved = 0;
  /** the lifetime loss bound: the chain worth, less the fees of the flows running here and of this job, under the stop-loss */
  function underStopLoss(chain: bigint, cost: bigint): boolean {
    const stop = cfg.budget?.stopLossWorthLamports;
    return !!stop && chain - BigInt(reserved) * abuse.flowCostLamports - cost < stop;
  }
  /** the same bound for a migration or a sweep (they hold no flow budget): true when the job must not start */
  async function stopLossShed(cost: bigint): Promise<boolean> {
    const b = cfg.budget;
    if (!b?.stopLossWorthLamports) return false;
    let chain: bigint;
    try { chain = b.chainWorth ? await b.chainWorth() : (await b.balance()) + b.lockedRent(); } catch { adm.shed('budget'); log('shed: budget (worth unread)'); return true; }
    if (underStopLoss(chain, cost)) { adm.shed('budget'); log('shed: budget (stop-loss)'); return true; }
    return false;
  }
  /** waits until the key's worth covers every running flow plus this one above the floor; nothing is sent meanwhile */
  async function awaitBudget(st: Statement, say: (line: string) => void, cost: bigint = abuse.flowCostLamports): Promise<boolean> {
    const b = cfg.budget;
    if (!b) return true;
    const wait = b.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const deadline = now() + (b.maxWaitMs ?? 60_000);
    for (let first = true; ; first = false) {
      if (!first) {
        // the statement must still land after the wait: t_hi past the stages and the margin
        const v = await localView();
        const s = localState(v);
        if (st.tHi < s.slot + s.stageSlots + s.marginSlots) { say('refused: stale after budget wait'); return false; }
      }
      // an RPC error on either read leaves worth at -1: nothing starts, the flow waits, then is shed (fail closed)
      let worth: bigint;
      let chain = -1n;
      try {
        // perf-2026-10-10: the chain worth is read while the balance is (it was read after it); the balance and the rent
        // locked here are taken exactly as before
        const cwP = b.stopLossWorthLamports && b.chainWorth ? b.chainWorth() : null;
        cwP?.catch(() => {});
        worth = (await b.balance()) + b.lockedRent();
        chain = b.stopLossWorthLamports ? (cwP ? await cwP : worth) : worth;
      } catch { worth = -1n; }
      if (worth >= 0n && underStopLoss(chain, cost)) {
        adm.shed('budget'); say('shed: budget (stop-loss)'); return false;
      }
      if (worth >= 0n && worth - BigInt(reserved + 1) * b.perFlowLamports >= b.floorLamports) { reserved++; return true; }
      if (now() >= deadline) { adm.shed('budget'); say('shed: budget'); return false; }
      await wait(b.pollMs ?? 1_000);
    }
  }

  /** `say`: the relayer's log, or nothing for a discreet release (I1: its lines would date the job; the counters stay) */
  async function run(sub: Submission, st: Statement, openNextTree: boolean, id = jobIdOf(sub.statement), say = log): Promise<void> {
    // run2 relayer review (2026-11-09): the priority fee of the pool transaction under the config as the view read it.
    // Above the ceiling nothing is sent (P_CUPRICE has no bound on chain; a typing error at an apply or a wrong RPC
    // answer would drain the float); under it, it is counted with the flow's fees in the stop-loss, the hourly float
    // cap and the daily loss. A view that cannot be read counts 0 here: the runner holds the same ceiling on the
    // budget it reads itself before the pool transaction (runner.ts feeCap), so nothing above it is ever sent
    const priority = await localView().then((x) => x.poolPriorityFeeLamports ?? 0n, () => 0n);
    if (priority > abuse.maxPriorityFeeLamports) {
      say(`refused: priority fee ${priority} lamports above the ceiling ${abuse.maxPriorityFeeLamports}`);
      mark(id, { state: 'refused', reason: 'priority-fee' });
      return;
    }
    const cost = abuse.flowCostLamports + priority;
    if (!(await awaitBudget(st, say, cost))) { mark(id, { state: 'refused', reason: 'budget' }); return; }
    mark(id, { state: 'running' });
    try {
      // at most two runs: a flow cut by a transient RPC failure (network, rate limit, an expired blockhash) runs once
      // more at once, while its window still lands; a program error is final. The wallet only learns of a failure by
      // its landing timeout (WP10b l16: 195 s for one payment), the relayer knows at once.
      for (let tries = 0; tries < 2; tries++) {
        if (tries > 0) {
          const s = localState(await localView());
          if (st.tHi < s.slot + s.stageSlots + s.marginSlots) { say('refused: stale before retry'); mark(id, { state: 'failed', reason: 'stale' }); return; }
          say('retry: transient');
        }
        const sh = adm.commit(cost);
        if (sh) { say(`shed: ${sh}`); mark(id, { state: 'refused', reason: `shed-${sh}` }); return; }
        try {
          const sig = await cfg.transport.runFlow(sub, { openNextTree, endpoints: cfg.endpoints, maxTx: abuse.maxTxPerFlow, jobId: id });
          remember(st);
          adm.outcome(true, false, cost);
          say(`landed: ${sig}`);
          mark(id, { state: 'landed', signature: sig });
          return;
        } catch (e) {
          const msg = (e as Error).message;
          // a refusal before any transaction (precheck, a live reservation of another key) is not a failure of ours
          const before = /^precheck: |^nullifier reserved/.test(msg);
          if (!before) adm.outcome(false, /per-flow transaction limit/.test(msg), cost);
          say(`flow failed: ${msg}`);
          // WP10c (live flood, S80): a flow about to run again stays 'running'; a 'failed' read meanwhile made the
          // wallet prove again, and the worker then refused the new proof for the same note (in flight)
          const again = tries === 0 && TRANSIENT.test(msg) && !PROGRAM_ERROR.test(msg);
          // (review 2026-11-09: 'unsettled' = a pool transaction of an earlier run of this job may still land)
          mark(id, again ? { state: 'running' } : { state: before ? 'refused' : 'failed', reason: before ? msg.replace(/^precheck: /, '').replace(/^nullifier reserved.*/, 'reserved') : /earlier pool transaction of this job is not settled/.test(msg) ? 'unsettled' : 'chain' });
          if (!again) { if (!before) quarantineAfter(id, st, msg); return; }
        }
      }
    } finally {
      if (cfg.budget) reserved--;
    }
  }

  /**
   * One answer: the ack after the fixed delay, or, while the worker is not ready (w1fix), NotReadyError after the same
   * delay with nothing taken: whatever the body, so a cover and a real submission still get the same answer.
   */
  async function answer(ip: string, take: () => Promise<void>): Promise<Uint8Array> {
    const t0 = now();
    const ready = !cfg.ready || cfg.ready();
    if (!ready) log('refused: catching up');
    else if (allow(ip)) track(take());
    else log('refused: rate');
    const wait = ACK_DELAY_MS - (now() - t0);
    if (wait > 0) await sleep(wait);
    if (!ready) throw new NotReadyError();
    return ack();
  }

  return {
    // the flow runs detached: the answer never waits for, nor reports, the outcome
    submit: (ip, body) => answer(ip, () => handle(body).catch((e) => log(`error: ${errText(e)}`))),
    migrate: (ip, body) => answer(ip, () => handleMigration(body).catch((e) => log(`error: ${(e as Error).message}`))),
    sweep: (ip, body) => answer(ip, () => handleSweep(body).catch((e) => log(`error: ${(e as Error).message}`))),
    receivedFields: () => [...fields],
    status(id) {
      const j = jobs.get(id);
      if (!j || now() - j.at > 3_600_000) return { state: 'unknown' };
      if (j.s.state === 'queued') {
        let ahead = 0;
        for (const [k, v] of jobs) { if (k === id) break; if (v.s.state === 'queued') ahead++; }
        return { state: 'queued', position: ahead + 1 };
      }
      if (j.s.state === 'running') {
        const p = cfg.transport.position?.(id);
        return { state: 'running', position: p ?? 0 };
      }
      return { ...j.s };
    },
    async resume(first = []) {
      let n = 0;
      // audit 2026-12-04 (R-13): the hourly and daily caps of a previous run, before any job is taken back or admitted
      const caps = await adm.restore(cfg.store);
      if (caps !== 'none' && caps !== 'already') log(`admission: the stored caps of this hour and day: ${caps}`);
      discreetStored = (await cfg.store.keys()).filter((k) => k.startsWith('discreet:')).length;
      // D25, review 2026-11-09: the jobs a lease was kept for come first (the store lists its keys in no useful order;
      // behind maxRunning other jobs waiting for the buffer only it may take, such a job never ran)
      const all = (await cfg.store.keys()).filter((k) => k.startsWith('job:'));
      const lead = new Set(first);
      const keys = [...all.filter((k) => lead.has(k.slice(4))), ...all.filter((k) => !lead.has(k.slice(4)))];
      for (const k of keys) {
        const v = await cfg.store.get(k);
        if (!v) continue;
        const hex = new TextDecoder().decode(v);
        const body = Uint8Array.from(hex.match(/../g) ?? [], (x) => parseInt(x, 16));
        n++;
        const id = k.slice(4);
        const p = parse(body);
        if (typeof p === 'string' || !p.st || jobIdOf(p.sub.statement) !== id) {
          // not a job this relayer wrote: dropped, as the checks would
          adm.received();
          reject(typeof p === 'string' ? p : 'decode');
          await cfg.store.delete(k).catch(() => {});
          cfg.transport.ended?.(id);
          continue;
        }
        const st = p.st;
        // Review 2026-11-09 (a second kill lost the payment): the job STAYS in the store while the journal of its
        // earlier run is settled (up to JOURNAL_WAIT_MS); it leaves it when it is answered 'landed', or through the
        // checks and the run as any job does. Meanwhile it is this relayer's: its nullifiers are in flight, its status
        // reads 'running', and a copy of its body is the job already held
        if (lead.has(id)) keptFor.add(id);
        reserve(st);
        mark(id, { state: 'running' });
        bodyOf.set(id, toHex(sha256(body).subarray(0, 16)));
        taking.add(id);
        track((async () => {
          // run2 relayer (D25): the killed worker's pool transaction landed: the job is done, its signature is the answer
          let sig: string | null = null;
          try {
            sig = cfg.transport.landedBefore ? await cfg.transport.landedBefore(id) : null;
          } catch (e) {
            // not settled within the wait: the run below waits for it again and fails closed (runner.ts UNSETTLED)
            log(`resume: ${errText(e)}`);
          } finally { taking.delete(id); }
          if (!sig) return handle(body, true);
          remember(st);
          release(st);
          log(`landed: ${sig}`);
          mark(id, { state: 'landed', signature: sig });
          await unpersist(id);
          keptFor.delete(id);
          cfg.transport.ended?.(id);
        })().catch(async (e) => {
          // the checks could not run (the view could not be read): the job is given up, as before this lane
          log(`error: ${errText(e)}`);
          release(st);
          mark(id, { state: 'failed', reason: 'chain' });
          await unpersist(id);
          keptFor.delete(id);
          cfg.transport.ended?.(id);
        }));
      }
      if (n) log(`resumed: ${n} job(s)`);
      return n;
    },
    screen(body) {
      const p = parse(body);
      if (typeof p === 'string') return p;
      if (!p.st) return null;
      const pre = structural(p.st);
      if (pre) return pre;
      return cached ? cheapReject(p.st, localState(cached.view)) : null;
    },
    counters: () => adm.counters(),
    async idle() {
      // the handlers admit their jobs after an await or two: drain until nothing new was admitted meanwhile
      for (;;) {
        while (handling.size) await Promise.all([...handling]);
        await adm.drained();
        if (!handling.size) return;
      }
    },
    async tick(slot) {
      const out: string[] = [];
      for (const k of await cfg.store.keys()) {
        if (!k.startsWith('discreet:')) continue;
        const v = await cfg.store.get(k);
        if (!v) continue;
        const { at, body } = JSON.parse(new TextDecoder().decode(v)) as { at: string; body: string };
        if (BigInt(at) > slot) continue;
        await cfg.store.delete(k);
        discreetStored = Math.max(0, discreetStored - 1);
        const sub = decodeSubmission(Uint8Array.from(body.match(/../g)!.map((x) => parseInt(x, 16))));
        const st = decodeStatement(sub.statement);
        try {
          const view = await cfg.view();
          const res = preUploadChecks(sub, view, cfg.verifyProof, cfg.claimOk);
          if (!res.ok) {
            const reason = res.failures.find(failure => failure === 'envelope-crowd' || failure === 'envelope-profile');
            if (reason) mark(jobIdOf(sub.statement), { state: 'refused', reason });
            adm.discreet('refusedAtRelease');
            continue;
          }
          adm.discreet('released');
          await run(sub, st, res.openNextTree, undefined, () => {});
          out.push(k);
        } finally { release(st); }
      }
      return out;
    },
  };
}
