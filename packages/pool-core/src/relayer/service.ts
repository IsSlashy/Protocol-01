/**
 * Our relayer and our mirror as one Node service (D-V17: one operator at
 * launch), wired from configuration: the fan-out endpoint list (each
 * provider's terms of service are an open item), the relayer key (loaded by
 * the caller, never logged), the era and the epoch origin. The service keeps
 * no record that joins an IP, or its hash, to a submission (principal goal (c)).
 */
import { Connection, PublicKey, type AddressLookupTableAccount, type Keypair } from '@solana/web3.js';
import { claimSigOk } from './claimSig';
import { NoteHashes } from '../hashes';
import { loadV2WasmInline } from '../prover/inlineWasm';
import { BUFFER_BYTES, PROFILE_V61 } from '../constants';
import { platformCsprng } from '../rng';
import { MemoryStore, type KeyValueStore } from '../vault';
import { PoolReplica } from '../sync';
import { NfModel, nfValue } from '../chain/nft';
import { AGGREGATE_RENT, aggregateOf, closePerFlow, pdas, receiptsOf, VERIFIER_V2, ZK_SHIELDED } from '../chain/ix';
import { DEFAULT_ABUSE } from './guards';
import { decodeStatement } from '../vjs';
export { budgetFromEnv } from './guards';
import { reapOrphans, reapReservations } from './reaper';
import { createOperatorPool } from './operatorPool';
import { precheck, readRow, rowIndexOf, rowOfTable } from './precheck';
import { envelopeCrowdCheck } from './envelopeCrowd';
import { paramsFromConfig } from '../chain/poolChain';
import { decodeLease, decodeReservation, LEASE_BOND, releaseLease, RES_BOND, RES_BYTES, RES_QUIET_WINDOWS, RES_RENT, reservationPda, vpExpireReservation } from '../chain/operator';
import { fromHex, readU64le } from '../felt';
import { poolLogsOf, type PoolLog } from '../chain/logs';
import { rawRpcOfConnection, readTxLogs, type RawRpcCall } from '../chain/txLogs';
import { NFT_BYTES } from '../chain/admin';
import { signedWithLimit } from '../chain/cuLimits';
import { createMirror, type Mirror } from '../mirror/index';
import { connectionMirrorRpc, memoryRecordStore, persistentRecordStore, rawRpcOf, rpcEpochSource, type RawRpc } from '../mirror/rpcSource';
import { createCatchUp, heldWindows, type CatchUp, type CatchUpConfig } from './catchUp';
import { createRelayer, jobIdOf, type AbuseConfig, type Relayer } from './index';
import { holdsPayload, RESUME_HOLD_MS, RESUME_MIN_SLOTS } from './resume';
import { decodeSubmission } from './submission';
import { bufferPayload } from '../vjs';
import { BLOCKHASH_LIFE_BLOCKS, createChainRunner, JOURNAL_EXPIRY_MARGIN_BLOCKS, type FlowStage, type RpcLike } from './runner';
import { connectionRpc, newMeter, type RateMeter } from './rpc';
import { envelopeRelayProfile, parseConfig, readPoolAccounts, readRelayerView, vjsRefusedRecipients } from './chainView';
import type { MigrationRequest } from '../migrate';

export interface ServiceConfig {
  rpcUrls: readonly string[];
  signer: Keypair;
  era: bigint;
  requireEnvelopeProfile?: boolean;
  firstSlot: number;
  epochSlots: number;
  bufferRentLamports: number;
  store?: KeyValueStore;
  log?: (line: string) => void;
  /** the pool's address lookup table (claims' v0 pool transactions); claims are refused without it */
  altAddress?: PublicKey;
  /** abuse guards (founder point 10), parameters of the operator */
  abuse?: Partial<AbuseConfig>;
  /** wall-clock milliseconds per chain slot the relayer ages its cached view by (default 400); a local
   *  chain whose clock moves only when the test warps it passes Infinity (no aging) */
  slotMs?: number;
  /** how often the service releases the discreet submissions whose slot has come (relayer.tick), in ms; 0 = never
   * (default 2,000). WP10 devnet finding: nothing called tick, so a discreet send was stored and never sent. */
  tickMs?: number;
  /** WP10b: keep one per-flow buffer made ahead (a long-running relayer only; see ChainRunnerConfig.spareBuffer) */
  spareBuffer?: boolean;
  /** WP10b opt-in: chunk, stage and verify transactions wait for `processed` (ChainRunnerConfig.stageCommitment) */
  stageCommitment?: 'processed' | 'confirmed';
  /** WP10b bench hook: per-stage timing of each flow (ms) */
  onStage?: (stage: FlowStage, ms: number) => void;
  /**
   * One fixed budget for the relayer key (founder 2026-10-05 ~21:30). Always on: a flow starts only when the key's
   * worth covers it and every running flow above floorLamports (default 0), else it waits up to maxWaitMs (default
   * 60 s); below stopLossWorthLamports nothing starts. It is read from the chain (balance + every open per-flow buffer
   * of the key), so it holds across restarts and instances; off when unset here, ON by default at the operator entry
   * points (server/main.ts, apps/web lib/v2/service.ts) through budgetFromEnv: 16 SOL budget, 1 SOL lifetime loss.
   */
  budget?: { floorLamports?: bigint; stopLossWorthLamports?: bigint; maxWaitMs?: number };
  /** the orphan-buffer reaper: at start, then every reapEveryMs (default 300,000; 0 = off) */
  reapEveryMs?: number;
  /** a per-flow buffer younger than this is never reaped (default 3,000 slots: past the proof window W, 2,250 slots at launch) */
  reapMinAgeSlots?: number;
  /** P-2: the largest reservation bond this key posts for one nullifier (default: the program's largest) */
  resBondCeiling?: bigint;
  /**
   * WP10c (founder point 45): the operator buffers of this key (made once with init_operator_buffer; 1 on the mainnet
   * launch budget, 2 on devnet). Flows lease them in turn and wait in one queue; no per-flow buffer is made.
   */
  operatorBuffers?: readonly PublicKey[];
  /**
   * WP10c item 3: the slots a flow needs before its t_hi (default 150: the WP10b devnet flow p99, 12.8 s or about 54
   * slots of 238 ms, with a margin of almost 3); a statement closer to its t_hi is refused before any transaction.
   */
  headroomSlots?: number;
  /** test hook (WP10c adversarial tests): wraps each endpoint, e.g. to drop a transaction or freeze a worker */
  wrapRpc?: (r: RpcLike, i: number) => RpcLike;
  /** WP10c: a transaction not confirmed after this long is sent again as is (ChainRunnerConfig.rebroadcastMs) */
  rebroadcastMs?: number;
  /** WP10c: attempts per transaction on a failure that is not a program error (ChainRunnerConfig.sendAttempts, default 3) */
  sendAttempts?: number;
  /** test hook: the stage write size (ChainRunnerConfig.stageWriteBytes) */
  stageWriteBytes?: number;
  /**
   * w1fix-2026-10-17 (finding W1): the replica follows the mirror out of any request (relayer/catchUp.ts), and the
   * relayer answers "not ready" while it is behind. The durable worker turns it on (server/main.ts); unset, the replica
   * is pulled by the requests only, as before (the site's own service, the tests).
   */
  catchUp?: CatchUpConfig;
  /** test hook: the mirror's raw JSON-RPC (default rawRpcOf over the first endpoint) */
  mirrorRaw?: RawRpc;
}

