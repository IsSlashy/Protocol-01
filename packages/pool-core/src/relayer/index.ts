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
import { checkMigration, checkSweep, decodeMigration, decodeSweep, migrationPda, type MigrationRequest, type SweepRequest } from '../migrate.js';
import { toHex } from '../felt.js';
import { randomBytes, type Csprng } from '../rng.js';
import type { KeyValueStore } from '../vault.js';
import { preUploadChecks, type RelayerPoolView } from './checks.js';
import { ACK_BYTES, ACK_DELAY_MS, decodeSubmission, SUBMISSION_BYTES, type Submission } from './submission.js';
import { decodeStatement, type Statement } from '../vjs.js';
import { cheapReject, createAdmission, DEFAULT_ABUSE, type AbuseConfig, type AbuseCounters, type CheapReject, type LocalState } from './guards.js';

export * from './submission.js';
export * from './checks.js';
export * from './guards.js';

/** The chain side of one flow (lease or tx A, 46 chunks, 8 fragments + 3 parts, pool tx). */
export interface FlowTransport {
  /** runs the whole flow; chunk and fragment sends fan out over the endpoint list; resolves with the pool tx signature */
  runFlow(sub: Submission, opts: { openNextTree: boolean; endpoints: readonly string[]; maxTx?: number }): Promise<string>;
  /** migrate_v1: the C7 uploads signed as buffer authority, then vp_migrate_v1; resolves with its signature */
  runMigration?(m: MigrationRequest): Promise<string>;
  /** sweep_migrate: the lamports a migration PDA holds (one RPC read) */
  heldAt?(pda: PublicKey): Promise<bigint>;
  /** sweep_migrate of PDA(era, X) into the current era; resolves with its signature */
  runSweep?(era: bigint, x: Uint8Array): Promise<string>;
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
  /** real-time wait before the next view refresh a newer statement waits for (default setTimeout; tests inject a clock) */
  refreshWait?: (ms: number) => Promise<void>;
}

export interface Relayer {
  /** ip is used only by the in-memory limiter of the current window */
  submit(ip: string, body: Uint8Array): Promise<Uint8Array>;
  /** migrate_v1 request (one v1 note into v2): the same fixed answer after the same delay */
  migrate(ip: string, body: Uint8Array): Promise<Uint8Array>;
  /** sweep_migrate request (era, X of a migration PDA): the same fixed answer after the same delay */
  sweep(ip: string, body: Uint8Array): Promise<Uint8Array>;
  /** M9: every field the relayer received, by name (never the IP: it is listed as received, not stored) */
  receivedFields(): readonly string[];
  /** releases discreet submissions whose slot has come */
  tick(slot: bigint): Promise<string[]>;
  /** (a) the cheap path alone, synchronous: the reason a body is refused before any work, or null */
  screen(body: Uint8Array): CheapReject | null;
  /** (g) aggregate counters: numbers by reason, no id, no nullifier, no address, no time finer than the hour */
  counters(): AbuseCounters;
}

