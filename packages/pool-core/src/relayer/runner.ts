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
import { planFlow } from '../chain/flow';
import { closePerFlow, ed25519Ix, initPerFlowBuffer, vpMigrateV1, vpSweepMigrate, type PoolAccounts } from '../chain/ix';
import { pkFromLimbs } from '../vjs';
import type { MigrationRequest } from '../migrate';
import { stagePayload, type NfModel } from '../chain/nft';
import type { Submission } from './submission';
import type { FlowTransport } from './index';

export interface RpcLike {
  readonly name: string;
  latestBlockhash(): Promise<Lifetime>;
  sendRaw(tx: Uint8Array): Promise<string>;
  /** resolves once the signature is `confirmed` (WebSocket subscription); rejects on a transaction error */
  confirmed(signature: string): Promise<void>;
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
}

export function createChainRunner(cfg: ChainRunnerConfig): FlowTransport & { sent: Map<string, number> } {
  if (cfg.rpcs.length === 0) throw new Error('at least one RPC endpoint');
  const sent = new Map<string, number>(); // per endpoint name: transactions sent (fan-out record, no client data)
  let rr = 0;

  const keyOf = (k: Keypair) => createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(k.secretKey.subarray(0, 32))]), format: 'der', type: 'pkcs8' });
  async function sendV0Any(ixs: TransactionInstruction[], rpc: RpcLike, alt: AddressLookupTableAccount): Promise<string> {
    const life = await rpc.latestBlockhash();
    const msg = new TransactionMessage({ payerKey: cfg.signer.publicKey, recentBlockhash: life.blockhash, instructions: ixs }).compileToV0Message([alt]);
    const tx = new VersionedTransaction(msg);
    tx.sign([cfg.signer]);
    const wire = tx.serialize();
    if (wire.length > 1_232) throw new Error(`v0 transaction ${wire.length} bytes`);
    cfg.onSend?.(rpc.name, ixs, wire.length);
    const sig = await rpc.sendRaw(wire);
    sent.set(rpc.name, (sent.get(rpc.name) ?? 0) + 1);
    await rpc.confirmed(sig);
    return sig;
  }
  async function sendAny(ixs: TransactionInstruction[], extra: Keypair[], rpc: RpcLike): Promise<string> {
    const life = await rpc.latestBlockhash();
    // legacy when it fits (the mirror reads pool transactions with the stock decoders), v1 otherwise (the 3,840-byte chunks)
    let wire: Uint8Array | null = null;
    try {
      const tx = new Transaction({ feePayer: cfg.signer.publicKey, blockhash: life.blockhash, lastValidBlockHeight: life.lastValidBlockHeight }).add(...ixs);
      tx.sign(cfg.signer, ...extra);
      wire = new Uint8Array(tx.serialize());
    } catch {
      wire = null;
    }
    if (!wire) {
      const signers = new Map([cfg.signer, ...extra].map((k) => [k.publicKey.toBase58(), keyOf(k)]));
      const { messageBytes, signers: order } = compileV1(ixs, cfg.signer.publicKey, life);
      wire = encodeV1(messageBytes, order, (a) => {
        const k = signers.get(a);
        if (!k) throw new Error(`no key for signer ${a}`);
        return new Uint8Array(edSign(null, messageBytes, k));
      });
    }
    cfg.onSend?.(rpc.name, ixs, wire.length);
    const sig = await rpc.sendRaw(wire);
    sent.set(rpc.name, (sent.get(rpc.name) ?? 0) + 1);
    await rpc.confirmed(sig);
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
      const send = (ixs: TransactionInstruction[], extra: Keypair[], rpc: RpcLike) => { take(); return sendAny(ixs, extra, rpc); };
      const sendV0 = (ixs: TransactionInstruction[], rpc: RpcLike, alt: AddressLookupTableAccount) => { take(); return sendV0Any(ixs, rpc, alt); };
      const st = decodeStatement(sub.statement);
      const pkB = st.pk.some((b) => b !== 0) ? pkFromLimbs(st.pk) : null;
      if (st.pk.some((b) => b !== 0) && (!pkB || !sub.claimSig)) throw new Error('claim without its key or signature');
      const claim = pkB && sub.claimSig ? { pk: pkB, sig: sub.claimSig } : null;
      const pa = await cfg.pa();
      if (opts.openNextTree) {
        // SD 8 check 5: the current tree has no room for this flow's leaves and the next one is not open
        if (cfg.nftRentLamports === undefined) throw new Error('opening the next tree needs nftRentLamports');
        const nft = Keypair.generate();
        await send([createOwned(cfg.signer.publicKey, nft.publicKey, NFT_BYTES, cfg.nftRentLamports)], [nft], cfg.rpcs[0]);
        await send([vpOpenTree(cfg.signer.publicKey, pa.era, pa.currentTree + 1, nft.publicKey)], [], cfg.rpcs[0]);
      }
      const buffer = Keypair.generate();
      const submitter = cfg.signer.publicKey;
      await stage('txA', () => send(initPerFlowBuffer(submitter, buffer.publicKey, cfg.bufferRentLamports), [buffer], cfg.rpcs[0]));
      try {
        return await afterTxA();
      } catch (e) {
        // an abandoned flow: the buffer and its receipts close, the rent comes back (best effort; a pool transaction
        // that did land has already closed the buffer, and this close then fails harmlessly)
        try { await sendAny([closePerFlow(submitter, buffer.publicKey)], [], cfg.rpcs[0]); } catch { /* reported by the flow error */ }
        throw e;
      }
      async function afterTxA(): Promise<string> {
      const model = await cfg.nfModel(Number(st.g));
      const plan = planFlow({
        submitter, buffer: buffer.publicKey, payload: bufferPayload(sub.proof, sub.records), statement: sub.statement,
        digest: cfg.digest(sub), pa, g: Number(st.g), recipient: st.vOut > 0n ? new PublicKey(sub.recipient) : submitter,
        stage: stagePayload(sub.statement, await cfg.rowOf(st.tLo), model, st.nf1, st.nf2),
      });
      await stage('chunks', () => Promise.all(plan.chunks.map((ixs) => send(ixs, [], next()))));
      await stage('verify', () => Promise.all(plan.verify.map((ixs) => send(ixs, [], next()))));
      return stage('pool', async () => {
        const pool = cfg.rpcs[0];
        let sig = '';
        for (const [k, ixs] of plan.pool.entries()) {
          if (k === plan.pool.length - 1 && claim) {
            // the claim: pk_B's signature over the digest, verified by the Ed25519 precompile in the pool transaction
            const alt = cfg.alt ? await cfg.alt() : null;
            if (!alt) throw new Error('a claim needs the pool lookup table (P01_V2_ALT)');
            sig = await sendV0([ixs[0], ed25519Ix(claim.pk, claim.sig, cfg.digest(sub)), ...ixs.slice(1)], pool, alt);
          } else sig = await send(ixs, [], pool);
        }
        return sig;
      });
      }
    },
  };
}
