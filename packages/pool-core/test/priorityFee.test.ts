/**
 * Audit 2026-12-04 (R-1, item 3 of its fix): the runner refuses to sign any transaction whose ComputeBudget
 * instructions can cost more priority fee than its ceiling (maxPriorityFeeLamports, by default one flow's
 * MAX_POOL_PRIORITY_FEE_LAMPORTS), or that carries a ComputeBudget instruction none of our paths writes.
 */
import { describe, expect, it } from 'vitest';
import { ComputeBudgetProgram, Keypair, PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js';
import { assertPriorityFee, MAX_TX_CU_LIMIT, priorityFeeOf } from '../src/relayer/priorityFee.js';
import { createChainRunner, type RpcLike } from '../src/relayer/runner.js';
import { MAX_POOL_PRIORITY_FEE_LAMPORTS } from '../src/relayer/guards.js';
import { DEPOSIT_CU, DEPOSIT_CU_PRICE_MICROLAMPORTS, LAUNCH_VJS_BUDGET, vjsBudgetIxs, vjsPriorityFee, ZK_SHIELDED } from '../src/chain/ix.js';
import { V1_VERIFIER, type MigrationRequest } from '../src/migrate.js';
import { withCuLimit } from '../src/chain/cuLimits.js';

const budgetIx = (data: number[]) => new TransactionInstruction({ programId: ComputeBudgetProgram.programId, keys: [], data: Buffer.from(data) });
const ours = new TransactionInstruction({ programId: ZK_SHIELDED, keys: [], data: Buffer.alloc(8) });
const feeOf = (ixs: TransactionInstruction[]) => { const r = priorityFeeOf(ixs); if ('refused' in r) throw new Error(r.refused); return r.fee; };

describe('priorityFeeOf', () => {
  it('ceil(limit x price / 1,000,000), the same count as vjsPriorityFee; no price is no fee', () => {
    expect(feeOf([ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ours])).toBe(0n);
    expect(feeOf([ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 156_472n }), ours]))
      .toBe(vjsPriorityFee({ cuLimit: 1_400_000, cuPrice: 156_472n }));
    expect(feeOf([ComputeBudgetProgram.setComputeUnitLimit({ units: 3 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1n }), ours])).toBe(1n);
    // the deposit's own budget: 364,000 CU at 1,000 micro-lamports, 364 lamports
    expect(feeOf([ComputeBudgetProgram.setComputeUnitLimit({ units: DEPOSIT_CU }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: DEPOSIT_CU_PRICE_MICROLAMPORTS }), ours])).toBe(364n);
  });
  it('a price with no limit is counted at the runtime\'s largest limit, not the default of one instruction', () => {
    expect(feeOf([ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000n }), ours])).toBe(MAX_TX_CU_LIMIT);
  });
  it('a limit above the runtime\'s largest is counted as named (the guard counts high, never low)', () => {
    expect(feeOf([budgetIx([2, 0xff, 0xff, 0xff, 0xff]), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000n })])).toBe(4_294_967_295n);
  });
  it('refuses what none of our paths writes: RequestUnits, a heap frame, a loaded-data limit, a second limit or price, a malformed or empty one', () => {
    const refused = (ixs: TransactionInstruction[]) => 'refused' in priorityFeeOf(ixs);
    expect(refused([budgetIx([0, 0x40, 0x0d, 0x03, 0x00, 0xff, 0xff, 0xff, 0xff])])).toBe(true);
    expect(refused([budgetIx([1, 0, 0, 4, 0])])).toBe(true);
    expect(refused([budgetIx([4, 0, 0, 1, 0])])).toBe(true);
    expect(refused([ComputeBudgetProgram.setComputeUnitLimit({ units: 1 }), ComputeBudgetProgram.setComputeUnitLimit({ units: 2 })])).toBe(true);
    expect(refused([ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 0n }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 0n })])).toBe(true);
    expect(refused([budgetIx([2, 0, 0, 0])])).toBe(true);
    expect(refused([budgetIx([3, 0, 0, 0, 0, 0, 0, 0, 0, 0])])).toBe(true);
    expect(refused([budgetIx([])])).toBe(true);
    // another program's instruction that starts with a ComputeBudget tag is not read
    expect(refused([new TransactionInstruction({ programId: ZK_SHIELDED, keys: [], data: Buffer.from([0, 1, 2]) })])).toBe(false);
  });
});

