/**
 * The chain side of one relayed VJS (Node only): tx A (per-flow buffer), the 46
 * chunk writes fanned out over several RPC endpoints (lever 1; each provider's
 * terms of service are an open item), the 8 fragments and 3 phase-2 parts in
 * parallel, the stage writes, then vp_vjs. Every stage waits for its
 * transactions at `confirmed` through a WebSocket signature subscription
 * (lever 3), never HTTP polling. Every signature is the relayer's own key.
 */
import { createOwned, NFT_BYTES, vpOpenTree } from '../chain/admin';
import { createPrivateKey, sign as edSign } from 'node:crypto';
import { Keypair, PublicKey, Transaction, TransactionMessage, VersionedTransaction, type AddressLookupTableAccount, type TransactionInstruction } from '@solana/web3.js';
import { compileV1, encodeV1, type Lifetime } from '../chain/txv1';
import { decodeStatement } from '../vjs';
import { bufferPayload } from '../vjs';
import { planFlow, STAGE_WRITE_BYTES } from '../chain/flow';
import { closePerFlow, ed25519Ix, initPerFlowBuffer, vpMigrateV1, vpStageWrite, vpSweepMigrate, type PoolAccounts } from '../chain/ix';
import { pkFromLimbs } from '../vjs';
import type { MigrationRequest } from '../migrate';
import { stagePayload, type NfModel } from '../chain/nft';
import type { Submission } from './submission';
import type { FlowTransport } from './index';