export interface Service {
  relayer: Relayer; mirror: Mirror; submitter: Uint8Array; meter: RateMeter; stop: () => void;
  /** w1fix: the replica's catch-up, when ServiceConfig.catchUp is set */
  catchUp?: CatchUp;
  /** makes the spare buffer now (spareBuffer only) */
  warm: () => Promise<void>;
  /** closes the spare buffer, its rent back to the relayer key (call before a long-running relayer stops) */
  closeSpare: () => Promise<void>;
  /** one reaper pass now: closes the key's orphan per-flow buffers; the number closed and the lamports back */
  reap: () => Promise<{ closed: number; lamports: number }>;
  /**
   * WP10c worker start: every operator buffer this key left leased (a killed worker) is released (bond and receipts'
   * rent back), then the persisted jobs run again. Call once, before serving. Returns what it did. run2 relayer (D25):
   * a lease that holds a persisted job's chunks is kept for that job instead (`kept`), which resumes its flow in it.
   */
  recover: () => Promise<{ released: number; resumed: number; kept: number }>;
  /**
   * WP10c float ledger: true when `amount` can leave the relayer key as margin: its balance less `amount` still covers
   * the stop-loss, the floor (the launch reserve) and the float of every flow that may run at once.
   */
  canSpend: (amount: bigint) => Promise<boolean>;
}

/**
 * WP10c float ledger, the rule of Service.canSpend: `amount` may leave the relayer key only when the balance left still
 * covers the stop-loss, the floor (the launch reserve) and the float of every flow that may run at once.
 */
export function canSpendRule(bal: bigint, amount: bigint, o: { stopLoss: bigint; floor: bigint; running: bigint; perFlow: bigint }): boolean {
  return bal - amount >= o.stopLoss + o.floor + o.running * o.perFlow;
}

/** Nullifier model of tree g, replayed from the landed VJS in landing order. */
export function nfModelOf(replica: PoolReplica, g: number): NfModel {
  const m = new NfModel();
  for (const ev of replica.events) if (ev.kind === 'vjs' && ev.log.g === g) m.insertPair(nfValue(ev.log.nf1), nfValue(ev.log.nf2));
  return m;
}

type VjsLog = Extract<PoolLog, { kind: 'vjs' }>;
/** perf-2026-10-10: signatures per page of the open-epoch tail read, and its transaction reads at once */
export const TAIL_PAGE = 100;
export const TAIL_READS = 8;
const hexOf = (b: Uint8Array) => Buffer.from(b).toString('hex');

/** Nullifier model of tree g: the replica's completed epochs, then the confirmed VJS tail landed after them (in the
 * open epoch, by anyone), applied in nullifier-index order while contiguous. Without the tail a witness built right
 * after another landing names a low leaf that changed (9123, WP10 devnet run-live-2c). */
export function nfModelWithTail(replica: PoolReplica, g: number, tail: readonly VjsLog[]): NfModel {
  const m = nfModelOf(replica, g);
  const extra = tail.filter((l) => l.g === g && !replica.nullifiers.has(hexOf(l.nf1))).sort((x, y) => (x.nfNextIndexBefore < y.nfNextIndexBefore ? -1 : 1));
  for (const l of extra) {
    if (l.nfNextIndexBefore !== BigInt(m.leaves.length)) break; // a hole: stop at the last contiguous root (still in the changelog)
    m.insertPair(nfValue(l.nf1), nfValue(l.nf2));
  }
  return m;
}

/** rent of a nullifier tree account (224,144 bytes) at 6,960 lamports per byte-year x 2 with its 128-byte header */
export const NFT_RENT = (NFT_BYTES + 128) * 6_960;
/** the tree state PDA rent and the two transactions' fees, kept above the nullifier tree rent */
export const OPEN_TREE_MARGIN = 20_000_000;

