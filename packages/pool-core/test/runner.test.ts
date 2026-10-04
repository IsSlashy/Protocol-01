/** Chain runner: fan-out over endpoints (lever 1), stage order, one signer, WebSocket-style confirmations. */
import { describe, expect, it } from 'vitest';
import { Keypair, type TransactionInstruction } from '@solana/web3.js';
import { createChainRunner, type RpcLike } from '../src/relayer/runner.js';
import { NfModel } from '../src/chain/nft.js';
import { CHUNKS, FRAGMENTS, PROOF_BYTES_V48, RECORD_BYTES } from '../src/constants.js';
import { platformCsprng, randomBytes, randomCanonicalLimbs } from '../src/rng.js';
import { PHASE2_PARTS, VERIFIER_V2, ZK_SHIELDED } from '../src/chain/ix.js';
import type { Submission } from '../src/relayer/submission.js';

type Sent = { name: string; ixs: TransactionInstruction[]; bytes: number; at: number };
function fakeRpc(name: string, clock: { t: number }): RpcLike {
  let n = 0;
  return {
    name,
    latestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1_000 }),
    sendRaw: async () => `${name}-${n++}`,
    confirmed: async () => { clock.t += 1; },
  };
}

describe('chain runner', () => {
  it('tx A, then 46 chunks fanned out, then 11 verify txs, then the pool tx; one signer throughout', async () => {
    const log: Sent[] = [];
    const clock = { t: 0 };
    const signer = Keypair.generate();
    const rpcs = ['helius', 'provider-b', 'provider-c'].map((n) => fakeRpc(n, clock));
    const stages: string[] = [];
    const runner = createChainRunner({
      rpcs, signer, bufferRentLamports: 1_228_000_000, digest: () => new Uint8Array(32), rowOf: async () => 3n,
      nfModel: async () => new NfModel(),
      pa: async () => ({ era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 }),
      onStage: (s) => stages.push(s),
      onSend: (name, ixs, bytes) => log.push({ name, ixs, bytes, at: clock.t }),
    });
    const statement = randomCanonicalLimbs(platformCsprng, 40);
    statement.fill(0, 21 * 8, 22 * 8); // v_out = 0: internal payment
    const sub: Submission = { mode: 'immediate', kind: 'real', statement, proof: randomBytes(platformCsprng, PROOF_BYTES_V48), records: [new Uint8Array(RECORD_BYTES), new Uint8Array(RECORD_BYTES)], recipient: new Uint8Array(32) };
    const sig = await runner.runFlow(sub, { openNextTree: false, endpoints: [] });
    expect(sig.length).toBeGreaterThan(0);
    expect(stages).toEqual(['txA', 'chunks', 'verify', 'pool']);
    const prog = (l: Sent) => l.ixs[l.ixs.length - 1].programId;
    const chunkTxs = log.filter((l) => prog(l).equals(VERIFIER_V2) && l.ixs.length === 1);
    expect(chunkTxs.length).toBe(CHUNKS);
    const per = new Map<string, number>();
    for (const c of chunkTxs) per.set(c.name, (per.get(c.name) ?? 0) + 1);
    expect([...per.values()].sort()).toEqual([15, 15, 16]);
    const verifyTxs = log.filter((l) => prog(l).equals(VERIFIER_V2) && l.ixs.length === 2 && l !== log[0]);
    expect(verifyTxs.length).toBe(FRAGMENTS + PHASE2_PARTS);
    const poolTxs = log.filter((l) => prog(l).equals(ZK_SHIELDED));
    expect(poolTxs.length).toBeGreaterThanOrEqual(2);
    // order: every chunk after tx A confirmed, every verify after the last chunk, the pool txs last
    const lastChunk = Math.max(...chunkTxs.map((c) => c.at));
    expect(Math.min(...chunkTxs.map((c) => c.at))).toBeGreaterThanOrEqual(1);
    expect(Math.min(...verifyTxs.map((c) => c.at))).toBeGreaterThanOrEqual(lastChunk);
    expect(log[log.length - 1].ixs.some((ix) => ix.programId.equals(ZK_SHIELDED) && ix.keys[0].pubkey.equals(signer.publicKey) && ix.keys[0].isSigner)).toBe(true);
    // the submitter key signs every transaction and pays its fee
    for (const l of log) { expect(l.bytes).toBeLessThanOrEqual(4_096); expect(l.ixs.every((ix) => ix.keys.filter((k) => k.isSigner).every((k) => k.pubkey.equals(signer.publicKey) || l === log[0]))).toBe(true); }
    expect(runner.sent.size).toBe(3);
    // the pool transactions travel as legacy transactions (the mirror reads them with the stock decoders)
    for (const p of poolTxs) expect(p.bytes, `pool tx ${p.bytes} B`).toBeLessThanOrEqual(1_232);
    console.log(`WIRE vp_vjs ${poolTxs[poolTxs.length - 1].bytes} B, chunk max ${Math.max(...chunkTxs.map((c) => c.bytes))} B`);
  });
});
