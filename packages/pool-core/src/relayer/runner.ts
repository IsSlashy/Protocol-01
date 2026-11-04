/**
 * The chain side of one relayed VJS (Node only): tx A (per-flow buffer), the 61
 * chunk writes fanned out over several RPC endpoints (lever 1; each provider's
 * terms of service are an open item), the 16 fragments and 4 phase-2 parts in
 * parallel, the aggregation (D12: one transaction that turns the 20 receipts
 * into the one aggregate the pool transaction names), the stage writes, then vp_vjs. Every stage waits for its
 * transactions at `confirmed` through a WebSocket signature subscription
 * (lever 3), never HTTP polling. Every signature is the relayer's own key.
 */
import { createOwned, NFT_BYTES, vpOpenTree } from '../chain/admin';
import { createPrivateKey, sign as edSign } from 'node:crypto';
import { Keypair, PublicKey, Transaction, TransactionMessage, VersionedTransaction, type AddressLookupTableAccount, type TransactionInstruction } from '@solana/web3.js';
import { compileV1, encodeV1, type Lifetime } from '../chain/txv1';
import { withCuLimit } from '../chain/cuLimits';
import { decodeStatement, type Statement } from '../vjs';
import { bufferPayload } from '../vjs';
import { planFlow, stageWrites } from '../chain/flow';
import { aggregateOf, closePerFlow, ed25519Ix, initPerFlowBuffer, vpMigrateV1, vpSweepMigrate, type PoolAccounts } from '../chain/ix';
import { pkFromLimbs } from '../vjs';
import type { MigrationRequest } from '../migrate';
import { stagePayload, type NfModel } from '../chain/nft';
import type { Submission } from './submission';
import type { FlowTransport } from './index';
import { decodeLease, decodeReservation, LEASE_BOND, leaseBuffer, OPERATOR_LEASE_MAX_SLOTS, releaseLease, RES_BOND, RES_RENT, reservationPda, vpReserve } from '../chain/operator';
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
  /** WP10c: a transaction not confirmed after this long is sent again as is (same signature; default 8,000 ms, 0 = never) */
  rebroadcastMs?: number;
  /** WP10c: attempts per transaction when a failure is not a program error (re-signed with a fresh blockhash; default 3) */
  sendAttempts?: number;
  /** WP10c: operator events (lease, release, retry), no submission data */
  log?: (line: string) => void;
  /** WP10c item 3: every vp_vjs precondition on the chain as it is now; a reason refuses the flow before any transaction */
  precheck?: (st: Statement) => Promise<string | null>;
  /** test hook: the stage write size (default chain/flow.ts STAGE_WRITE_BYTES) */
  stageWriteBytes?: number;
  /**
   * speed2-2026-10-15 item 2: the era of every flow (the worker's own, pa().era), so an operator-buffer flow reads its
   * reservations while the pool accounts are read; pa().era must equal it before tx A. Absent: they wait for pa().
   */
  era?: bigint;
}

/** the stages of a flow, in order (D12 added 'aggregate' between the verify transactions and the pool transaction) */
export type FlowStage = 'txA' | 'chunks' | 'verify' | 'aggregate' | 'pool';