export interface RpcLike {
  readonly name: string;
  latestBlockhash(): Promise<Lifetime>;
  sendRaw(tx: Uint8Array): Promise<string>;
  /** resolves once the signature is `confirmed` (or `processed` when asked; WebSocket subscription); rejects on a transaction error */
  confirmed(signature: string, level?: 'processed' | 'confirmed'): Promise<void>;
}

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
  /** rent of a nullifier tree account (224,144 bytes), paid when the relayer opens the next tree itself (SD 8 check 5) */
  nftRentLamports?: number;
  /** per-stage timing hook for the bench (ms) */
  onStage?: (stage: 'txA' | 'chunks' | 'verify' | 'pool', ms: number) => void;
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
   * WP10b opt-in: the chunk, stage and verify transactions wait for `processed` only, so the next stage starts a slot
   * or two earlier. Tx A and vp_vjs keep `confirmed`. A dropped fork then fails the flow (vp_vjs refuses), which the
   * wallet retries; no value moves before vp_vjs. Default `confirmed`.
   */
  stageCommitment?: 'processed' | 'confirmed';
}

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
  // the spare buffer (opt-in): made by the relayer key ahead of the next flow
  let spare: Promise<Keypair> | null = null;
  function makeSpare(): Promise<Keypair> {
    const b = Keypair.generate();
    const p = sendAny(initPerFlowBuffer(cfg.signer.publicKey, b.publicKey, cfg.bufferRentLamports), [b], cfg.rpcs[0]).then(() => { opened(b); return b; });
    p.catch(() => { if (spare === p) spare = null; });
    return p;
  }

  const keyOf = (k: Keypair) => createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(k.secretKey.subarray(0, 32))]), format: 'der', type: 'pkcs8' });
  async function sendV0Any(ixs: TransactionInstruction[], rpc: RpcLike, alt: AddressLookupTableAccount, level?: 'processed' | 'confirmed'): Promise<string> {
    const lt = await life();
    const msg = new TransactionMessage({ payerKey: cfg.signer.publicKey, recentBlockhash: lt.blockhash, instructions: ixs }).compileToV0Message([alt]);
    const tx = new VersionedTransaction(msg);
    tx.sign([cfg.signer]);
    const wire = tx.serialize();
    if (wire.length > 1_232) throw new Error(`v0 transaction ${wire.length} bytes`);
    cfg.onSend?.(rpc.name, ixs, wire.length);
    const sig = await rpc.sendRaw(wire);
    sent.set(rpc.name, (sent.get(rpc.name) ?? 0) + 1);
    await (level ? rpc.confirmed(sig, level) : rpc.confirmed(sig));
    return sig;
  }
  async function sendAny(ixs: TransactionInstruction[], extra: Keypair[], rpc: RpcLike, level?: 'processed' | 'confirmed'): Promise<string> {
    const lt = await life();
    // legacy when it fits (the mirror reads pool transactions with the stock decoders), v1 otherwise (the 3,840-byte chunks)
    let wire: Uint8Array | null = null;
    try {
      const tx = new Transaction({ feePayer: cfg.signer.publicKey, blockhash: lt.blockhash, lastValidBlockHeight: lt.lastValidBlockHeight }).add(...ixs);
      tx.sign(cfg.signer, ...extra);
      wire = new Uint8Array(tx.serialize());
    } catch {
      wire = null;
    }
    if (!wire) {
      const signers = new Map([cfg.signer, ...extra].map((k) => [k.publicKey.toBase58(), keyOf(k)]));
      const { messageBytes, signers: order } = compileV1(ixs, cfg.signer.publicKey, lt);
      wire = encodeV1(messageBytes, order, (a) => {
        const k = signers.get(a);
        if (!k) throw new Error(`no key for signer ${a}`);
        return new Uint8Array(edSign(null, messageBytes, k));
      });
    }
    cfg.onSend?.(rpc.name, ixs, wire.length);
    const sig = await rpc.sendRaw(wire);
    sent.set(rpc.name, (sent.get(rpc.name) ?? 0) + 1);
    await (level ? rpc.confirmed(sig, level) : rpc.confirmed(sig));
    return sig;
  }
  const next = () => cfg.rpcs[rr++ % cfg.rpcs.length];
  async function stage<T>(name: 'txA' | 'chunks' | 'verify' | 'pool', f: () => Promise<T>): Promise<T> {
    const t0 = performance.now();
    const out = await f();
    cfg.onStage?.(name, performance.now() - t0);
    return out;
  }

  return {
    sent,
    lockedRent: () => BigInt(locked.size) * perBuffer,
    liveBuffers: () => live,
    lockedBuffers: () => locked,
    forget(buffers) { for (const k of buffers) { locked.delete(k); live.delete(k); } },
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
      const send = (ixs: TransactionInstruction[], extra: Keypair[], rpc: RpcLike, level?: 'processed' | 'confirmed') => { take(); return sendAny(ixs, extra, rpc, level); };
      const mid = cfg.stageCommitment === 'processed' ? 'processed' as const : undefined;
      const sendV0 = (ixs: TransactionInstruction[], rpc: RpcLike, alt: AddressLookupTableAccount) => { take(); return sendV0Any(ixs, rpc, alt); };
      const st = decodeStatement(sub.statement);
      const pkB = st.pk.some((b) => b !== 0) ? pkFromLimbs(st.pk) : null;
      if (st.pk.some((b) => b !== 0) && (!pkB || !sub.claimSig)) throw new Error('claim without its key or signature');
      const claim = pkB && sub.claimSig ? { pk: pkB, sig: sub.claimSig } : null;
      // WP10b: the reads the flow needs start now and overlap tx A (pool accounts, checkpoint row, nullifier model)
      const paP = cfg.pa();
      const rowP = cfg.rowOf(st.tLo);
      const modelP = cfg.nfModel(Number(st.g));
      for (const p of [paP, rowP, modelP] as Promise<unknown>[]) p.catch(() => {});
      const pa = await paP;
      if (opts.openNextTree) {
        // SD 8 check 5: the current tree has no room for this flow's leaves and the next one is not open
        if (cfg.nftRentLamports === undefined) throw new Error('opening the next tree needs nftRentLamports');
        const nft = Keypair.generate();
        await send([createOwned(cfg.signer.publicKey, nft.publicKey, NFT_BYTES, cfg.nftRentLamports)], [nft], cfg.rpcs[0]);
        await send([vpOpenTree(cfg.signer.publicKey, pa.era, pa.currentTree + 1, nft.publicKey)], [], cfg.rpcs[0]);
      }
      const submitter = cfg.signer.publicKey;
      let buffer: Keypair;
      const ready = cfg.spareBuffer ? spare : null;
      if (ready) spare = null;
      const made = ready ? await ready.catch(() => null) : null;
      if (made) {
        take(); // the spare stands for this flow's tx A in the per-flow limit
        buffer = made;
        cfg.onStage?.('txA', 0);
      } else {
        buffer = Keypair.generate();
        const b = buffer;
        await stage('txA', () => send(initPerFlowBuffer(submitter, b.publicKey, cfg.bufferRentLamports), [b], cfg.rpcs[0]));
        opened(b);
      }
      const key = buffer.publicKey.toBase58();
      try {
        const sig = await afterTxA();
        live.delete(key); locked.delete(key); // the pool transaction closed the buffer
        return sig;
      } catch (e) {
        live.delete(key);
        // an abandoned flow: the buffer and its receipts close, the rent comes back (best effort; a pool transaction
        // that did land has already closed the buffer, and this close then fails harmlessly). A close that fails
        // leaves the buffer in the book as locked and not live: the reaper closes it later.
        try { await sendAny([closePerFlow(submitter, buffer.publicKey)], [], cfg.rpcs[0]); locked.delete(key); } catch { /* reported by the flow error */ }
        throw e;
      } finally {
        if (cfg.spareBuffer && !spare) spare = makeSpare();
      }
      async function afterTxA(): Promise<string> {
      const row = await rowP;
      const plan = planFlow({
        submitter, buffer: buffer.publicKey, payload: bufferPayload(sub.proof, sub.records), statement: sub.statement,
        digest: cfg.digest(sub), pa, g: Number(st.g), recipient: st.vOut > 0n ? new PublicKey(sub.recipient) : submitter,
        stage: stagePayload(sub.statement, row, await modelP, st.nf1, st.nf2),
      });
      const vjsIxs = plan.pool[plan.pool.length - 1];
      // the stage writes never touch the buffer: they go out with the chunks, under the stage lock (one stage PDA
      // per relayer key); a flow that had to wait re-reads the nullifier model once the previous flow is done
      const lock = stageLock();
      try {
        const stageDone = (async () => {
          let stageTxs = plan.pool.slice(0, -1);
          if (await lock.waited) {
            const fresh = stagePayload(sub.statement, row, await cfg.nfModel(Number(st.g)), st.nf1, st.nf2);
            stageTxs = [];
            for (let o = 0; o < fresh.length; o += STAGE_WRITE_BYTES) stageTxs.push([vpStageWrite(submitter, o, fresh.slice(o, o + STAGE_WRITE_BYTES))]);
          }
          for (const ixs of stageTxs) await send(ixs, [], cfg.rpcs[0], mid);
        })();
        stageDone.catch(() => {});
        await stage('chunks', () => Promise.all(plan.chunks.map((ixs) => send(ixs, [], next(), mid))));
        await stage('verify', () => Promise.all([...plan.verify.map((ixs) => send(ixs, [], next(), mid)), stageDone]));
        return await stage('pool', async () => {
          const pool = cfg.rpcs[0];
          if (claim) {
            // the claim: pk_B's signature over the digest, verified by the Ed25519 precompile in the pool transaction
            const alt = cfg.alt ? await cfg.alt() : null;
            if (!alt) throw new Error('a claim needs the pool lookup table (P01_V2_ALT)');
            return sendV0([vjsIxs[0], ed25519Ix(claim.pk, claim.sig, cfg.digest(sub)), ...vjsIxs.slice(1)], pool, alt);
          }
          return send(vjsIxs, [], pool);
        });
      } finally {
        lock.release();
      }
      }
    },
  };
}