/** Rent of the per-flow buffer account: (128 + 232,896) x 6,960 = 1,621,847,040 at profile V61 (lane ext4). */
export const PER_FLOW_BUFFER_RENT = (BUFFER_BYTES + 128) * 6_960;
/** the 20 per-flow receipts init_buffer creates at profile V61 (lane ext4): 16 fragment receipts x (128 + 80) x 6,960
 *  + 4 part receipts x (128 + 112) x 6,960 = 23,162,880 + 6,681,600, and measured in litesvm on 2026-11-04 (zk_shielded
 *  value_pool suite: vp_expire_lease moves the bond 10,000,000 + the receipts' rent = 39,844,480). The V48 value was
 *  measured on devnet 2026-10-05 (WP10b b12-reaper-live: 11,988,800 for 11 receipts), below its own derivation
 *  (16,425,600); no devnet measurement exists at V61. */
export const PER_FLOW_RECEIPTS_RENT = 29_844_480;

/**
 * What one flow may need at most from the relayer key (the budget's perFlowLamports): the rent it fronts (it comes back)
 * and its fees. A per-flow buffer: the buffer and its 20 receipts. Operator buffers (WP10c): the leased receipts, the
 * lease bond and two reservations, rent and bond (all back at the pool transaction or the clean abort); the buffer
 * itself is the operator's fixed capacity. D12, confirmed as D28 (founder 2026-11-08): + the aggregate's rent,
 * AGGREGATE_RENT 1,621,680, which the aggregation pays before the receipts' rent comes back in the same instruction.
 * + flowCostLamports, the fees (D29: 430,000).
 */
export function perFlowLamports(o: { operator: boolean; bufferRentLamports: number; flowCostLamports: bigint }): bigint {
  const rent = o.operator ? BigInt(PER_FLOW_RECEIPTS_RENT) + LEASE_BOND + 2n * (RES_RENT + RES_BOND) : BigInt(o.bufferRentLamports + PER_FLOW_RECEIPTS_RENT);
  return rent + BigInt(AGGREGATE_RENT) + o.flowCostLamports;
}

/**
 * Whether a verifier buffer with header flags `flags` (envelope.rs BUF_FLAGS, byte 48) is a per-flow buffer: not
 * protocol-owned (bit 0x02 clear). The stop-loss worth (chainWorth) and the reaper count and close these only. An
 * operator buffer reads 0x07 (initialised, protocol-owned, operator: lease.rs BufferHeader::operator): its rent is the
 * operator's fixed capital, made once and back only at close_operator_buffer, and is NOT in the worth, so the budget
 * (P01_V2_BUDGET_LAMPORTS) is the float left in the key once the buffers are made (review 2026-11-09: the runbook said
 * the opposite; devnet has run so since WP10c, scripts/bench/wp10d/worker.sh).
 */
export const isPerFlowBuffer = (flags: number): boolean => (flags & 2) === 0;

/**
 * What one live lease of this key holds out of it, for the stop-loss worth: the bond and the lamports its aggregate and
 * its receipts hold now, as read (`held`: the aggregate then the receipts, null for an account that does not exist).
 * Read, not PER_FLOW_RECEIPTS_RENT: the constant is litesvm's 6,960 lamports a byte; where a cluster charges less it
 * overstated the worth and the stop-loss tripped late (review 2026-11-09).
 */
export function liveLeaseWorth(held: readonly ({ lamports: number } | null)[]): bigint {
  return LEASE_BOND + held.reduce((s, a) => s + BigInt(a?.lamports ?? 0), 0n);
}

/**
 * Of the persisted jobs whose payload a live lease holds, the one the lease is kept for. A job is persisted before
 * its proof is checked and a buffer holds the proof and the records, not the statement: another submission can carry
 * the same payload under another statement. One candidate is taken as it is (its own checks refuse it later and the
 * hold then ends with it); of several, the first whose proof verifies (review 2026-11-09: it was the first match).
 */
export function leaseJob<T extends { ok: () => boolean }>(holding: readonly T[]): T | undefined {
  return holding.length > 1 ? holding.find((j) => j.ok()) : holding[0];
}

/** The relayer's nullifier view: every landed nullifier and both nullifiers of every flow in flight. */
export function nullifierView(landed: Iterable<string>, inFlight: ReadonlyMap<string, { nf2: string }>): Set<string> {
  const nfs = new Set(landed);
  for (const [nf1, f] of inFlight) { nfs.add(nf1); nfs.add(f.nf2); }
  return nfs;
}

/** The same view read live at check time: a cached relayer view must not keep the nullifiers of a flow that has
 * failed and left since (claim diagnosis F4, 2026-10-05: its retry was refused 'nullifier'). */
export function liveNullifiers(landed: ReadonlySet<string>, inFlight: ReadonlyMap<string, { nf2: string }>): Set<string> {
  const live = new Set<string>();
  live.has = (h: string) => {
    if (landed.has(h) || inFlight.has(h)) return true;
    for (const f of inFlight.values()) if (f.nf2 === h) return true;
    return false;
  };
  return live;
}

/** the reads of readVjsTail (the transactions through the connection's raw JSON-RPC, chain/txLogs.ts) */
export type TailRpc = Pick<Connection, 'getSignaturesForAddress' | 'rpcEndpoint'>;

/**
 * The confirmed VJS logs of the pool program from slot `lo` on (the open epoch, past the replica's completed epochs),
 * the transactions already read kept in `cache` by signature (entries older than `lo` dropped).
 * fix-2026-10-11 D2: every version is read (a v1 transaction naming the pool program made this read fail until the
 * epoch ended). A transaction that cannot be read still fails the whole read (no partial nullifier model), but only
 * once every other one of its batch is read and kept: the next read asks for that one alone.
 */
