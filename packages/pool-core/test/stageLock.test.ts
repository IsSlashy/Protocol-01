/**
 * fix-2026-10-11 D3 (verify F1): when the chunks or the verify fail, the stage lock was released while the flow's stage
 * writes could still be in flight, so a late write of the cut flow could land on the next flow's stage PDA. The lock
 * is now released once every stage write of the flow has settled, and a flow cut before its turn sends none.
 */
import { describe, expect, it } from 'vitest';
import { Keypair, type TransactionInstruction } from '@solana/web3.js';
import { createChainRunner, type RpcLike } from '../src/relayer/runner.js';
import { NfModel } from '../src/chain/nft.js';
import { PROOF_BYTES_V61, RECORD_BYTES } from '../src/constants.js';
import { platformCsprng, randomBytes, randomCanonicalLimbs } from '../src/rng.js';
import { disc, VERIFIER_V2, ZK_SHIELDED } from '../src/chain/ix.js';
import type { Submission } from '../src/relayer/submission.js';

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isStage = (ixs: TransactionInstruction[]) => ixs.some((ix) => ix.programId.equals(ZK_SHIELDED) && Buffer.from(ix.data.subarray(0, 8)).equals(Buffer.from(disc('vp_stage_write'))));
const isChunk = (ixs: TransactionInstruction[]) => ixs.length === 1 && ixs[0].programId.equals(VERIFIER_V2) && Buffer.from(ixs[0].data.subarray(0, 8)).equals(Buffer.from(disc('write_chunk')));

function sub(): Submission {
  const statement = randomCanonicalLimbs(platformCsprng, 40);
  statement.fill(0, 21 * 8, 22 * 8);
  statement.fill(0, 28 * 8, 33 * 8);
  return { mode: 'immediate', kind: 'real', statement, proof: randomBytes(platformCsprng, PROOF_BYTES_V61), records: [new Uint8Array(RECORD_BYTES), new Uint8Array(RECORD_BYTES)], recipient: new Uint8Array(32) };
}

/** one endpoint whose stage-write confirmations wait for `stageGate`, and whose chunks of a cut flow fail on `failChunks` */
function world() {
  let n = 0;
  let last: TransactionInstruction[] = [];
  const kinds = new Map<string, 'stage' | 'chunk' | 'other'>();
  let openGate!: () => void;
  const stageGate = new Promise<void>((r) => { openGate = r; });
  let failNow!: () => void;
  const chunkFail = new Promise<void>((r) => { failNow = r; });
  const failing = new Set<number>(); // flows (by order) whose chunks fail
  let flowOfChunk = 0;
  const log: { kind: string; at: number }[] = [];
  let stageSettled = 0;
  const rpc: RpcLike = {
    name: 'a',
    latestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1_000 }),
    sendRaw: async () => {
      const sig = `s${n++}`;
      kinds.set(sig, isStage(last) ? 'stage' : isChunk(last) ? 'chunk' : 'other');
      log.push({ kind: kinds.get(sig)!, at: performance.now() });
      return sig;
    },
    confirmed: async (sig) => {
      const k = kinds.get(sig);
      if (k === 'stage') { await stageGate; stageSettled++; return; }
      if (k === 'chunk' && failing.has(flowOfChunk)) { await chunkFail; throw new Error('custom program error: 0x1'); }
    },
  };
  const signer = Keypair.generate();
  const runner = createChainRunner({
    rpcs: [rpc], signer, bufferRentLamports: 1_228_000_000, digest: () => new Uint8Array(32), rowOf: async () => 3n,
    nfModel: async () => new NfModel(), rebroadcastMs: 0,
    pa: async () => ({ era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 }),
    onSend: (_n, ixs) => { last = ixs; },
  });
  return {
    runner, log, failing, openGate, failNow,
    setChunkFlow: (f: number) => { flowOfChunk = f; },
    stageSends: () => log.filter((l) => l.kind === 'stage').length,
    stageSettled: () => stageSettled,
  };
}

describe('the stage lock (fix-2026-10-11 D3)', () => {
  it('chunks fail while the stage writes are slow: the lock waits for them, the next flow writes its stage only after', async () => {
    const W = world();
    W.failing.add(1);
    W.setChunkFlow(1);
    const ended: { at: number; settled: number }[] = [];
    const f1 = W.runner.runFlow(sub(), { openNextTree: false, endpoints: [] }).then(
      () => { throw new Error('flow 1 must fail'); },
      (e: Error) => { ended.push({ at: performance.now(), settled: W.stageSettled() }); return e.message; },
    );
    // flow 1 holds the lock and its stage writes are out, unconfirmed
    for (let i = 0; i < 200 && W.stageSends() === 0; i++) await tick(5);
    await tick(30);
    const firstWrites = W.stageSends();
    expect(firstWrites).toBeGreaterThan(0);
    // flow 2 starts and waits for the lock (its chunks confirm)
    W.setChunkFlow(2);
    const f2 = W.runner.runFlow(sub(), { openNextTree: false, endpoints: [] });
    await tick(30);
    // flow 1's chunks fail now, its stage writes still in flight
    W.failNow();
    await tick(80);
    expect(ended.length).toBe(0); // flow 1 has not given up its lock: its stage writes have not settled
    expect(W.stageSends()).toBe(firstWrites); // flow 2 has written nothing on the stage PDA meanwhile
    W.openGate();
    expect(await f1).toMatch(/custom program error/);
    expect(ended[0].settled).toBeGreaterThanOrEqual(firstWrites); // every one of flow 1's stage writes had settled when it ended
    expect(await f2).toBeTruthy(); // flow 2 then wrote its stage and landed
    expect(W.stageSends()).toBeGreaterThan(firstWrites);
  });

  it('a flow cut while it waits for the lock sends no stage write', async () => {
    const W = world();
    W.failing.add(2);
    W.setChunkFlow(1);
    const f1 = W.runner.runFlow(sub(), { openNextTree: false, endpoints: [] });
    for (let i = 0; i < 200 && W.stageSends() === 0; i++) await tick(5);
    await tick(30);
    const firstWrites = W.stageSends();
    W.setChunkFlow(2);
    const f2 = W.runner.runFlow(sub(), { openNextTree: false, endpoints: [] }).catch((e: Error) => e.message);
    await tick(30);
    W.failNow(); // flow 2's chunks fail while flow 1 holds the lock
    await tick(30);
    W.openGate();
    expect(await f1).toBeTruthy();
    expect(await f2).toMatch(/custom program error/);
    await tick(50);
    expect(W.stageSends()).toBe(firstWrites); // flow 2 never wrote the stage
  });
});