/** The limiter key of every submission that came through the OHTTP gateway. */
export const OHTTP_LIMIT_KEY = 'ohttp-gateway';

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
    return c <= (ip === OHTTP_LIMIT_KEY ? cfg.ohttpPerWindow ?? 600 : perWindow);
  }

  const abuse: AbuseConfig = { ...DEFAULT_ABUSE, ...cfg.abuse };
  const adm = createAdmission(abuse, now);
  const slotMs = cfg.slotMs ?? 400;
  const viewMaxAge = cfg.viewMaxAgeMs ?? 2_000;

  // local state of the cheap path: the last view (refreshed in the background, one fetch at a time) and our own sets
  let cached: { view: RelayerPoolView; at: number } | null = null;
  let fetching: Promise<RelayerPoolView> | null = null;
  function refresh(): Promise<RelayerPoolView> {
    if (!fetching) {
      fetching = cfg.view().then((v) => { cached = { view: v, at: now() }; return v; }).finally(() => { fetching = null; });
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
  function localState(v: RelayerPoolView): LocalState {
    const age = cached ? Math.max(0, Math.floor((now() - cached.at) / slotMs)) : 0;
    return {
      era: v.era, slot: v.slot + BigInt(age), stageSlots: v.stageSlots, marginSlots: v.marginSlots,
      known: (h) => landedNf.has(h) || v.nullifiers.has(h), inFlight: (h) => inFlight.has(h), bounds: cfg.bounds,
    };
  }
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
        const sh = adm.commit();
        if (sh) { log(`shed: ${sh}`); return; }
        try {
          await cfg.transport.runMigration!(m);
          landedNf.add(nf);
          adm.outcome(true);
        } catch (e) {
          adm.outcome(false);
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
      const sh = adm.commit(SWEEP_COST);
      if (sh) { log(`shed: ${sh}`); return; }
      try {
        await cfg.transport.runSweep!(s.era, s.x);
        adm.outcome(true);
        log('swept');
      } catch (e) {
        adm.outcome(false);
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
  async function handle(body: Uint8Array): Promise<void> {
    adm.received();
    const p = parse(body);
    if (typeof p === 'string') { reject(p); return; }
    const { sub, st } = p;
    for (const f of ['mode', 'kind', 'statement', 'proof', 'record_1', 'record_2', 'recipient']) fields.add(f);
    if (sub.kind === 'cover' || !st) return;
    // (a) cheap checks: field bounds first (no state), then the cached view and our own sets (no RPC on this path)
    const pre = structural(st);
    if (pre) { reject(pre); return; }
    let v = await localView();
    let local = cheapReject(st, localState(v));
    // a statement newer than the cached view waits for the next refresh (one per half second whatever the load)
    if (local === 'stale' && st.tLo > localState(v).slot && cached) {
      v = await refreshForNewer();
      local = cheapReject(st, localState(v));
    }
    if (local) { reject(local); return; }
    // (b) one in-flight submission per nullifier; the bounded queue and the breaker come before any verification
    reserve(st);
    const shed = adm.admit(async () => {
      let keep = false;
      try {
        const view = await localView();
        const res = preUploadChecks(sub, view, cfg.verifyProof, cfg.claimOk);
        if (!res.ok) { log(`refused: ${res.failures.join(',')}`); return; }
        if (sub.mode === 'discreet') {
          if (discreetStored >= abuse.maxDiscreetStored) { adm.shed('discreet-full'); log('shed: discreet-full'); return; }
          if (view.slot >= st.tLo + cfg.epochSlots) { log('refused: discreet-late'); return; }
          const lo = st.tLo + cfg.epochSlots;
          const hi = st.tHi - view.marginSlots - view.stageSlots;
          if (hi < lo) { log('refused: discreet-window'); return; }
          const span = hi - lo + 1n;
          const r = BigInt('0x' + toHex(randomBytes(cfg.rng, 8))) % span;
          const id = toHex(randomBytes(cfg.rng, 16));
          await cfg.store.put(`discreet:${id}`, new TextEncoder().encode(JSON.stringify({ at: (lo + r).toString(), body: toHex(body) })));
          discreetStored++;
          keep = true; // its nullifiers stay in flight until its release
          log('queued: discreet');
          return;
        }
        await run(sub, st, res.openNextTree);
      } finally {
        if (!keep) release(st);
      }
    });
    if (shed) { release(st); log(`shed: ${shed}`); }
  }

  async function run(sub: Submission, st: Statement, openNextTree: boolean): Promise<void> {
    const sh = adm.commit();
    if (sh) { log(`shed: ${sh}`); return; }
    try {
      const sig = await cfg.transport.runFlow(sub, { openNextTree, endpoints: cfg.endpoints, maxTx: abuse.maxTxPerFlow });
      remember(st);
      adm.outcome(true);
      log(`landed: ${sig}`);
    } catch (e) {
      const msg = (e as Error).message;
      adm.outcome(false, /per-flow transaction limit/.test(msg));
      log(`flow failed: ${msg}`);
    }
  }

  return {
    async submit(ip, body) {
      const t0 = now();
      if (allow(ip)) {
        // the flow runs detached: the answer never waits for, nor reports, the outcome
        void handle(body).catch((e) => log(`error: ${(e as Error).message}`));
      } else {
        log('refused: rate');
      }
      const wait = ACK_DELAY_MS - (now() - t0);
      if (wait > 0) await sleep(wait);
      return ack();
    },
    async migrate(ip, body) {
      const t0 = now();
      if (allow(ip)) void handleMigration(body).catch((e) => log(`error: ${(e as Error).message}`));
      else log('refused: rate');
      const wait = ACK_DELAY_MS - (now() - t0);
      if (wait > 0) await sleep(wait);
      return ack();
    },
    async sweep(ip, body) {
      const t0 = now();
      if (allow(ip)) void handleSweep(body).catch((e) => log(`error: ${(e as Error).message}`));
      else log('refused: rate');
      const wait = ACK_DELAY_MS - (now() - t0);
      if (wait > 0) await sleep(wait);
      return ack();
    },
    receivedFields: () => [...fields],
    screen(body) {
      const p = parse(body);
      if (typeof p === 'string') return p;
      if (!p.st) return null;
      const pre = structural(p.st);
      if (pre) return pre;
      return cached ? cheapReject(p.st, localState(cached.view)) : null;
    },
    counters: () => adm.counters(),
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
          if (!res.ok) { log(`refused at release: ${res.failures.join(',')}`); continue; }
          await run(sub, st, res.openNextTree);
          out.push(k);
        } finally { release(st); }
      }
      return out;
    },
  };
}