describe('assertPriorityFee at the default ceiling keeps every budget the relayer writes', () => {
  it('the pool transaction at launch, at the most the flow ceiling allows, and one micro-lamport above it', () => {
    expect(() => assertPriorityFee(vjsBudgetIxs(LAUNCH_VJS_BUDGET), MAX_POOL_PRIORITY_FEE_LAMPORTS)).not.toThrow();
    const top = (MAX_POOL_PRIORITY_FEE_LAMPORTS * 1_000_000n) / 1_400_000n;
    expect(vjsPriorityFee({ cuLimit: 1_400_000, cuPrice: top })).toBeLessThanOrEqual(MAX_POOL_PRIORITY_FEE_LAMPORTS);
    expect(() => assertPriorityFee(vjsBudgetIxs({ cuLimit: 1_400_000, cuPrice: top }), MAX_POOL_PRIORITY_FEE_LAMPORTS)).not.toThrow();
    expect(() => assertPriorityFee(vjsBudgetIxs({ cuLimit: 1_400_000, cuPrice: top + 1n }), MAX_POOL_PRIORITY_FEE_LAMPORTS)).toThrow(/above the ceiling/);
  });
  it('a kind the CU table names gets its limit and no price: no fee', () => {
    expect(feeOf(withCuLimit([ours]))).toBe(0n);
  });
});

describe('the runner signs nothing past the ceiling (the R-1 upload, sent below checkMigration)', () => {
  function runnerWith(sentWires: Uint8Array[], maxPriorityFeeLamports?: bigint) {
    const rpc: RpcLike = {
      name: 'only',
      latestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1_000 }),
      sendRaw: async (wire) => { sentWires.push(wire); return `sig-${sentWires.length}`; },
      confirmed: async () => {},
    };
    const signer = Keypair.generate();
    const runner = createChainRunner({
      rpcs: [rpc], signer, bufferRentLamports: 0, digest: () => new Uint8Array(32), rowOf: async () => 0n,
      nfModel: async () => { throw new Error('no flow in this test'); },
      pa: async () => ({ era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 }),
      rebroadcastMs: 0, sendAttempts: 1, maxPriorityFeeLamports,
    });
    return { runner, signer };
  }
  const migration = (relayer: PublicKey, upload: TransactionInstruction[]): MigrationRequest => ({
    pool: { denomination: 1_000_000_000n, pool: Keypair.generate().publicKey, tree: Keypair.generate().publicKey },
    c7Buffer: Keypair.generate().publicKey,
    uploads: [new Transaction({ feePayer: relayer, blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 0 }).add(...upload)],
    args: { nullifier: new Uint8Array(32), merkleRoot: new Uint8Array(32), subtreeRoot: 0n, siblings: [], directions: [], era: 0n, x: new Uint8Array(32) },
  });

  it('the attack\'s upload (a limit of 1,400,000 at 10^12 micro-lamports) is refused before any send', async () => {
    const sent: Uint8Array[] = [];
    const { runner, signer } = runnerWith(sent);
    const m = migration(signer.publicKey, [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000_000_000n }),
    ]);
    await expect(runner.runMigration!(m)).rejects.toThrow(/refused to sign: priority fee 1400000000000 lamports above the ceiling/);
    expect(sent).toEqual([]);
  });
  it('a price beside a verifier instruction, under a ceiling the operator lowered, is refused the same', async () => {
    const sent: Uint8Array[] = [];
    const { runner, signer } = runnerWith(sent, 1_000n);
    const m = migration(signer.publicKey, [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000n }),
      new TransactionInstruction({ programId: V1_VERIFIER, keys: [{ pubkey: signer.publicKey, isSigner: true, isWritable: true }], data: Buffer.alloc(16) }),
    ]);
    await expect(runner.runMigration!(m)).rejects.toThrow(/1400 lamports above the ceiling 1000/);
    expect(sent).toEqual([]);
  });
  it('RequestUnits with an additional fee is refused before any send', async () => {
    const sent: Uint8Array[] = [];
    const { runner, signer } = runnerWith(sent);
    const m = migration(signer.publicKey, [budgetIx([0, 0x40, 0x0d, 0x03, 0x00, 0xff, 0xff, 0xff, 0xff])]);
    await expect(runner.runMigration!(m)).rejects.toThrow(/refused to sign: ComputeBudget instruction 0/);
    expect(sent).toEqual([]);
  });
  it('an upload the v1 prover writes (its limit, a verifier instruction) is signed and sent', async () => {
    const sent: Uint8Array[] = [];
    const { runner, signer } = runnerWith(sent);
    const m = migration(signer.publicKey, [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
      new TransactionInstruction({ programId: V1_VERIFIER, keys: [{ pubkey: signer.publicKey, isSigner: true, isWritable: true }], data: Buffer.alloc(16) }),
    ]);
    // the upload goes out; vp_migrate_v1 after it is sent too (the fake chain confirms everything)
    await runner.runMigration!(m);
    expect(sent.length).toBe(2);
  });
});