export async function readVjsTail(conn: TailRpc, lo: number, cache: Map<string, { slot: number; vjs: VjsLog[] }>, raw: RawRpcCall = rawRpcOfConnection(conn)): Promise<VjsLog[]> {
  for (const [k, v] of cache) if (v.slot < lo) cache.delete(k);
  const sigs: string[] = [];
  let before: string | undefined;
  for (;;) {
    // perf-2026-10-10: pages of TAIL_PAGE (the open epoch rarely holds more): a page of 1,000 took 300 ms against 89 ms
    // for 100 on devnet, plus its parse on the 0.25 vCPU worker; the same signatures are collected
    const page = await conn.getSignaturesForAddress(ZK_SHIELDED, { before, limit: TAIL_PAGE }, 'confirmed');
    if (page.length === 0) break;
    for (const it of page) if (!it.err && it.slot >= lo && !cache.has(it.signature)) sigs.push(it.signature);
    before = page[page.length - 1].signature;
    if (page[page.length - 1].slot < lo || page.length < TAIL_PAGE) break;
  }
  // perf-2026-10-10: the new transactions are read TAIL_READS at a time, not one round trip after the other
  let failed: unknown = null;
  for (let i = 0; i < sigs.length; i += TAIL_READS) {
    const r = await Promise.allSettled(sigs.slice(i, i + TAIL_READS).map(async (sig) => {
      // WP10c live flood: a signature listed at 'confirmed' may not be served by getTransaction yet; skipping it left
      // a just-landed VJS out of the witness (9123): ask again before giving up on it
      let t = await readTxLogs(raw, sig, 'confirmed');
      for (let k = 0; !t && k < 4; k++) { await new Promise((r) => setTimeout(r, 300)); t = await readTxLogs(raw, sig, 'confirmed'); }
      if (!t || t.err) return;
      cache.set(sig, { slot: t.slot, vjs: poolLogsOf(t.logMessages).filter((l): l is VjsLog => l.kind === 'vjs') });
    }));
    for (const x of r) if (x.status === 'rejected' && !failed) failed = x.reason;
  }
  if (failed) throw failed;
  return [...cache.values()].flatMap((v) => v.vjs);
}