interface Reservations { ix: TransactionInstruction | null; keys: PublicKey[]; landed: () => Promise<boolean> }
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

  const keyOf = (k: Keypair) => createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(k.secretKey.subarray(0, 32))]), format: 'der', type: 'pkcs8' });
  /**
   * WP10c: one transaction until it lands. A transaction not confirmed after rebroadcastMs is sent again as is (same
   * signature, so it can land once only). A failure that is not a program error (a dropped transaction, an expired
   * blockhash, a network or rate-limit error) is checked against the chain (the signature's status, then `landed`)
   * and only then re-signed with a fresh blockhash, at most sendAttempts times: the old signature can no longer land
   * once its confirmation wait (90 s) is past its blockhash life. A program error is final.
   */
  async function robust(build: () => Promise<{ wire: Uint8Array; sig: string }>, ixs: TransactionInstruction[], rpc: RpcLike, level?: 'processed' | 'confirmed', landed?: () => Promise<boolean>): Promise<string> {
    const attempts = cfg.sendAttempts ?? 3;
    let last: unknown = null;
    for (let a = 0; a < attempts; a++) {
      if (a > 0) bh = null; // a fresh blockhash for the re-signed transaction
      const built = await build();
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
  async function sendV0Any(ixs: TransactionInstruction[], rpc: RpcLike, alt: AddressLookupTableAccount, level?: 'processed' | 'confirmed', landed?: () => Promise<boolean>): Promise<string> {
    return robust(async () => {
      const lt = await life();
      const msg = new TransactionMessage({ payerKey: cfg.signer.publicKey, recentBlockhash: lt.blockhash, instructions: ixs }).compileToV0Message([alt]);
      const tx = new VersionedTransaction(msg);
      tx.sign([cfg.signer]);
      const wire = tx.serialize();
      // what is in it, so an operator can tell a missing table entry from a transaction that cannot fit
      if (wire.length > LEGACY_MAX_WIRE_BYTES) throw new Error(`v0 transaction ${wire.length} bytes (${ixs.length} instructions, ${msg.staticAccountKeys.length} static keys, ${msg.addressTableLookups.reduce((n, l) => n + l.writableIndexes.length + l.readonlyIndexes.length, 0)} from the table)`);
      return { wire, sig: b58(tx.signatures[0]) };
    }, ixs, rpc, level, landed);
  }
  async function sendAny(ixs: TransactionInstruction[], extra: Keypair[], rpc: RpcLike, level?: 'processed' | 'confirmed', landed?: () => Promise<boolean>): Promise<string> {
    return robust(() => wireOf(ixs, extra), ixs, rpc, level, landed);
  }
  async function wireOf(given: TransactionInstruction[], extra: Keypair[]): Promise<{ wire: Uint8Array; sig: string }> {
    // privacy-2026-11 fix 8: each non-pool kind with its fixed compute limit (chain/cuLimits.ts); the rest as given
    const ixs = withCuLimit(given);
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
        return { wire, sig: b58(tx.signature!) };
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
    return { wire, sig };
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
    if (!cfg.account) return { ix: vpReserve(me, era, st.nf1, st.nf2), keys, landed };
    // speed2-2026-10-15 item 2: the slot is read with the two reservations, not before them (the same decisions after)
    const nowP = cfg.slot ? cfg.slot() : Promise.resolve(0n);
    nowP.catch(() => {});
    const raw = await Promise.all(keys.map((k) => cfg.account!(k)));
    const now = await nowP;
    const cur = raw.map((d) => (d ? decodeReservation(d) : null));
    if (cur.every((x) => x && x.payer.equals(me) && x.expiry >= tHi)) return { ix: null, keys, landed };
    const prev: [PublicKey?, PublicKey?] = [undefined, undefined];
    cur.forEach((x, i) => {
      if (!x) return;
      if (now <= x.expiry) throw new Error(`nullifier reserved until slot ${x.expiry}${x.payer.equals(me) ? ' (by this key, short of t_hi)' : ''}`);
      prev[i] = x.payer;
    });
    return { ix: vpReserve(me, era, st.nf1, st.nf2, prev), keys, landed };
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
      // founder point 10 (b): a per-flow transaction limit; the flow stops before the transaction past it
      let used = 0;
      // the last slot of the limit is kept for the close_per_flow of an abandoned flow, so even a cut flow sends at
      // most maxTx transactions and its buffer rent still comes back
      const take = () => { if (opts.maxTx !== undefined && ++used > opts.maxTx - 1) throw new Error(`per-flow transaction limit ${opts.maxTx}`); };
      const send = (ixs: TransactionInstruction[], extra: Keypair[], rpc: RpcLike, level?: 'processed' | 'confirmed', landed?: () => Promise<boolean>) => { take(); return sendAny(ixs, extra, rpc, level, landed); };
      const mid = cfg.stageCommitment === 'processed' ? 'processed' as const : undefined;
      const sendV0 = (ixs: TransactionInstruction[], rpc: RpcLike, alt: AddressLookupTableAccount, landed?: () => Promise<boolean>) => { take(); return sendV0Any(ixs, rpc, alt, undefined, landed); };
      const st = decodeStatement(sub.statement);
      const pkB = st.pk.some((b) => b !== 0) ? pkFromLimbs(st.pk) : null;
      if (st.pk.some((b) => b !== 0) && (!pkB || !sub.claimSig)) throw new Error('claim without its key or signature');
      const claim = pkB && sub.claimSig ? { pk: pkB, sig: sub.claimSig } : null;
      // WP10c item 3: nothing is sent for a flow the chain would refuse (zero transactions, a reason the client can use);
      // a flow that waited for an operator buffer is checked again once it holds one (its window may have run out)
      const gate = async () => { const why = cfg.precheck ? await cfg.precheck(st) : null; if (why) throw new Error(`precheck: ${why}`); };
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
        await send([createOwned(cfg.signer.publicKey, nft.publicKey, NFT_BYTES, cfg.nftRentLamports)], [nft], cfg.rpcs[0]);
        await send([vpOpenTree(cfg.signer.publicKey, pa.era, pa.currentTree + 1, nft.publicKey)], [], cfg.rpcs[0]);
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
          if (rec.leased) {
            // a lease of this key left by a flow that did not end (a killed worker): the clean abort gives it all back
            if (!rec.lessee.equals(submitter)) throw new Error('operator buffer leased by another key');
            const agg = await aggregatedOnChain(buf, rec.nonce, false);
            await sendAny([releaseLease(submitter, buf, rec.nonce, agg)], [], rpc0, undefined, async () => !(await leaseOf(buf)).leased);
          }
          const n = rec.nonce + 1n;
          const leasedNow = async () => { const x = await leaseOf(buf); return x.leased && x.nonce === n && x.lessee.equals(submitter); };
          await stage('txA', () => send([leaseBuffer(submitter, buf, n, OPERATOR_LEASE_MAX_SLOTS), ...(r.ix ? [r.ix] : [])], [], rpc0, undefined, leasedNow));
          nonce = n;
          const out = LEASE_BOND + BigInt(cfg.receiptsRentLamports ?? 0) + (r.ix ? 2n * (RES_RENT + RES_BOND) : 0n);
          opOut += out;
          held = out;
          // D12: from the aggregation on, the lease holds the aggregate's rent, not the receipts'
          const sig = await afterTxA(buf, { record, nonce: n, operator: true }, r.keys, () => { opOut -= aggDelta; held -= aggDelta; });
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

      async function afterTxA(bufferKey: PublicKey, lease: { record: PublicKey; nonce: bigint; operator?: boolean } | undefined, reservations: PublicKey[], onAggregated: () => void): Promise<string> {
      const row = await rowP;
      const plan = planFlow({
        submitter, buffer: bufferKey, lease, payload: bufferPayload(sub.proof, sub.records), statement: sub.statement,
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
        await stage('chunks', () => Promise.all(plan.chunks.map((ixs) => send(ixs, [], next(), mid))));
        await stage('verify', () => Promise.all(plan.verify.map((ixs) => send(ixs, [], next(), mid))));
        // D12: the aggregation, once every receipt is written; the stage writes still overlap it. It landed when its
        // aggregate exists (one address per buffer and nonce, never written twice)
        const aggAddr = aggregateOf(bufferKey, lease?.nonce);
        const aggLanded = cfg.account ? async () => (await cfg.account!(aggAddr)) !== null : undefined;
        await stage('aggregate', () => Promise.all([
          send(plan.aggregate, [], next(), mid, aggLanded).then((s) => { aggSeen = true; onAggregated(); return s; }),
          stageDone,
        ]));
        // the pool transaction landed when its reservations are gone (consumed by it alone)
        const vjsLanded = cfg.account ? async () => (await cfg.account!(reservations[0])) === null : undefined;
        return await stage('pool', async () => {
          const alt = cfg.alt ? await cfg.alt() : null;
          if (claim) {
            // the claim: pk_B's signature over the digest, verified by the Ed25519 precompile in the pool transaction
            if (!alt) throw new Error('a claim needs the pool lookup table (P01_V2_ALT)');
            return sendV0([vjsIxs[0], ed25519Ix(claim.pk, claim.sig, cfg.digest(sub)), ...vjsIxs.slice(1)], rpc0, alt, vjsLanded);
          }
          // WP10c: with the lease record and the two reservations the pool transaction is a v0 one through the table
          // WP10c live flood (2026-10-06): a VJS confirmed seconds before can be missing from the open-epoch tail the
          // witness was built on; the program then refuses the stale low leaf (9123) and nothing else changed: the
          // runner re-reads the model, re-stages it and sends the pool transaction again, at most twice
          for (let k = 0; ; k++) {
            try {
              return await (alt ? sendV0(vjsIxs, rpc0, alt, vjsLanded) : send(vjsIxs, [], rpc0, undefined, vjsLanded));
            } catch (e) {
              if (k >= 2 || !/"Custom":9123(?!\d)|Custom\(9123\)/.test((e as Error).message ?? '')) throw e;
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
    },
  };
}
