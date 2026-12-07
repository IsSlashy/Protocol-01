/**
 * The chain side of one relayed VJS (Node only): tx A (per-flow buffer), the 61
 * chunk writes fanned out over several RPC endpoints (lever 1; each provider's
 * terms of service are an open item), the 16 fragments and 4 phase-2 parts in
 * parallel, the aggregation (D12: one transaction that turns the 20 receipts
 * into the one aggregate the pool transaction names), the stage writes, then vp_vjs. Every stage waits for its
 * transactions at `confirmed` through a WebSocket signature subscription
 * (lever 3), never HTTP polling. Every signature is the relayer's own key.
 */
import { openTreeIxs } from '../chain/admin';
import { createPrivateKey, sign as edSign } from 'node:crypto';
import { Keypair, PublicKey, Transaction, TransactionMessage, VersionedTransaction, type AddressLookupTableAccount, type TransactionInstruction } from '@solana/web3.js';
import { compileV1, encodeV1, type Lifetime } from '../chain/txv1';
import { withCuLimit } from '../chain/cuLimits';
import { decodeStatement, type Statement } from '../vjs';
import { bufferPayload } from '../vjs';
import { planFlow, stageWrites } from '../chain/flow';
import { aggregateOf, closePerFlow, ed25519Ix, initPerFlowBuffer, LAUNCH_VJS_BUDGET, receiptsOf, sameVjsBudget, vjsBudgetIxs, vjsPriorityFee, VJS_BUDGET_ERROR, vpMigrateV1, vpSweepMigrate, type PoolAccounts, type VjsBudget } from '../chain/ix';
import { pkFromLimbs } from '../vjs';
import type { MigrationRequest } from '../migrate';
import { stagePayload, type NfModel } from '../chain/nft';
import type { Submission } from './submission';
import type { FlowTransport } from './index';
import { decodeLease, decodeReservation, LEASE_BOND, leaseBuffer, OPERATOR_LEASE_MAX_SLOTS, releaseLease, RES_BOND, RES_BOND_MAX, RES_RENT, reservationPda, takeoverBond, vpReserve, type LeaseState } from '../chain/operator';
import type { KeyValueStore } from '../vault';
import { CHUNKS_FULL, holdsPayload, isWritten, RESUME_MIN_SLOTS, trustedReceipts, writtenChunks, type ResumeState } from './resume';
import { FRAGMENTS } from '../constants';
import { MAX_POOL_PRIORITY_FEE_LAMPORTS } from './guards';
import { assertPriorityFee } from './priorityFee';
import { pdas } from '../chain/ix';
import type { OperatorPool } from './operatorPool';

export interface RpcLike {
  readonly name: string;
  latestBlockhash(): Promise<Lifetime>;
  sendRaw(tx: Uint8Array): Promise<string>;
  /** resolves once the signature is `confirmed` (or `processed` when asked; WebSocket subscription); rejects on a transaction error */
  confirmed(signature: string, level?: 'processed' | 'confirmed'): Promise<void>;
  /** WP10c: the status of a signature already sent ('ok' landed, 'err' landed and failed, null unknown) */
  status?(signature: string): Promise<'ok' | 'err' | null>;
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
/** base58 of bytes (a transaction signature) */
export function b58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = '';
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; out = '1' + out; }
  return out;
}
/** errors the program gave about the transaction itself: never retried */
const PROGRAM_ERROR = /custom program error|InstructionError|"Custom"/;
/** a program error of code `code` in a transaction error, as the RPC (JSON) or the runner (text) phrases it */
export const customCode = (m: string, code: number): boolean => new RegExp(`"Custom":${code}(?!\\d)|Custom\\(${code}\\)`).test(m);
/**
 * run2 relayer (task 4): after the pool transaction fails with VJS_BUDGET_ERROR, the runner reads the config's budget
 * up to BUDGET_READS times, BUDGET_READ_MS apart (about a slot: the apply may be processed and not yet confirmed),
 * and sends again only with a budget that differs from the refused one; at most 2 such resends per flow.
 */
export const BUDGET_READS = 5;
export const BUDGET_READ_MS = 400;
/** run2 relayer (task 6): blockhash reads before a transaction built twice gives up, and the signatures remembered */
export const FRESH_TRIES = 10;
export const SENT_MAX = 8_192;
/** a legacy (and v0) transaction's wire limit, the 1,232-byte packet */
export const LEGACY_MAX_WIRE_BYTES = 1_232;