export function createService(c: ServiceConfig): Service {
  if (c.rpcUrls.length === 0) throw new Error('no RPC endpoint configured');
  const w = loadV2WasmInline();
  const meter = newMeter();
  const rpcs = c.rpcUrls.map((u, i) => connectionRpc(`endpoint-${i}`, u, () => meter));
  const conn: Connection = rpcs[0].connection;
  // WP10c: a worker with a store keeps the records it served across restarts
  const records = c.store ? persistentRecordStore(c.store) : memoryRecordStore();
  // w1fix: every mirror read with a timeout, tries and one log line per failure (mirror/rpcSource.ts rawRpcOf)
  const mirrorRaw = c.mirrorRaw ?? rawRpcOf(c.rpcUrls[0], { log: c.log });
  const mirror = createMirror(rpcEpochSource(connectionMirrorRpc({ rpcEndpoint: c.rpcUrls[0] }, mirrorRaw), { epochSlots: c.epochSlots, firstSlot: c.firstSlot, records, program: ZK_SHIELDED }), c.store);
  const replica = new PoolReplica(new NoteHashes(w));
  const sufficientDepositors = envelopeCrowdCheck(replica, pdas.config(c.era).toBytes());
  // verify9-2026-10-18: the windows already on the volume count as pulled (a restart is ready at once)
  const store = c.store;
  const follow = c.catchUp ? createCatchUp(replica, mirror, { ...c.catchUp, log: c.log, held: store ? () => heldWindows(store) : undefined }) : undefined;
  const submitter = c.signer.publicKey.toBytes();
  const inFlight = new Map<string, { vOut: bigint; fee: bigint; nf2: string }>();

  async function catchUp() { await replica.pull(mirror); }
  // the confirmed VJS logs after the replica's completed epochs, cached by signature
  const tailTx = new Map<string, { slot: number; vjs: VjsLog[] }>();
  const vjsTail = () => readVjsTail(conn, c.firstSlot + Number(replica.nextEpoch) * c.epochSlots, tailTx);
  async function cfgRead() {
    const a = await conn.getAccountInfo(pdas.config(c.era), 'confirmed');
    if (!a) throw new Error('v2 config missing');
    return parseConfig(new Uint8Array(a.data));
  }

  const operatorPool = c.operatorBuffers?.length ? createOperatorPool(c.operatorBuffers) : null;
  // D25, review 2026-11-09: what each lease kept at a restart holds out of the key (bond, receipts or aggregate, the two
  // reservations), by job id, until its job takes the buffer (the runner counts it from then) or the lease is released:
  // the budget's worth must not read that much low while the job waits (it was shed as 'budget' on a float near its floor)
  const keptOut = new Map<string, bigint>();
  let stopped = false;
  const perFlow = perFlowLamports({ operator: !!operatorPool, bufferRentLamports: c.bufferRentLamports, flowCostLamports: c.abuse?.flowCostLamports ?? DEFAULT_ABUSE.flowCostLamports });
  async function canSpend(amount: bigint): Promise<boolean> {
    const bal = BigInt(await conn.getBalance(c.signer.publicKey, 'confirmed'));
    const running = BigInt(c.operatorBuffers?.length || (c.abuse?.maxRunning ?? DEFAULT_ABUSE.maxRunning));
    return canSpendRule(bal, amount, { stopLoss: c.budget?.stopLossWorthLamports ?? 0n, floor: c.budget?.floorLamports ?? 0n, running, perFlow });
  }
  const runner = createChainRunner({
    rpcs: c.wrapRpc ? rpcs.map((r, i) => c.wrapRpc!(r, i)) : rpcs, signer: c.signer, bufferRentLamports: c.bufferRentLamports, receiptsRentLamports: PER_FLOW_RECEIPTS_RENT,
    aggregateRentLamports: AGGREGATE_RENT, nftRentLamports: NFT_RENT,
    digest: (s) => w.vjs_digest(s.proof, s.statement, ZK_SHIELDED.toBytes(), submitter, PROFILE_V61),
    alt: c.altAddress ? (() => { const a = c.altAddress!; let p: Promise<AddressLookupTableAccount | null> | null = null; return () => (p ??= conn.getAddressLookupTable(a).then((r) => r.value)); })() : undefined,
    nfModel: async (g) => { await catchUp(); return nfModelWithTail(replica, g, await vjsTail()); },
    async rowOf(tLo) {
      const cfg = await cfgRead();
      const t = await conn.getAccountInfo(new PublicKey(cfg.cptable), 'confirmed');
      if (!t) throw new Error('checkpoint table missing');
      // the replica's checkpoints, or the chain's table for a row the replica has not pulled yet (the wallet's mirror
      // may be ahead of this worker)
      return rowOfTable(replica.checkpoints, new Uint8Array(t.data), tLo);
    },
    pa: () => readPoolAccounts(conn, c.era),
    // run2 relayer (task 4): the pool transaction's compute budget, from the config as it is now
    vjsBudget: async () => (await cfgRead()).vjsBudget,
    // speed2-2026-10-15 item 2: the era is this worker's, so a flow's reservations are read while the pool accounts are
    era: c.era,
    spareBuffer: c.operatorBuffers?.length ? false : c.spareBuffer, onStage: c.onStage, stageCommitment: c.stageCommitment,
    operatorPool: operatorPool ?? undefined,
    account: async (k) => { const a = await conn.getAccountInfo(k, 'confirmed'); return a && a.lamports > 0 ? new Uint8Array(a.data) : null; },
    slot: async () => BigInt(await conn.getSlot('confirmed')),
    window: async () => (await cfgRead()).windowSlots,
    resBondCeiling: c.resBondCeiling,
    // a grown bond leaves the key only when every running flow still has its planned float (the canSpend rule)
    canHold: (extra) => canSpend(extra),
    log: c.log, rebroadcastMs: c.rebroadcastMs, stageWriteBytes: c.stageWriteBytes, sendAttempts: c.sendAttempts,
    // D25: the pool transactions' journal in the worker's durable store (a restart never sends one beside another)
    journal: c.store,
    maxPriorityFeeLamports: c.abuse?.maxPriorityFeeLamports ?? DEFAULT_ABUSE.maxPriorityFeeLamports,
    precheck: async (st, recipient) => {
      // perf-2026-10-10: the nullifier set (replica and open-epoch tail) is read while the accounts are, and the slot
      // with the accounts the config names; the checks below are the same
      const modelP = catchUp().then(() => vjsTail()).then((tail) => nfModelWithTail(replica, Number(st.g), tail));
      modelP.catch(() => {});
      const cfgA = await conn.getAccountInfo(pdas.config(c.era), 'confirmed');
      if (!cfgA || !cfgA.owner.equals(ZK_SHIELDED)) return 'era';
      const config = new Uint8Array(cfgA.data);
      const pc = parseConfig(config);
      const params = paramsFromConfig(config);
      const profile = envelopeRelayProfile(params, c.requireEnvelopeProfile);
      if (profile === 'mismatch') return 'envelope-profile';
      // audit 2026-12-04 (R-2): a payout's recipient is read in the same batch (no RPC call more), and a payout whose
      // recipient was not handed over is refused (the runner always hands it over)
      if (st.vOut > 0n && !recipient) return 'recipient';
      const payee = st.vOut > 0n ? recipient : undefined;
      const [[cpt, tree, q, rcp], slotN] = await Promise.all([
        conn.getMultipleAccountsInfo([new PublicKey(pc.cptable), pdas.tree(c.era, Number(st.g)), new PublicKey(pc.queue), ...(payee ? [payee] : [])], 'confirmed'),
        conn.getSlot('confirmed'),
      ]);
      const slot = BigInt(slotN);
      if (!cpt || !q) return 'row';
      const treeBytes = tree ? new Uint8Array(tree.data) : null;
      const recipientView = payee ? {
        key: payee.toBase58(),
        account: rcp ? { owner: rcp.owner.toBase58(), executable: rcp.executable, lamports: BigInt(rcp.lamports), dataLen: rcp.data.length } : null,
        poolKeys: vjsRefusedRecipients(c.era, pc, treeBytes, Number(st.g), c.signer.publicKey),
        program: ZK_SHIELDED.toBase58(),
      } : undefined;
      const model = await modelP;
      const seen = new Set(model.leaves.map(([v]) => hexOf(v)));
      const table = new Uint8Array(cpt.data);
      const reason = precheck(st, { config, cptable: table, tree: treeBytes, queue: new Uint8Array(q.data), slot, spent: (nf) => seen.has(hexOf(nfValue(nf))), recipient: recipientView }, BigInt(c.headroomSlots ?? 150));
      if (reason || profile === 'historical') return reason;
      if (!cpt.owner.equals(ZK_SHIELDED)) return 'row';
      const index = rowIndexOf(table, st.tLo);
      const row = index === null ? null : readRow(table, index);
      return row && sufficientDepositors(st, row.ts, params.maturitySeconds) ? null : 'envelope-crowd';
    },
  });

  const relayer = createRelayer({
    endpoints: rpcs.map((r) => r.name),
    requireEnvelopeProfile: c.requireEnvelopeProfile,
    transport: {
      async runFlow(sub, opts) {
        records.put(sub.records); // the mirror serves them by hash; the wallet checks them against the landed log
        const id = Buffer.from(sub.statement.subarray(32, 64)).toString('hex');
        const st = { vOut: readU64le(sub.statement, 8 * 21), fee: readU64le(sub.statement, 8 * 22), nf2: Buffer.from(sub.statement.subarray(64, 96)).toString('hex') };
        inFlight.set(id, st);
        try { return await runner.runFlow(sub, opts); } finally { inFlight.delete(id); }
      },
      // Audit 2026-12-04 (R-1, R-3): an envelope relay serves neither migrate_v1 nor sweep_migrate. An envelope pool
      // holds no v1 note, the mainnet program does not compile the two instructions (lib.rs, cfg(not(mainnet))), and a
      // request that can only fail fed the breaker and the loss cap the payments share. Left out here, the relayer
      // answers 'not served' before any admission or outcome (relayer/index.ts handleMigration, handleSweep).
      ...(c.requireEnvelopeProfile ? {} : {
        runMigration: (m: MigrationRequest) => runner.runMigration!(m),
        heldAt: async (pda: PublicKey) => BigInt(await conn.getBalance(pda, 'confirmed')),
        runSweep: (era: bigint, x: Uint8Array) => runner.runSweep!(era, x),
      }),
      position: (id) => operatorPool?.position(id) ?? null,
      landedBefore: (id) => runner.landedBefore!(id),
      // D25, review 2026-11-09: a job that ended without taking the lease kept for it: the lease is released now
      ended: (id) => { void operatorPool?.drop(id); },
    },
    view: async () => {
      await catchUp();
      const nfs = liveNullifiers(replica.nullifiers, inFlight);
      return readRelayerView(conn, { era: c.era, pool: pdas.config(c.era), nullifiers: () => nfs, inFlight: () => [...inFlight.values()], stageSlots: 10n, marginSlots: 20n,
        requireEnvelopeProfile: c.requireEnvelopeProfile,
        envelopeCrowd(st, maturity) {
          const cp = replica.checkpoints.find(checkpoint => checkpoint.slot === st.tLo);
          return !!cp && st.g <= BigInt(cp.tree) && sufficientDepositors(st, cp.unixTs, maturity);
        },
        canOpenNextTree: BigInt(await conn.getBalance(c.signer.publicKey, 'confirmed')) >= BigInt(NFT_RENT + OPEN_TREE_MARGIN) + (c.budget?.floorLamports ?? 0n) + (c.budget?.stopLossWorthLamports ?? 0n) + BigInt(c.operatorBuffers?.length || 1) * perFlow });
    },
    verifyProof: (s) => w.vjs_verify(s.proof, s.statement, ZK_SHIELDED.toBytes(), submitter, PROFILE_V61),
    claimOk: (s) => (c.altAddress ? claimSigOk(s, (x) => w.vjs_digest(x.proof, x.statement, ZK_SHIELDED.toBytes(), submitter, PROFILE_V61)) : !s.claimSig && s.statement.subarray(8 * 28, 8 * 33).every((b) => b === 0)),
    rng: platformCsprng, epochSlots: BigInt(c.epochSlots), store: c.store ?? new MemoryStore(), log: c.log, relayerKey: c.signer.publicKey, abuse: c.abuse, slotMs: c.slotMs,
    discreetHeadroomSlots: BigInt(c.headroomSlots ?? 150),
    ready: follow?.ready,
    budget: {
      balance: async () => BigInt(await conn.getBalance(c.signer.publicKey, 'confirmed')),
      lockedRent: () => runner.lockedRent!() + [...keptOut.values()].reduce((x, y) => x + y, 0n),
      // the stop-loss reads the chain: the key's balance and the rent of every open per-flow buffer of the key, held by
      // this instance, another one, or a killed one the reaper has not closed yet (all of it comes back to the key)
      chainWorth: async () => {
        // perf-2026-10-10: every read at once (they were one after the other); the same sum, and any read error still
        // rejects (the caller fails closed)
        const [bal, accs, res, leases] = await Promise.all([
          conn.getBalance(c.signer.publicKey, 'confirmed'),
          conn.getProgramAccounts(VERIFIER_V2, {
            commitment: 'confirmed', dataSlice: { offset: 48, length: 1 },
            filters: [{ dataSize: BUFFER_BYTES }, { memcmp: { offset: 8, bytes: c.signer.publicKey.toBase58() } }],
          }),
          // WP10c: the reservations this key paid (rent and bond) and the bond and receipts of its live operator leases
          operatorPool ? conn.getProgramAccounts(ZK_SHIELDED, { commitment: 'confirmed', dataSlice: { offset: 0, length: 0 }, filters: [{ dataSize: RES_BYTES }, { memcmp: { offset: 16, bytes: c.signer.publicKey.toBase58() } }] }) : [],
          operatorPool ? conn.getMultipleAccountsInfo(operatorPool.buffers.map((b) => pdas.lease(b)), 'confirmed') : [],
        ]);
        // per-flow buffers only: an operator buffer's rent is fixed capital outside the worth (isPerFlowBuffer)
        let worth = BigInt(bal) + accs.filter((a) => isPerFlowBuffer(a.account.data[0])).reduce((s, a) => s + BigInt(a.account.lamports), 0n);
        worth += res.reduce((s, a) => s + BigInt(a.account.lamports), 0n);
        // D12: a live lease holds its receipts until its aggregation and its aggregate after it (the receipts' rent is
        // then back in the balance): the aggregate and the receipts of each live lease are read to count what is really
        // out. Review 2026-11-09: the receipts' own lamports, not the constant PER_FLOW_RECEIPTS_RENT (29,844,480 at
        // 6,960 lamports a byte): on a cluster that charges less the constant overstated the worth, so the stop-loss
        // tripped late (8,061,440 per live lease at 5,080 a byte)
        const live = operatorPool ? leases.flatMap((d, i) => { const l = d ? decodeLease(new Uint8Array(d.data)) : null; return l?.leased ? [[aggregateOf(operatorPool.buffers[i], l.nonce), ...receiptsOf(operatorPool.buffers[i], l.nonce)]] : []; }) : [];
        for (const keys of live) worth += liveLeaseWorth(await conn.getMultipleAccountsInfo(keys, 'confirmed'));
        return worth;
      },
      perFlowLamports: perFlow,
      // a spare buffer is made after each flow with no flow reserving it: keep one more flow's need free for it
      floorLamports: (c.budget?.floorLamports ?? 0n) + (c.spareBuffer ? perFlow : 0n),
      stopLossWorthLamports: c.budget?.stopLossWorthLamports,
      maxWaitMs: c.budget?.maxWaitMs,
    },
  });
  let ticking = false;
  const ticker = (c.tickMs ?? 2_000) > 0 ? setInterval(() => {
    if (ticking) return;
    ticking = true;
    void conn.getSlot('confirmed').then((slot) => relayer.tick(BigInt(slot))).catch((e) => c.log?.(`tick: ${(e as Error).message.slice(0, 120)}`)).finally(() => { ticking = false; });
  }, c.tickMs ?? 2_000) : null;
  (ticker as { unref?: () => void } | null)?.unref?.();

  // the orphan-buffer reaper: per-flow buffers of this key (authority at header offset 8, not protocol-owned)
  async function reap(): Promise<{ closed: number; lamports: number }> {
    const accs = await conn.getProgramAccounts(VERIFIER_V2, {
      commitment: 'confirmed', dataSlice: { offset: 0, length: 64 },
      filters: [{ dataSize: BUFFER_BYTES }, { memcmp: { offset: 8, bytes: c.signer.publicKey.toBase58() } }],
    });
    const perFlowBufs = accs.filter((a) => isPerFlowBuffer(a.account.data[48]));
    // the book forgets what is no longer on chain (a pool transaction that landed while its confirmation failed)
    const onChain = new Set(perFlowBufs.map((a) => a.pubkey.toBase58()));
    runner.forget!([...runner.lockedBuffers!()].filter((k) => !onChain.has(k) && !runner.liveBuffers!().has(k)));
    const closedKeys: string[] = [];
    const r = await reapOrphans({
      listBuffers: async () => perFlowBufs.map((a) => ({ pubkey: a.pubkey, lamports: a.account.lamports })),
      createdSlot: async (b) => {
        const sigs = await conn.getSignaturesForAddress(b, { limit: 1_000 }, 'confirmed');
        return sigs.length ? sigs[sigs.length - 1].slot : null;
      },
      slot: () => conn.getSlot('confirmed'),
      close: async (b) => {
        // D12: an orphan aggregated before its flow stopped holds its aggregate, not its receipts
        const agg = await conn.getAccountInfo(aggregateOf(b), 'confirmed');
        const lt = await conn.getLatestBlockhash('confirmed');
        const tx = signedWithLimit(c.signer, lt, closePerFlow(c.signer.publicKey, b, !!agg && agg.lamports > 0));
        const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
        const res = await conn.confirmTransaction({ signature: sig, ...lt }, 'confirmed');
        if (res.value.err) throw new Error(`close_per_flow: ${JSON.stringify(res.value.err)}`);
        closedKeys.push(b.toBase58());
        return sig;
      },
      live: () => runner.liveBuffers!(),
      minAgeSlots: c.reapMinAgeSlots ?? 3_000,
      log: c.log,
    });
    runner.forget!(closedKeys);
    // WP10c: the key's own reservations left by a flow that did not land, once expired
    await reapReservations({
      list: async () => (await conn.getProgramAccounts(ZK_SHIELDED, {
        commitment: 'confirmed', filters: [{ dataSize: RES_BYTES }, { memcmp: { offset: 16, bytes: c.signer.publicKey.toBase58() } }],
      })).flatMap((a) => { const d = decodeReservation(new Uint8Array(a.account.data)); return d ? [{ pubkey: a.pubkey, expiry: d.expiry, lamports: a.account.lamports }] : []; }),
      slot: () => conn.getSlot('confirmed'),
      quietSlots: async () => RES_QUIET_WINDOWS * (await cfgRead()).windowSlots,
      expire: async (res) => {
        const lt = await conn.getLatestBlockhash('confirmed');
        const tx = signedWithLimit(c.signer, lt, vpExpireReservation(c.signer.publicKey, c.era, res, c.signer.publicKey));
        const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
        const out = await conn.confirmTransaction({ signature: sig, ...lt }, 'confirmed');
        if (out.value.err) throw new Error(`vp_expire_reservation: ${JSON.stringify(out.value.err)}`);
        return sig;
      },
      log: c.log,
    }).catch((e) => c.log?.(`reaper: reservations: ${(e as Error).message.slice(0, 120)}`));
    return { closed: r.closed, lamports: r.lamports };
  }
  let reaping = false;
  const reapSafe = () => {
    if (reaping) return;
    reaping = true;
    void reap().catch((e) => c.log?.(`reaper: ${(e as Error).message.slice(0, 120)}`)).finally(() => { reaping = false; });
  };
  const reapEvery = c.reapEveryMs ?? 300_000;
  const reaper = reapEvery > 0 ? setInterval(reapSafe, reapEvery) : null;
  (reaper as { unref?: () => void } | null)?.unref?.();
  if (reapEvery > 0) reapSafe(); // a restarted relayer gives back what its previous run left open
  follow?.start();

  return {
    relayer, mirror, submitter, meter, catchUp: follow,
    stop: () => { stopped = true; if (ticker) clearInterval(ticker); if (reaper) clearInterval(reaper); follow?.stop(); },
    warm: () => runner.warm!(), closeSpare: () => runner.closeSpare!(), reap,
    canSpend,
    async recover() {
      let released = 0;
      let kept = 0;
      const me = c.signer.publicKey;
      // D25: the persisted jobs (read here, taken by resume() below), each with its buffer payload; the pool-transaction
      // journal of a job no longer persisted is dropped (the job ended, or was refused at its intake)
      const jobs: { id: string; payload: Uint8Array; ok: () => boolean; nfs: [Uint8Array, Uint8Array] }[] = [];
      if (store) {
        const keys = await store.keys();
        const ids = new Set(keys.filter((k) => k.startsWith('job:')).map((k) => k.slice(4)));
        for (const k of keys) if (k.startsWith('pool:') && !ids.has(k.slice(5))) await store.delete(k).catch(() => {});
        if (operatorPool) {
          for (const k of keys) {
            if (!k.startsWith('job:')) continue;
            const v = await store.get(k);
            if (!v) continue;
            try {
              const sub = decodeSubmission(fromHex(new TextDecoder().decode(v)));
              if (sub.kind !== 'real') continue;
              const st = decodeStatement(sub.statement);
              jobs.push({
                id: jobIdOf(sub.statement), payload: bufferPayload(sub.proof, sub.records), nfs: [st.nf1, st.nf2],
                ok: () => { try { return w.vjs_verify(sub.proof, sub.statement, ZK_SHIELDED.toBytes(), submitter, PROFILE_V61); } catch { return false; } },
              });
            } catch { /* not a submission: resume() refuses it */ }
          }
        }
      }
      /** the clean abort of the lease `nonce` of b while it is still this key's and live (bond and what it holds back) */
      async function release(b: PublicKey, nonce: bigint): Promise<boolean> {
        const a = await conn.getAccountInfo(pdas.lease(b), 'confirmed');
        const l = a ? decodeLease(new Uint8Array(a.data)) : null;
        if (!l?.leased || !l.lessee.equals(me) || l.nonce !== nonce) return false;
        // D12: a lease whose flow stopped after its aggregation holds the aggregate, not the receipts
        const agg = await conn.getAccountInfo(aggregateOf(b, l.nonce), 'confirmed');
        const lt = await conn.getLatestBlockhash('confirmed');
        const tx = signedWithLimit(c.signer, lt, releaseLease(me, b, l.nonce, !!agg && agg.lamports > 0));
        const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
        await conn.confirmTransaction({ signature: sig, blockhash: lt.blockhash, lastValidBlockHeight: lt.lastValidBlockHeight }, 'confirmed');
        c.log?.(`recover: released the lease ${l.nonce} of ${b.toBase58().slice(0, 8)} (${sig})`);
        return true;
      }
      /**
       * Review 2026-11-09: resolves once the chain's block height is past `h` (read every 2 s; a failed read is read
       * again; never rejects, so a buffer is not lent early), or when the service stops.
       */
      const pastHeight = (h: number) => new Promise<void>((done) => {
        const again = () => {
          if (stopped) { done(); return; }
          void conn.getBlockHeight('confirmed').then((x) => x > h, () => false).then((ok) => {
            if (ok) done();
            else { const t = setTimeout(again, 2_000); (t as { unref?: () => void }).unref?.(); }
          });
        };
        again();
      });
      const slot = jobs.length ? BigInt(await conn.getSlot('confirmed')) : 0n;
      const keptIds: string[] = [];
      let height: number | null = null;
      for (const b of c.operatorBuffers ?? []) {
        const a = await conn.getAccountInfo(pdas.lease(b), 'confirmed');
        const l = a ? decodeLease(new Uint8Array(a.data)) : null;
        if (!l?.leased || !l.lessee.equals(me)) continue;
        // Review 2026-11-09: the killed worker's transactions may still be in flight for a blockhash life, and a chunk
        // write names no lease nonce: one landing after this buffer went to ANOTHER job would overwrite that job's
        // chunk. The buffer cools (it goes to no job but the one it is kept for) until the block height has passed a
        // blockhash life from here
        if (operatorPool) {
          height ??= await conn.getBlockHeight('confirmed');
          operatorPool.cool(b, pastHeight(height + BLOCKHASH_LIFE_BLOCKS + JOURNAL_EXPIRY_MARGIN_BLOCKS));
          c.log?.(`recover: the buffer ${b.toBase58().slice(0, 8)} cools for a blockhash life (its lease was live)`);
        }
        // D25: a lease that holds the chunks of a persisted job, with time left, stays for that job, which resumes the
        // flow in it; the hold ends with the job (taken, or released when the job ends without it: Relayer ended)
        if (operatorPool && jobs.length && l.expiry >= slot + BigInt(RESUME_MIN_SLOTS)) {
          const data = await conn.getAccountInfo(b, 'confirmed');
          // review 2026-11-09: a job is persisted before its proof is checked, and the buffer holds the proof and the
          // records, not the statement: of several jobs whose payload the lease holds, the one whose proof verifies
          const holding = data ? jobs.filter((j) => holdsPayload(new Uint8Array(data.data), j.payload)) : [];
          const job = leaseJob(holding);
          const nonce = l.nonce;
          if (job) {
            // what the lease holds out of the key, for the budget's worth while the job has not taken it yet
            const [agg, r1, r2] = await conn.getMultipleAccountsInfo([aggregateOf(b, nonce), reservationPda(c.era, job.nfs[0]), reservationPda(c.era, job.nfs[1])], 'confirmed');
            const mine = (x: typeof r1) => { const d = x ? decodeReservation(new Uint8Array(x.data)) : null; return !!d && d.payer.equals(me); };
            const out = LEASE_BOND + BigInt(agg && agg.lamports > 0 ? AGGREGATE_RENT : PER_FLOW_RECEIPTS_RENT) + BigInt([r1, r2].filter(mine).length) * (RES_RENT + RES_BOND);
            const id = job.id;
            if (operatorPool.hold(b, id, RESUME_HOLD_MS, async () => { keptOut.delete(id); await release(b, nonce).catch(() => false); }, () => { keptOut.delete(id); })) {
              keptOut.set(id, out);
              keptIds.push(id);
              c.log?.(`recover: kept the lease ${nonce} of ${b.toBase58().slice(0, 8)} for its job`);
              kept++;
              continue;
            }
          }
        }
        if (await release(b, l.nonce)) released++;
      }
      if ('load' in records) await (records as { load(): Promise<number> }).load();
      const resumed = await relayer.resume(keptIds);
      return { released, resumed, kept };
    },
  };
}
