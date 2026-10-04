/**
 * The chain side of one relayed VJS (Node only): tx A (per-flow buffer), the 46
 * chunk writes fanned out over several RPC endpoints (lever 1; each provider's
 * terms of service are an open item), the 8 fragments and 3 phase-2 parts in
 * parallel, the stage writes, then vp_vjs. Every stage waits for its
 * transactions at `confirmed` through a WebSocket signature subscription
 * (lever 3), never HTTP polling. Every signature is the relayer's own key.
 */
import { createPrivateKey, sign as edSign } from 'node:crypto';
import { Keypair, PublicKey, Transaction, type TransactionInstruction } from '@solana/web3.js';
import { compileV1, encodeV1, type Lifetime } from '../chain/txv1.js';
import { decodeStatement } from '../vjs.js';
import { bufferPayload } from '../vjs.js';
import { planFlow } from '../chain/flow.js';
import { initPerFlowBuffer, type PoolAccounts } from '../chain/ix.js';
import { stagePayload, type NfModel } from '../chain/nft.js';
import type { Submission } from './submission.js';
import type { FlowTransport } from './index.js';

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
  /** per-stage timing hook for the bench (ms) */
  onStage?: (stage: 'txA' | 'chunks' | 'verify' | 'pool', ms: number) => void;
  /** test and bench hook: every transaction sent, with its endpoint and wire size */
  onSend?: (rpc: string, ixs: TransactionInstruction[], wireBytes: number) => void;
}

export function createChainRunner(cfg: ChainRunnerConfig): FlowTransport & { sent: Map<string, number> } {
  if (cfg.rpcs.length === 0) throw new Error('at least one RPC endpoint');
  const sent = new Map<string, number>(); // per endpoint name: transactions sent (fan-out record, no client data)
  let rr = 0;

  const keyOf = (k: Keypair) => createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(k.secretKey.subarray(0, 32))]), format: 'der', type: 'pkcs8' });
  async function send(ixs: TransactionInstruction[], extra: Keypair[], rpc: RpcLike): Promise<string> {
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
    async runFlow(sub, opts) {
      void opts;
      const st = decodeStatement(sub.statement);
      const pa = await cfg.pa();
      const buffer = Keypair.generate();
      const submitter = cfg.signer.publicKey;
      await stage('txA', () => send(initPerFlowBuffer(submitter, buffer.publicKey, cfg.bufferRentLamports), [buffer], cfg.rpcs[0]));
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
        for (const ixs of plan.pool) sig = await send(ixs, [], pool);
        return sig;
      });
    },
  };
}