export interface ChainRunnerConfig {
  rpcs: readonly RpcLike[];
  signer: Keypair;
  pa: () => Promise<PoolAccounts>;
  nfModel: (g: number) => Promise<NfModel>;
  /** checkpoint-table row of the statement's t_lo */
  rowOf: (tLo: bigint) => Promise<bigint>;
  /** statement digest (wasm vjs_digest with deployment = zk_shielded, submitter = signer) */
  digest: (s: Submission) => Uint8Array;
  bufferRentLamports: number;
  /** rent of the 11 per-flow receipts init_buffer creates with the buffer (they close with it); counted in lockedRent */
  receiptsRentLamports?: number;
  /**
   * D12: rent of the aggregate receipt (chain/ix.ts AGGREGATE_RENT). The aggregation pays it and gets the receipts'
   * rent back in the same instruction, so from then on a flow holds this instead of receiptsRentLamports
   */
  aggregateRentLamports?: number;
  /** rent of a nullifier tree account (224,144 bytes), paid when the relayer opens the next tree itself (SD 8 check 5) */
  nftRentLamports?: number;
  /** per-stage timing hook for the bench (ms) */
  onStage?: (stage: FlowStage, ms: number) => void;
  /** test and bench hook: every transaction sent, with its endpoint and wire size */
  onSend?: (rpc: string, ixs: TransactionInstruction[], wireBytes: number) => void;
  /**
   * The pool's address lookup table (created once by the operator, WP10): a claim's pool transaction carries the
   * Ed25519 precompile instruction and only fits 1,232 bytes as a v0 transaction through it. Without it a claim is refused.
   */
  alt?: () => Promise<AddressLookupTableAccount | null>;
  /**
   * WP10b (founder point 42.2): keep one per-flow buffer made ahead (relayer key as authority, nothing of any sender),
   * so a flow starts with its chunks and tx A leaves the critical path. For a long-running relayer only: a spare left
   * by a process that stops holds its rent until closePerFlow (closeSpare, or scripts/bench/wp10/reclaim.mts).
   */
  spareBuffer?: boolean;
  /** a recent blockhash serves every transaction for this long (default 20 s, well inside its ~150-block life) */
  blockhashMaxAgeMs?: number;
  /**
   * WP10b opt-in: the chunk, stage, verify and aggregation (D12) transactions wait for `processed` only, so the next
   * stage starts a slot or two earlier. Tx A and vp_vjs keep `confirmed`. A dropped fork then fails the flow (vp_vjs
   * refuses), which the wallet retries; no value moves before vp_vjs. Default `confirmed`.
   */
  stageCommitment?: 'processed' | 'confirmed';
  /**
   * WP10c (founder point 45): the operator buffers this key reuses (lease at tx A, released by the pool transaction
   * or by a clean abort). Without it the flow makes a per-flow buffer (a self-submitting wallet's one-time key).
   */
  operatorPool?: OperatorPool;
  /** WP10c: raw account read (lease records, reservations); null when the account does not exist */
  account?: (k: PublicKey) => Promise<Uint8Array | null>;
  /** WP10c: the current slot (an expired reservation is taken over) */
  slot?: () => Promise<bigint>;
  /**
   * P-2: the proof window W in slots (the pool config), read only when an expired reservation is taken over. With it
   * the bond of a takeover is exact; without it the larger case is assumed.
   */
  window?: () => Promise<bigint>;
  /**
   * P-2: the largest bond this key posts for ONE nullifier (default: the program's largest, so no nullifier is refused).
   * A reservation that asks more stops the flow before any transaction: the bond is lost when the flow does not land.
   */
  resBondCeiling?: bigint;
  /**
   * P-2: asked before anything is sent when the two reservations take more than two rents and two base bonds (the
   * float a flow is planned with): may the key hold these extra lamports for the life of the flow? false stops it.
   */
  canHold?: (extraLamports: bigint) => Promise<boolean>;
  /** WP10c: a transaction not confirmed after this long is sent again as is (same signature; default 8,000 ms, 0 = never) */
  rebroadcastMs?: number;
  /** WP10c: attempts per transaction when a failure is not a program error (re-signed with a fresh blockhash; default 3) */
  sendAttempts?: number;
  /** WP10c: operator events (lease, release, retry), no submission data */
  log?: (line: string) => void;
  /**
   * WP10c item 3: every vp_vjs precondition on the chain as it is now; a reason refuses the flow before any transaction.
   * Audit 2026-12-04 (R-2): `recipient`, the payout's public recipient, is handed over whenever v_out > 0.
   */
  precheck?: (st: Statement, recipient?: PublicKey) => Promise<string | null>;
  /** test hook: the stage write size (default chain/flow.ts STAGE_WRITE_BYTES) */
  stageWriteBytes?: number;
  /**
   * run2 relayer (task 4, ops-2 finding 5): the pool transaction's compute budget as the config holds it now (P_CULIM,
   * P_CUPRICE; vp_vjs refuses any other with VJS_BUDGET_ERROR). Read once per flow while its aggregation lands, and
   * again after a VJS_BUDGET_ERROR, never cached: every flow sends the config's live values, the same for all flows,
   * and a vp_config_apply that changes them costs at most the flows in flight one refused pool transaction each.
   * Absent: pa().vjsBudget, else the launch values.
   */
  vjsBudget?: () => Promise<VjsBudget>;
  /**
   * run2 relayer (D25): the worker's durable store (the server's FileStore). Before a pool transaction is sent, its
   * signature and the last block height of its blockhash go in under `pool:<job id>`; a restarted worker that runs the
   * job again first waits for those signatures to land or expire, so a pool transaction already sent is never sent a
   * second time beside it. Removed when the flow ends.
   */
  journal?: KeyValueStore;
  /** run2 relayer (D25): a live lease with fewer slots left than this is released and leased again, not resumed */
  resumeMinSlots?: number;
  /**
   * run2 relayer review (2026-11-09): the most priority fee one flow's pool transactions may cost in all (lamports,
   * ceil(P_CULIM x P_CUPRICE / 1,000,000) each; default guards.ts MAX_POOL_PRIORITY_FEE_LAMPORTS). P_CUPRICE has no
   * bound on chain and comes from an RPC read: past this the pool transaction is not sent and the flow is cut.
   * Audit 2026-12-04 (R-1): also the most priority fee any one transaction the runner signs may carry.
   */
  maxPriorityFeeLamports?: bigint;
  /** test hook: the longest wait of priorPool (default JOURNAL_WAIT_MS) and its poll interval (default 1,000 ms) */
  journalWaitMs?: number;
  journalPollMs?: number;
  /**
   * speed2-2026-10-15 item 2: the era of every flow (the worker's own, pa().era), so an operator-buffer flow reads its
   * reservations while the pool accounts are read; pa().era must equal it before tx A. Absent: they wait for pa().
   */
  era?: bigint;
}

/** the stages of a flow, in order (D12 added 'aggregate' between the verify transactions and the pool transaction) */
export type FlowStage = 'txA' | 'chunks' | 'verify' | 'aggregate' | 'pool';

/** out: the lamports of the key the two reservations hold (rents and bonds), paid by this run or an earlier one */
interface Reservations { ix: TransactionInstruction | null; keys: PublicKey[]; landed: () => Promise<boolean>; out: bigint }
/** a signed transaction: its wire bytes, its signature, the last block height its blockhash is valid at */
interface Built { wire: Uint8Array; sig: string; lvbh: number }
type OnBuilt = (sig: string, lvbh: number) => Promise<void>;
/** D25: the pool transactions a flow signed, as the journal keeps them */
interface PoolJournal { sigs: string[]; lvbh: number }
/** Solana's MAX_PROCESSING_AGE: a blockhash's lastValidBlockHeight is the block height it was read at plus this */
export const BLOCKHASH_LIFE_BLOCKS = 150;
/** D25: the longest wait for the pool transactions of a killed run to land or expire (a blockhash lives about 60 s) */
export const JOURNAL_WAIT_MS = 120_000;
/**
 * Review 2026-11-09: blocks past a journalled signature's last valid block height before it counts as expired. The
 * height and the statuses may come from two nodes of one provider, not at the same block; a parameter, not a measurement.
 */
export const JOURNAL_EXPIRY_MARGIN_BLOCKS = 10;
/**
 * Review 2026-11-09 (priorPool failed open): the wait ended with a pool transaction of an earlier run that may still
 * land (slow blocks, status reads failing). The job does not run beside it: the flow fails with this message and the
 * journal entry stays for the next run.
 */
export const UNSETTLED = 'pool: an earlier pool transaction of this job is not settled';
/** what priorPool found: a landed signature, nothing that can land any more, or the wait ran out */
type Prior = { landed: string } | 'clear' | 'unsettled';
/** every promise settled, then the first failure if any: nothing of a stage is still being sent when it gives up */
async function allSettled<T>(ps: readonly Promise<T>[]): Promise<T[]> {
  const r = await Promise.allSettled(ps);
  const bad = r.find((x): x is PromiseRejectedResult => x.status === 'rejected');
  if (bad) throw bad.reason;
  return r.map((x) => (x as PromiseFulfilledResult<T>).value);
}
const toHexId = (b: Uint8Array) => Buffer.from(b.subarray(0, 16)).toString('hex');

export interface BufferBook {
  /** rent now out in this runner's own open per-flow buffers (it comes back on landing or close) */
  lockedRent?: () => bigint;
  /** buffers a flow of this runner, or its spare, holds now (the reaper never touches them) */
  liveBuffers?: () => ReadonlySet<string>;
  /** buffers whose rent is counted as locked (live ones and those a failed close left open) */
  lockedBuffers?: () => ReadonlySet<string>;
  /** the reaper closed these: their rent is back */
  forget?: (buffers: readonly string[]) => void;
}

export function createChainRunner(cfg: ChainRunnerConfig): FlowTransport & BufferBook & { sent: Map<string, number>; warm?: () => Promise<void>; closeSpare?: () => Promise<void> } {
  if (cfg.rpcs.length === 0) throw new Error('at least one RPC endpoint');
  // audit 2026-12-04 (R-1, item 3): no transaction this key signs may carry more priority fee than one whole flow's
  // pool transactions may (relayer/priorityFee.ts); the pool transaction's own count below stays the tighter one
  const txFeeCeiling = cfg.maxPriorityFeeLamports ?? MAX_POOL_PRIORITY_FEE_LAMPORTS;
  const sent = new Map<string, number>(); // per endpoint name: transactions sent (fan-out record, no client data)
  let rr = 0;
  // one recent blockhash for many transactions (WP10b): one RPC read per flow instead of one per transaction
  let bh: { p: Promise<Lifetime>; at: number } | null = null;
  function life(): Promise<Lifetime> {
    const t = Date.now();
    if (!bh || t - bh.at > (cfg.blockhashMaxAgeMs ?? 20_000)) {
      const p = cfg.rpcs[0].latestBlockhash();
      bh = { p, at: t };
      p.catch(() => { if (bh?.p === p) bh = null; });
    }
    return bh.p;
  }
  // the relayer's stage PDA is one per signer: one flow at a time between its stage writes and its vp_vjs
  let stageTail: Promise<void> = Promise.resolve();
  let stageHolders = 0;
  function stageLock(): { waited: Promise<boolean>; release: () => void } {
    const prev = stageTail;
    const busy = stageHolders > 0;
    stageHolders++;
    let release!: () => void;
    stageTail = new Promise<void>((r) => { let done = false; release = () => { if (!done) { done = true; stageHolders--; r(); } }; });
    return { waited: prev.then(() => busy), release };
  }
  // the open-buffer book (founder 2026-10-05: one fixed budget, no rent ever stranded)
  const live = new Set<string>();
  const locked = new Set<string>();
  const opened = (b: Keypair) => { const k = b.publicKey.toBase58(); live.add(k); locked.add(k); };
  const perBuffer = BigInt(cfg.bufferRentLamports + (cfg.receiptsRentLamports ?? 0));
  // D12: once a flow's aggregation lands it holds the aggregate's rent instead of the receipts' (they closed back to the key)
  const aggDelta = BigInt((cfg.receiptsRentLamports ?? 0) - (cfg.aggregateRentLamports ?? 0));
  const aggregatedBufs = new Set<string>();
  // WP10c: the float out in operator leases and reservations of this runner's flows (back at the pool transaction)
  let opOut = 0n;
  /** D12: whether a flow's aggregation landed (its aggregate exists): read from the chain when the runner can, else what the flow saw */
  async function aggregatedOnChain(buf: PublicKey, nonce: bigint | undefined, seen: boolean): Promise<boolean> {
    if (!cfg.account) return seen;
    try { return (await cfg.account(aggregateOf(buf, nonce))) !== null; } catch { return seen; }
  }
  // the spare buffer (opt-in): made by the relayer key ahead of the next flow
  let spare: Promise<Keypair> | null = null;
  function makeSpare(): Promise<Keypair> {
    const b = Keypair.generate();
    const p = sendAny(initPerFlowBuffer(cfg.signer.publicKey, b.publicKey, cfg.bufferRentLamports), [b], cfg.rpcs[0]).then(() => { opened(b); return b; });
    p.catch(() => { if (spare === p) spare = null; });
    return p;
  }

  /**
   * run2 relayer (task 6, PLAN.md T7 item 2026-11-04 21:15): the signatures this runner built, so it never sends a
   * transaction byte-identical to one it sent before. A cluster drops such a transaction as already processed and
   * its signature reports the first one's outcome: a chunk write of a new lease on the same operator buffer (its
   * instruction names no nonce) would leave the new lease's emptied bitmap short and finalize would refuse the flow
   * (verifier lib.rs, Chunks); a stage write of a retried flow would leave another flow's stage in place; the vp_vjs
   * resent after a 9123 would report the first one's 9123. Within the 20 s blockhash cache every rebuild of the same
   * instructions gives the same bytes. A repeat takes a newer blockhash (FRESH_TRIES reads, BUDGET_READ_MS apart).
   * The set keeps the last SENT_MAX signatures, far more than a blockhash's life (about 150 blocks) at 88 per flow.
   */
  const built = new Set<string>();
  async function unique(build: () => Promise<Built>): Promise<Built> {
    for (let i = 0; ; i++) {
      const b = await build();
      if (!built.has(b.sig)) {
        built.add(b.sig);
        if (built.size > SENT_MAX) built.delete(built.values().next().value as string);
        return b;
      }
      if (i >= FRESH_TRIES) throw new Error('no fresh blockhash for a transaction already sent');
      cfg.log?.('send: the same transaction was sent before, a newer blockhash');
      bh = null;
      if (i > 0) await new Promise((r) => setTimeout(r, BUDGET_READ_MS));
    }
  }

  const keyOf = (k: Keypair) => createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(k.secretKey.subarray(0, 32))]), format: 'der', type: 'pkcs8' });
  /**
   * WP10c: one transaction until it lands. A transaction not confirmed after rebroadcastMs is sent again as is (same
   * signature, so it can land once only). A failure that is not a program error (a dropped transaction, an expired
   * blockhash, a network or rate-limit error) is checked against the chain (the signature's status, then `landed`)
   * and only then re-signed with a fresh blockhash, at most sendAttempts times: the old signature can no longer land
   * once its confirmation wait (90 s) is past its blockhash life. A program error is final.
   */
  async function robust(build: () => Promise<Built>, ixs: TransactionInstruction[], rpc: RpcLike, level?: 'processed' | 'confirmed', landed?: () => Promise<boolean>, onBuilt?: OnBuilt): Promise<string> {
    const attempts = cfg.sendAttempts ?? 3;
    let last: unknown = null;
    for (let a = 0; a < attempts; a++) {
      if (a > 0) bh = null; // a fresh blockhash for the re-signed transaction
      const built = await unique(build);
      // D25: the pool transaction's journal, written before the transaction can reach the chain
      if (onBuilt) await onBuilt(built.sig, built.lvbh);
      const wire = built.wire;
      let sig = built.sig;
      cfg.onSend?.(rpc.name, ixs, wire.length);
      const every = cfg.rebroadcastMs ?? 8_000;
      let timer: ReturnType<typeof setInterval> | null = null;
      try {
        sig = (await rpc.sendRaw(wire)) || sig; // the endpoint's own name for it when it answers
        sent.set(rpc.name, (sent.get(rpc.name) ?? 0) + 1);
        if (every > 0) timer = setInterval(() => { void rpc.sendRaw(wire).catch(() => {}); }, every);
        await (level ? rpc.confirmed(sig, level) : rpc.confirmed(sig));
        return sig;
      } catch (e) {
        last = e;
        if (PROGRAM_ERROR.test((e as Error).message)) throw e;
        const st = rpc.status ? await rpc.status(sig).catch(() => null) : null;
        if (st === 'ok') return sig;
        if (st === 'err') throw e;
        if (landed && (await landed().catch(() => false))) return sig;
        cfg.log?.(`send: attempt ${a + 1} not landed (${(e as Error).message.slice(0, 120)})`);
      } finally {
        if (timer) clearInterval(timer);
      }
    }
    throw last instanceof Error ? last : new Error(String(last));
  }
  async function sendV0Any(ixs: TransactionInstruction[], rpc: RpcLike, alt: AddressLookupTableAccount, level?: 'processed' | 'confirmed', landed?: () => Promise<boolean>, onBuilt?: OnBuilt): Promise<string> {
    return robust(async () => {
      assertPriorityFee(ixs, txFeeCeiling);
      const lt = await life();
      const msg = new TransactionMessage({ payerKey: cfg.signer.publicKey, recentBlockhash: lt.blockhash, instructions: ixs }).compileToV0Message([alt]);
      const tx = new VersionedTransaction(msg);
      tx.sign([cfg.signer]);
      const wire = tx.serialize();
      // what is in it, so an operator can tell a missing table entry from a transaction that cannot fit
      if (wire.length > LEGACY_MAX_WIRE_BYTES) throw new Error(`v0 transaction ${wire.length} bytes (${ixs.length} instructions, ${msg.staticAccountKeys.length} static keys, ${msg.addressTableLookups.reduce((n, l) => n + l.writableIndexes.length + l.readonlyIndexes.length, 0)} from the table)`);
      return { wire, sig: b58(tx.signatures[0]), lvbh: lt.lastValidBlockHeight };
    }, ixs, rpc, level, landed, onBuilt);
  }
  async function sendAny(ixs: TransactionInstruction[], extra: Keypair[], rpc: RpcLike, level?: 'processed' | 'confirmed', landed?: () => Promise<boolean>, onBuilt?: OnBuilt): Promise<string> {
    return robust(() => wireOf(ixs, extra), ixs, rpc, level, landed, onBuilt);
  }
  async function wireOf(given: TransactionInstruction[], extra: Keypair[]): Promise<Built> {
    // privacy-2026-11 fix 8: each non-pool kind with its fixed compute limit (chain/cuLimits.ts); the rest as given
    const ixs = withCuLimit(given);
    assertPriorityFee(ixs, txFeeCeiling);
    const lt = await life();
    // legacy when it fits (the mirror reads pool transactions with the stock decoders), v1 otherwise (the 3,840-byte chunks).
    // perf-2026-10-10: instruction data past the 1,232-byte packet can never fit, so it skips the legacy attempt: web3.js
    // compiled it (base58 of the data, quadratic in its size) only to throw, about 40 ms of CPU per chunk, 2 s per flow
    // on this PC and several times that on the 0.25 vCPU worker. The wire bytes are the same.
    if (ixs.reduce((n, ix) => n + ix.data.length, 0) <= LEGACY_MAX_WIRE_BYTES) {
      try {
        const tx = new Transaction({ feePayer: cfg.signer.publicKey, blockhash: lt.blockhash, lastValidBlockHeight: lt.lastValidBlockHeight }).add(...ixs);
        tx.sign(cfg.signer, ...extra);
        const wire = new Uint8Array(tx.serialize());
        return { wire, sig: b58(tx.signature!), lvbh: lt.lastValidBlockHeight };
      } catch { /* too large for a legacy transaction: v1 */ }
    }
    const signers = new Map([cfg.signer, ...extra].map((k) => [k.publicKey.toBase58(), keyOf(k)]));
    const payer = cfg.signer.publicKey.toBase58();
    const { messageBytes, signers: order } = compileV1(ixs, cfg.signer.publicKey, lt);
    let sig = '';
    const wire = encodeV1(messageBytes, order, (a) => {
      const k = signers.get(a);
      if (!k) throw new Error(`no key for signer ${a}`);
      const sg = new Uint8Array(edSign(null, messageBytes, k));
      if (a === payer) sig = b58(sg);
      return sg;
    });
    return { wire, sig, lvbh: lt.lastValidBlockHeight };
  }
  const next = () => cfg.rpcs[rr++ % cfg.rpcs.length];
  async function stage<T>(name: FlowStage, f: () => Promise<T>): Promise<T> {
    const t0 = performance.now();
    const out = await f();
    cfg.onStage?.(name, performance.now() - t0);
    return out;
  }

  async function leaseOf(buf: PublicKey) {
    if (!cfg.account) throw new Error('operator buffers need the account reader');
    const d = await cfg.account(pdas.lease(buf));
    const rec = d ? decodeLease(d) : null;
    if (!rec) throw new Error(`operator buffer ${buf.toBase58()}: no lease record`);
    return rec;
  }
  /**
   * WP10c: the reservation step of a flow's first transaction. Both nullifiers already reserved by this key past the
   * proof's t_hi (a retried flow): nothing to send. A live reservation of another key: the flow stops before any
   * transaction. An expired one is taken over (its payer gets its rent back, its bond goes to the fee pot).
   */
  async function reservationStep(st: { nf1: Uint8Array; nf2: Uint8Array }, era: bigint, tHi: bigint): Promise<Reservations> {
    const me = cfg.signer.publicKey;
    const keys = [reservationPda(era, st.nf1), reservationPda(era, st.nf2)];
    const landed = async () => {
      if (!cfg.account) return false;
      const ds = await Promise.all(keys.map((k) => cfg.account!(k)));
      return ds.every((d) => { const x = d ? decodeReservation(d) : null; return !!x && x.payer.equals(me); });
    };
    const fresh = RES_RENT + RES_BOND;
    if (!cfg.account) return { ix: vpReserve(me, era, st.nf1, st.nf2), keys, landed, out: 2n * fresh };
    // speed2-2026-10-15 item 2: the slot is read with the two reservations, not before them (the same decisions after)
    const nowP = cfg.slot ? cfg.slot() : Promise.resolve(0n);
    nowP.catch(() => {});
    const raw = await Promise.all(keys.map((k) => cfg.account!(k)));
    const now = await nowP;
    const cur = raw.map((d) => (d ? decodeReservation(d) : null));
    // what the two hold: their rent and the bond each recorded (never counted below the base bond, the least the program takes)
    if (cur.every((x) => x && x.payer.equals(me) && x.expiry >= tHi)) return { ix: null, keys, landed, out: cur.reduce((sum, x) => sum + RES_RENT + (x!.bond > RES_BOND ? x!.bond : RES_BOND), 0n) };
    const prev: [PublicKey?, PublicKey?] = [undefined, undefined];
    for (const x of cur) if (x && now <= x.expiry) throw new Error(`nullifier reserved until slot ${x.expiry}${x.payer.equals(me) ? ' (by this key, short of t_hi)' : ''}`);
    // P-2: a takeover posts the bond the account's strikes ask (reserve_bond.rs); read before anything is sent
    const w = cfg.window && cur.some((x) => x) ? await cfg.window() : undefined;
    const ceiling = cfg.resBondCeiling ?? RES_BOND_MAX;
    let out = 0n;
    cur.forEach((x, i) => {
      if (!x) { out += fresh; return; }
      const bond = takeoverBond(x, now, w);
      if (bond > ceiling) throw new Error(`nullifier reservation asks a bond of ${bond} lamports, above this relayer's ceiling of ${ceiling}`);
      // its own expired reservation keeps its rent in place; a stranger's rent goes back to the stranger
      out += bond + (x.payer.equals(me) ? 0n : RES_RENT);
      prev[i] = x.payer;
    });
    const extra = out - 2n * fresh;
    if (extra > 0n && cfg.canHold && !(await cfg.canHold(extra))) throw new Error(`nullifier reservation asks ${extra} lamports more than a flow's float, which this relayer cannot hold now`);
    return { ix: vpReserve(me, era, st.nf1, st.nf2, prev), keys, landed, out };
  }

  return {
    sent,
    lockedRent: () => BigInt(locked.size) * perBuffer - BigInt([...locked].filter((k) => aggregatedBufs.has(k)).length) * aggDelta + opOut,
    liveBuffers: () => live,
    lockedBuffers: () => locked,
    forget(buffers) { for (const k of buffers) { locked.delete(k); live.delete(k); aggregatedBufs.delete(k); } },
    async warm() {
      if (!cfg.spareBuffer) return;
      spare ??= makeSpare();
      try { await spare; } catch { /* the next flow makes its own buffer */ }
    },
    async closeSpare() {
      const p = spare;
      spare = null;
      if (!p) return;
      const b = await p.catch(() => null);
      if (!b) return;
      live.delete(b.publicKey.toBase58());
      await sendAny([closePerFlow(cfg.signer.publicKey, b.publicKey)], [], cfg.rpcs[0]);
      locked.delete(b.publicKey.toBase58());
    },
    async runMigration(m: MigrationRequest) {
      const rpc = cfg.rpcs[0];
      // the C7 uploads in order (each signed by the relayer as fee payer and buffer authority), then vp_migrate_v1
      for (const t of m.uploads) await sendAny(t.instructions, [], rpc);
      return sendAny(vpMigrateV1(cfg.signer.publicKey, m.pool, m.c7Buffer, await cfg.pa(), m.args), [], rpc);
    },
    async runSweep(era: bigint, x: Uint8Array) {
      // permissionless: our relayer signs and pays kappa; the leaf goes to the current era's tree
      return sendAny(vpSweepMigrate(cfg.signer.publicKey, await cfg.pa(), era, x), [], cfg.rpcs[0]);
    },
    async runFlow(sub, opts) {
      // D25: the pool transactions an earlier run of this job signed (a killed worker): none may land beside a new one
      // The entry is removed once its signatures are settled (landed, failed or expired) or the flow landed; a flow that
      // fails keeps it, so the next run of the job (the relayer's retry, or a restarted worker's) waits for them first.
      // Review 2026-11-09: a wait that runs out with a signature still unknown fails the flow (UNSETTLED), entry kept.
      const jkey = `pool:${opts.jobId ?? toHexId(decodeStatement(sub.statement).nf1)}`;
      const prior = await priorPool(jkey);
      if (prior === 'unsettled') throw new Error(UNSETTLED);
      await cfg.journal?.delete(jkey).catch(() => {});
      if (prior !== 'clear') return prior.landed;
      const sig = await runFlowOnce(sub, opts, jkey);
      await cfg.journal?.delete(jkey).catch(() => {});
      return sig;
    },
    async landedBefore(jobId: string) {
      // D25: asked by a restarted worker before it takes a persisted job in again; the entry stays unless it landed
      // (runFlow reads it again, and settles it, if the job runs). Rejects with UNSETTLED when the wait ran out.
      const jkey = `pool:${jobId}`;
      const prior = await priorPool(jkey);
      if (prior === 'unsettled') throw new Error(UNSETTLED);
      if (prior === 'clear') return null;
      await cfg.journal?.delete(jkey).catch(() => {});
      return prior.landed;
    },
  };

  /**
   * D25: the journal of an earlier run of this job. A signature that landed: the flow is done, its signature is the
   * answer. Otherwise the runner waits, polling, until each signature is known failed or its blockhash has expired (the
   * block height passed its lastValidBlockHeight by JOURNAL_EXPIRY_MARGIN_BLOCKS), at most JOURNAL_WAIT_MS.
   * Review 2026-11-09, fail closed: a status or height read that fails is read again, never taken as "unknown"; an entry
   * that cannot be read, or an endpoint without a status reader, waits a whole blockhash life from now (whatever was
   * signed before is then expired); when the wait runs out the answer is 'unsettled', never "run as new".
   */
  async function priorPool(key: string): Promise<Prior> {
    if (!cfg.journal) return 'clear';
    let raw: Uint8Array | undefined;
    try { raw = await cfg.journal.get(key); } catch { return 'unsettled'; }
    if (!raw) return 'clear';
    let j: PoolJournal | null = null;
    try {
      const x = JSON.parse(new TextDecoder().decode(raw)) as PoolJournal;
      if (Array.isArray(x.sigs) && x.sigs.every((g) => typeof g === 'string') && Number.isFinite(x.lvbh)) j = x;
    } catch { /* unreadable: the wait below */ }
    if (j && j.sigs.length === 0) return 'clear';
    const rpc = cfg.rpcs[0];
    const sigs = j?.sigs ?? [];
    const status = j && rpc.status ? () => Promise.all(sigs.map((x) => rpc.status!(x))) : null;
    let lvbh: number | null = status && j ? j.lvbh : null;
    const t0 = Date.now();
    for (;;) {
      try {
        const sts = status ? await status() : null;
        const ok = sts ? sts.findIndex((x) => x === 'ok') : -1;
        if (ok >= 0) { cfg.log?.('resume: the pool transaction of the earlier run landed'); return { landed: sigs[ok] }; }
        if (sts && sts.every((x) => x === 'err')) return 'clear';
        const height = (await rpc.latestBlockhash()).lastValidBlockHeight - BLOCKHASH_LIFE_BLOCKS;
        if (lvbh === null) lvbh = height + BLOCKHASH_LIFE_BLOCKS;
        if (height > lvbh + JOURNAL_EXPIRY_MARGIN_BLOCKS) {
          if (!status) return 'clear';
          // expired: one last read, in case it landed just before
          const again = await status();
          const k = again.findIndex((x) => x === 'ok');
          if (k >= 0) cfg.log?.('resume: the pool transaction of the earlier run landed');
          return k >= 0 ? { landed: sigs[k] } : 'clear';
        }
      } catch { /* a read failed: read again */ }
      if (Date.now() - t0 > (cfg.journalWaitMs ?? JOURNAL_WAIT_MS)) {
        cfg.log?.('resume: a pool transaction of the earlier run is still not settled');
        return 'unsettled';
      }
      await new Promise((r) => setTimeout(r, cfg.journalPollMs ?? 1_000));
    }
  }

  async function runFlowOnce(sub: Submission, opts: Parameters<FlowTransport['runFlow']>[1], jkey: string): Promise<string> {
    {
      // founder point 10 (b): a per-flow transaction limit; the flow stops before the transaction past it
      let used = 0;
      // the last slot of the limit is kept for the close_per_flow of an abandoned flow, so even a cut flow sends at
      // most maxTx transactions and its buffer rent still comes back
      const take = () => { if (opts.maxTx !== undefined && ++used > opts.maxTx - 1) throw new Error(`per-flow transaction limit ${opts.maxTx}`); };
      const send = (ixs: TransactionInstruction[], extra: Keypair[], rpc: RpcLike, level?: 'processed' | 'confirmed', landed?: () => Promise<boolean>) => { take(); return sendAny(ixs, extra, rpc, level, landed); };
      const sendWith = (ixs: TransactionInstruction[], landed?: () => Promise<boolean>, onBuilt?: OnBuilt) => { take(); return sendAny(ixs, [], cfg.rpcs[0], undefined, landed, onBuilt); };
      const mid = cfg.stageCommitment === 'processed' ? 'processed' as const : undefined;
      const sendV0 = (ixs: TransactionInstruction[], rpc: RpcLike, alt: AddressLookupTableAccount, landed?: () => Promise<boolean>, onBuilt?: OnBuilt) => { take(); return sendV0Any(ixs, rpc, alt, undefined, landed, onBuilt); };
      const payload = bufferPayload(sub.proof, sub.records);
      /** D25: each pool transaction this run signs, in the journal before it is sent */
      const journal: PoolJournal = { sigs: [], lvbh: 0 };
      const journaled: OnBuilt | undefined = cfg.journal ? async (sig, lvbh) => {
        journal.sigs.push(sig);
        journal.lvbh = Math.max(journal.lvbh, lvbh);
        await cfg.journal!.put(jkey, new TextEncoder().encode(JSON.stringify(journal)));
      } : undefined;
      const st = decodeStatement(sub.statement);
      const pkB = st.pk.some((b) => b !== 0) ? pkFromLimbs(st.pk) : null;
      if (st.pk.some((b) => b !== 0) && (!pkB || !sub.claimSig)) throw new Error('claim without its key or signature');
      const claim = pkB && sub.claimSig ? { pk: pkB, sig: sub.claimSig } : null;
      // WP10c item 3: nothing is sent for a flow the chain would refuse (zero transactions, a reason the client can use);
      // a flow that waited for an operator buffer is checked again once it holds one (its window may have run out)
      const payee = st.vOut > 0n ? new PublicKey(sub.recipient) : undefined;
      const gate = async () => { const why = cfg.precheck ? await cfg.precheck(st, payee) : null; if (why) throw new Error(`precheck: ${why}`); };
      if (!cfg.operatorPool) await gate();
      // WP10b: the reads the flow needs start now and overlap tx A (pool accounts, checkpoint row, nullifier model)
      const paP = cfg.pa();
      const rowP = cfg.rowOf(st.tLo);
      for (const p of [paP, rowP] as Promise<unknown>[]) p.catch(() => {});
      // WP10c: the nullifier model is read once the flow holds its buffer, while its tx A confirms: a model read when
      // the job started was stale after a wait in the buffer queue (the litesvm and live floods: 9123 on queued flows)
      let modelP: Promise<NfModel> | null = null;
      const readModel = () => { const m = cfg.nfModel(Number(st.g)); m.catch(() => {}); return m; };
      let pa!: PoolAccounts;
      if (opts.openNextTree) {
        pa = await paP;
        // SD 8 check 5: the current tree has no room for this flow's leaves and the next one is not open
        if (cfg.nftRentLamports === undefined) throw new Error('opening the next tree needs nftRentLamports');
        const nft = Keypair.generate();
        // audit 2026-12-04 (P-3): created and opened in one transaction, never a zeroed program-owned account in between
        await send(openTreeIxs(cfg.signer.publicKey, pa.era, pa.currentTree + 1, nft.publicKey, cfg.nftRentLamports), [nft], cfg.rpcs[0]);
      }
      const submitter = cfg.signer.publicKey;
      const rpc0 = cfg.rpcs[0];
      // D12: set once this flow's aggregation is confirmed; an abort then names the aggregate, not the closed receipts
      let aggSeen = false;
      // WP10c: the two nullifier reservations ride in the flow's first transaction (vp_vjs refuses a flow without them).
      // speed2-2026-10-15 item 2: an operator-buffer flow does not wait for the pool accounts before its other reads
      if (cfg.operatorPool) return operatorFlow();
      pa = await paP;
      modelP = readModel();
      const res = await reservationStep(st, pa.era, st.tHi);
      let buffer: Keypair;
      const ready = cfg.spareBuffer ? spare : null;
      if (ready) spare = null;
      const made = ready ? await ready.catch(() => null) : null;
      if (made) {
        buffer = made;
        // the spare stands for this flow's tx A in the per-flow limit; its reservations go alone
        if (res.ix) await stage('txA', () => send([res.ix!], [], rpc0, undefined, res.landed));
        else { take(); cfg.onStage?.('txA', 0); }
      } else {
        buffer = Keypair.generate();
        const b = buffer;
        const exists = async () => (cfg.account ? (await cfg.account(b.publicKey)) !== null : false);
        await stage('txA', () => send([...initPerFlowBuffer(submitter, b.publicKey, cfg.bufferRentLamports), ...(res.ix ? [res.ix] : [])], [b], rpc0, undefined, exists));
        opened(b);
      }
      const key = buffer.publicKey.toBase58();
      try {
        const sig = await afterTxA(buffer.publicKey, undefined, res.keys, () => aggregatedBufs.add(key));
        live.delete(key); locked.delete(key); aggregatedBufs.delete(key); // the pool transaction closed the buffer
        return sig;
      } catch (e) {
        live.delete(key);
        // an abandoned flow: the buffer and its receipts (or its aggregate, D12) close, the rent comes back (best effort;
        // a pool transaction that did land has already closed the buffer, and this close then fails harmlessly). A close
        // that fails leaves the buffer in the book as locked and not live: the reaper closes it later.
        try {
          await sendAny([closePerFlow(submitter, buffer.publicKey, await aggregatedOnChain(buffer.publicKey, undefined, aggSeen))], [], rpc0);
          locked.delete(key); aggregatedBufs.delete(key);
        } catch { /* reported by the flow error */ }
        throw e;
      } finally {
        if (cfg.spareBuffer && !spare) spare = makeSpare();
      }

      /**
       * D25: what the live lease `rec` of this key holds of this job's flow, or null: not this job's chunks (or none
       * written), fewer than resumeMinSlots before its expiry, or no account reader. The receipts' states count only
       * once every chunk is written (the runner verifies after the last chunk; before that they are verified again),
       * and a fragment receipt only when its transcript state is the one of a part this key verified (resume.ts
       * trustedReceipts, review 2026-11-09: anyone can set a fragment receipt's state byte over the previous lease's bytes).
       */
      async function resumable(buf: PublicKey, rec: LeaseState): Promise<ResumeState | null> {
        if (!cfg.account || !cfg.slot) return null;
        const [d, now] = await Promise.all([cfg.account(buf), cfg.slot()]);
        if (!d || rec.expiry < now + BigInt(cfg.resumeMinSlots ?? RESUME_MIN_SLOTS)) return null;
        if (!holdsPayload(d, payload)) return null;
        const written = writtenChunks(d);
        const aggregated = (await cfg.account(aggregateOf(buf, rec.nonce))) !== null;
        // the aggregation took every receipt verified and closed them: nothing is verified again (litesvm
        // resume.test.ts, killed right after the aggregation: the 20 verify transactions sent again failed on the
        // closed receipts)
        const verified = aggregated
          ? receiptsOf(buf, rec.nonce).map(() => true)
          : written === CHUNKS_FULL
            ? trustedReceipts(await Promise.all(receiptsOf(buf, rec.nonce).map((k) => cfg.account!(k))), FRAGMENTS)
            : receiptsOf(buf, rec.nonce).map(() => false);
        return { written, verified, aggregated };
      }

      /** WP10c: an operator buffer of the fixed set: wait for it, lease it with the reservations in one transaction */
      async function operatorFlow(): Promise<string> {
        const loan = await cfg.operatorPool!.acquire(opts.jobId ?? toHexId(st.nf1));
        cfg.log?.(`operator: buffer ${loan.buffer.toBase58().slice(0, 8)} taken`);
        modelP = readModel();
        const buf = loan.buffer;
        // perf-2026-10-10: the reservation and lease reads overlap the precheck (they followed it); nothing is sent before
        // the precheck passes, and the decisions are taken in the same order as before. speed2-2026-10-15 item 2: with
        // the era known they overlap the pool accounts read too, and every read must succeed before tx A (fail closed)
        const known = cfg.era;
        const resP = known !== undefined ? reservationStep(st, known, st.tHi) : paP.then((a) => reservationStep(st, a.era, st.tHi));
        const recP = leaseOf(buf);
        for (const p of [resP, recP] as Promise<unknown>[]) p.catch(() => {});
        let r: Reservations;
        try {
          await gate();
          r = await resP;
          pa = await paP;
          if (known !== undefined && pa.era !== known) throw new Error('precheck: era');
        } catch (e) { loan.release(); throw e; }
        const record = pdas.lease(buf);
        let nonce: bigint | null = null;
        let held = 0n;
        try {
          const rec = await recP;
          let resume: ResumeState | null = null;
          if (rec.leased) {
            // a lease of this key left by a flow that did not end (a killed worker)
            if (!rec.lessee.equals(submitter)) throw new Error('operator buffer leased by another key');
            // D25: this job's own flow (its chunks in the buffer, its reservations this key's): resumed in place; any
            // other lease (another job's, an empty one, one too close to its end): the clean abort gives it all back
            resume = r.ix === null ? await resumable(buf, rec) : null;
            if (!resume) {
              const agg = await aggregatedOnChain(buf, rec.nonce, false);
              await sendAny([releaseLease(submitter, buf, rec.nonce, agg)], [], rpc0, undefined, async () => !(await leaseOf(buf)).leased);
            }
          }
          let n: bigint;
          if (resume) {
            n = rec.nonce;
            cfg.onStage?.('txA', 0);
            let k = 0;
            for (let c = 0n; c < 64n; c++) k += Number((resume.written >> c) & 1n);
            cfg.log?.(`operator: resumed the lease ${n} of ${buf.toBase58().slice(0, 8)} (${k} chunks written, ${resume.verified.filter(Boolean).length} receipts verified${resume.aggregated ? ', aggregated' : ''})`);
          } else {
            const m = rec.nonce + 1n;
            n = m;
            const leasedNow = async () => { const x = await leaseOf(buf); return x.leased && x.nonce === m && x.lessee.equals(submitter); };
            await stage('txA', () => send([leaseBuffer(submitter, buf, m, OPERATOR_LEASE_MAX_SLOTS), ...(r.ix ? [r.ix] : [])], [], rpc0, undefined, leasedNow));
          }
          nonce = n;
          // what the flow holds out: the lease bond and the receipts' rent (the aggregate's once aggregated)
          // (review 2026-11-09: the two reservations are out of the key whether this run paid them or an earlier one did)
          const out = LEASE_BOND + BigInt(resume?.aggregated ? (cfg.aggregateRentLamports ?? 0) : (cfg.receiptsRentLamports ?? 0)) + r.out;
          opOut += out;
          held = out;
          // D12: from the aggregation on, the lease holds the aggregate's rent, not the receipts'
          const sig = await afterTxA(buf, { record, nonce: n, operator: true }, r.keys, () => { opOut -= aggDelta; held -= aggDelta; }, resume ?? undefined);
          nonce = null; // the pool transaction released the lease (bond and the aggregate's rent back)
          return sig;
        } catch (e) {
          cfg.log?.(`operator: flow cut (${(e as Error).message.slice(0, 160)})`);
          if (nonce !== null) {
            const n = nonce;
            // the clean abort (bond and the rent of the receipts, or of the aggregate after the aggregation, back); if it
            // fails, the next flow on this buffer (or the worker's start) releases it, since only this key can lease it
            try {
              const agg = await aggregatedOnChain(buf, n, aggSeen);
              await sendAny([releaseLease(submitter, buf, n, agg)], [], rpc0, undefined, async () => !(await leaseOf(buf)).leased);
            } catch { /* recovered later */ }
          }
          throw e;
        } finally {
          opOut -= held;
          loan.release();
        }
      }

      async function afterTxA(bufferKey: PublicKey, lease: { record: PublicKey; nonce: bigint; operator?: boolean } | undefined, reservations: PublicKey[], onAggregated: () => void, resume?: ResumeState): Promise<string> {
      const row = await rowP;
      const plan = planFlow({
        submitter, buffer: bufferKey, lease, payload, statement: sub.statement,
        digest: cfg.digest(sub), pa, g: Number(st.g), recipient: st.vOut > 0n ? new PublicKey(sub.recipient) : submitter,
        stage: stagePayload(sub.statement, row, await (modelP ?? readModel()), st.nf1, st.nf2), reservations, stageWriteBytes: cfg.stageWriteBytes,
      });
      const vjsIxs = plan.pool[plan.pool.length - 1];
      // perf-2026-10-10: the stage writes go out all at once, not one confirmation after the other (each writes its own
      // offset of the stage PDA, so the order they land in does not matter: litesvm stageWrites.test.ts); a failure is
      // reported once every one of them has settled, so none is still being sent when the flow gives up its lock
      const sendStage = async (txs: TransactionInstruction[][]) => {
        const r = await Promise.allSettled(txs.map((ixs) => Promise.resolve().then(() => send(ixs, [], rpc0, mid))));
        const bad = r.find((x): x is PromiseRejectedResult => x.status === 'rejected');
        if (bad) throw bad.reason;
      };
      // the stage writes never touch the buffer: they go out with the chunks, under the stage lock (one stage PDA
      // per relayer key); a flow that had to wait re-reads the nullifier model once the previous flow is done
      const lock = stageLock();
      // fix-2026-10-11 D3 (verify F1): the lock is released only once every stage write of this flow has settled; a flow
      // cut before its turn at the lock sends none (the next holder writes the whole stage itself)
      let cut = false;
      const stageDone = (async () => {
        let stageTxs = plan.pool.slice(0, -1);
        if (await lock.waited) {
          if (cut) return;
          stageTxs = stageWrites(submitter, stagePayload(sub.statement, row, await cfg.nfModel(Number(st.g)), st.nf1, st.nf2), cfg.stageWriteBytes);
        }
        if (cut) return;
        await sendStage(stageTxs);
      })();
      stageDone.catch(() => {});
      try {
        // D25: a resumed flow sends only the chunks its bitmap lacks and the verify transactions of its unverified receipts
        const chunkTxs = resume ? plan.chunks.filter((_, c) => !isWritten(resume.written, c)) : plan.chunks;
        const verifyTxs = resume ? plan.verify.filter((_, f) => !resume.verified[f]) : plan.verify;
        const aggAddr = aggregateOf(bufferKey, lease?.nonce);
        const aggLanded = cfg.account ? async () => (await cfg.account!(aggAddr)) !== null : undefined;
        const aggExists = async () => !!aggLanded && (await aggLanded().catch(() => false));
        // Review 2026-11-09: a stage that fails waits for every transaction of it to settle before the flow gives up
        // (as the stage writes do): a chunk write names no lease nonce, so one still being sent when the lease is
        // released could land in the next job's lease on this buffer and overwrite its chunk
        const later = <T>(f: () => Promise<T>) => Promise.resolve().then(f);
        await stage('chunks', () => allSettled(chunkTxs.map((ixs) => later(() => send(ixs, [], next(), mid)))));
        // D25, review 2026-11-09: on a resumed flow the killed worker's aggregation may land while these go out (it was
        // in flight at the kill): it closes the receipts and a verify then fails on a program error. With the aggregate
        // there, every receipt was verified: the refusal counts as done
        const verifyOne = (ixs: TransactionInstruction[]) => later(() => send(ixs, [], next(), mid)).catch(async (e: unknown) => {
          if (resume && PROGRAM_ERROR.test((e as Error).message ?? '') && (await aggExists())) return 'aggregated before';
          throw e;
        });
        await stage('verify', () => allSettled(verifyTxs.map(verifyOne)));
        // D12: the aggregation, once every receipt is written; the stage writes still overlap it. It landed when its
        // aggregate exists (one address per buffer and nonce, never written twice)
        // run2 relayer (task 4): the config's compute budget, read while the aggregation lands (one account read); a
        // failed read keeps the budget of the pool accounts read at the flow's start
        const flowBudget = pa.vjsBudget ?? LAUNCH_VJS_BUDGET;
        const readBudget = cfg.vjsBudget ?? (async () => (await cfg.pa()).vjsBudget ?? LAUNCH_VJS_BUDGET);
        const budgetP = readBudget();
        budgetP.catch(() => {});
        // D25: a resumed flow whose aggregate exists skips it (read again here: the killed run's aggregation may have
        // landed after the restart read the chain); an aggregation refused because the aggregate exists counts as done:
        // one address per buffer and nonce, written only by this lessee. Review 2026-11-09: any other program refusal of
        // a resumed flow's aggregation means a receipt this run trusted does not hold (the set must share one transcript
        // state): every receipt is verified again, once, then the aggregation is sent again
        const aggregate = (async (): Promise<string> => {
          if (resume?.aggregated) return 'resumed';
          if (resume && (await aggExists())) return 'landed before';
          try {
            return await send(plan.aggregate, [], next(), mid, aggLanded);
          } catch (e) {
            if (!resume) throw e;
            if (await aggExists()) return 'landed before';
            if (!PROGRAM_ERROR.test((e as Error).message ?? '')) throw e;
            cfg.log?.('operator: the aggregation of the resumed flow was refused, every receipt is verified again');
            await allSettled(plan.verify.map(verifyOne));
            if (await aggExists()) return 'landed before';
            return await send(plan.aggregate, [], next(), mid, aggLanded);
          }
        })().then((how) => { aggSeen = true; if (how !== 'resumed') onAggregated(); return how; });
        aggregate.catch(() => {});
        await stage('aggregate', () => Promise.all([aggregate, stageDone]));
        // the pool transaction landed when its reservations are gone (consumed by it alone)
        const vjsLanded = cfg.account ? async () => (await cfg.account!(reservations[0])) === null : undefined;
        return await stage('pool', async () => {
          const alt = cfg.alt ? await cfg.alt() : null;
          // the claim: pk_B's signature over the digest, verified by the Ed25519 precompile in the pool transaction
          if (claim && !alt) throw new Error('a claim needs the pool lookup table (P01_V2_ALT)');
          let budget = await budgetP.catch(() => flowBudget);
          const vjsIx = vjsIxs[vjsIxs.length - 1];
          const poolIxs = (b: VjsBudget) => {
            const bi = vjsBudgetIxs(b);
            return claim ? [bi[0], ed25519Ix(claim.pk, claim.sig, cfg.digest(sub)), ...bi.slice(1), vjsIx] : [...bi, vjsIx];
          };
          /** run2 relayer (task 4): a budget other than the refused one, read again a slot apart; else the refusal stands */
          const newerBudget = async (old: VjsBudget, e: unknown): Promise<VjsBudget> => {
            for (let i = 0; i < BUDGET_READS; i++) {
              if (i > 0) await new Promise((r) => setTimeout(r, BUDGET_READ_MS));
              const b = await readBudget().catch(() => null);
              if (b && !sameVjsBudget(b, old)) { cfg.log?.(`pool: compute budget now ${b.cuLimit} CU at ${b.cuPrice} micro-lamports`); return b; }
            }
            throw e;
          };
          // WP10c: with the lease record and the two reservations the pool transaction is a v0 one through the table
          // WP10c live flood (2026-10-06): a VJS confirmed seconds before can be missing from the open-epoch tail the
          // witness was built on; the program then refuses the stale low leaf (9123) and nothing else changed: the
          // runner re-reads the model, re-stages it and sends the pool transaction again, at most twice (not a claim)
          // run2 relayer (task 4): a config apply between the budget read and the pool transaction (9133): the runner
          // reads the new budget and sends the pool transaction again with it, at most twice
          // review 2026-11-09: the priority fee this flow's pool transactions may cost in all (charged on a refused one
          // too); past the ceiling nothing is sent: P_CUPRICE has no bound on chain and is taken from an RPC read
          const feeCap = cfg.maxPriorityFeeLamports ?? MAX_POOL_PRIORITY_FEE_LAMPORTS;
          let priority = 0n;
          /** review 2026-11-09: another pool transaction this run signed (a re-signed send) that landed meanwhile */
          const wonBefore = async (): Promise<string | null> => {
            if (journal.sigs.length < 2 || !rpc0.status) return null;
            for (const x of journal.sigs) if ((await rpc0.status(x).catch(() => null)) === 'ok') return x;
            return null;
          };
          for (let stale = 0, rebudget = 0; ;) {
            try {
              const fee = vjsPriorityFee(budget);
              if (priority + fee > feeCap) throw new Error(`pool: priority fee ${priority + fee} lamports (${budget.cuLimit} CU at ${budget.cuPrice} micro-lamports) above the ceiling ${feeCap}`);
              priority += fee;
              const ixs = poolIxs(budget);
              return await (alt ? sendV0(ixs, rpc0, alt, vjsLanded, journaled) : sendWith(ixs, vjsLanded, journaled));
            } catch (e) {
              const m = (e as Error).message ?? '';
              // a program refusal of this pool transaction while an earlier signature of this run landed: the flow is done
              if (PROGRAM_ERROR.test(m)) { const won = await wonBefore(); if (won) return won; }
              if (customCode(m, VJS_BUDGET_ERROR) && rebudget < 2) { rebudget++; budget = await newerBudget(budget, e); continue; }
              if (claim || stale >= 2 || !customCode(m, 9123)) throw e;
              stale++;
              const fresh = stagePayload(sub.statement, row, await cfg.nfModel(Number(st.g)), st.nf1, st.nf2);
              await sendStage(stageWrites(submitter, fresh, cfg.stageWriteBytes));
            }
          }
        });
      } finally {
        cut = true;
        await stageDone.catch(() => {});
        lock.release();
      }
      }
    }
  }
}
