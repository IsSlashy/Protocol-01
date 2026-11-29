/**
 * run2 lane relayer, task 4 (2026-11-09; ops-2 finding 5): the pool transaction names the compute budget the config
 * holds now. vp_vjs requires exactly one SetComputeUnitLimit equal to P_CULIM and, when P_CUPRICE > 0, exactly one
 * SetComputeUnitPrice equal to it (programs/zk_shielded/src/value_pool/ix.rs compute_budget), else 9133. Before this
 * lane the relayer sent the constant 1,400,000 with no price, so a vp_config_apply of either value failed every VJS.
 * The read on the real programs, with a config change in the middle of a run: test/litesvm/vjsBudget.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { ComputeBudgetProgram, Keypair, type TransactionInstruction } from '@solana/web3.js';
import { createChainRunner, BUDGET_READS, customCode, type RpcLike } from '../src/relayer/runner.js';
import { NfModel } from '../src/chain/nft.js';
import { PROOF_BYTES_V61, RECORD_BYTES } from '../src/constants.js';
import { platformCsprng, randomBytes, randomCanonicalLimbs } from '../src/rng.js';
import { aggregateOf, disc, LAUNCH_VJS_BUDGET, sameVjsBudget, VERIFY_CU, vjsBudgetIxs, VJS_BUDGET_ERROR, vpVjs, ZK_SHIELDED, type PoolAccounts, type VjsBudget } from '../src/chain/ix.js';
import { parseConfig } from '../src/relayer/chainView.js';
import { launchParams } from '../src/chain/admin.js';
import type { Submission } from '../src/relayer/submission.js';

const BUDGET = ComputeBudgetProgram.programId;
const R = Keypair.generate().publicKey;
const pa = (vjsBudget?: VjsBudget): PoolAccounts => ({ era: 0n, queue: R, cptable: R, nfTree: () => R, currentTree: 0, vjsBudget });
const vjs = (p: PoolAccounts, budget?: number | VjsBudget) => vpVjs({ submitter: R, pa: p, g: 0, recipient: R, buffer: R, rentTo: R, aggregate: aggregateOf(R) }, budget);
/** the compute-budget instructions of a transaction as (tag, value) */
const budgetOf = (ixs: TransactionInstruction[]) => ixs.filter((ix) => ix.programId.equals(BUDGET)).map((ix) => {
  const d = Buffer.from(ix.data);
  return d[0] === 2 ? ['limit', BigInt(d.readUInt32LE(1))] : d[0] === 3 ? ['price', d.readBigUInt64LE(1)] : ['other', 0n];
});

describe('task 4: the pool transaction names the config budget', () => {
  it('the launch values when the pool accounts carry none (as before: 1,400,000 and no price)', () => {
    expect(LAUNCH_VJS_BUDGET).toEqual({ cuLimit: VERIFY_CU, cuPrice: 0n });
    expect(VERIFY_CU).toBe(1_400_000);
    const ixs = vjs(pa());
    expect(ixs.length).toBe(2);
    expect(budgetOf(ixs)).toEqual([['limit', 1_400_000n]]);
    expect(ixs[1].programId.equals(ZK_SHIELDED)).toBe(true);
  });

  it('the config budget: its limit, and its price only when above 0, then vp_vjs', () => {
    expect(budgetOf(vjs(pa({ cuLimit: 1_200_000, cuPrice: 0n })))).toEqual([['limit', 1_200_000n]]);
    const priced = vjs(pa({ cuLimit: 1_300_000, cuPrice: 7n }));
    expect(priced.length).toBe(3);
    expect(budgetOf(priced)).toEqual([['limit', 1_300_000n], ['price', 7n]]);
    expect(Buffer.from(priced[2].data.subarray(0, 8)).equals(Buffer.from(disc('vp_vjs')))).toBe(true);
    // an explicit budget wins over the pool accounts'; a bare number is a limit with no price
    expect(budgetOf(vjs(pa({ cuLimit: 1_300_000, cuPrice: 7n }), { cuLimit: 900_000, cuPrice: 2n }))).toEqual([['limit', 900_000n], ['price', 2n]]);
    expect(budgetOf(vjs(pa({ cuLimit: 1_300_000, cuPrice: 7n }), 987_654))).toEqual([['limit', 987_654n]]);
    expect(budgetOf(vjsBudgetIxs({ cuLimit: 1, cuPrice: 1n }))).toEqual([['limit', 1n], ['price', 1n]]);
    expect(sameVjsBudget({ cuLimit: 5, cuPrice: 1n }, { cuLimit: 5, cuPrice: 1n })).toBe(true);
    expect(sameVjsBudget({ cuLimit: 5, cuPrice: 1n }, { cuLimit: 5, cuPrice: 0n })).toBe(false);
    expect(sameVjsBudget({ cuLimit: 5, cuPrice: 1n }, { cuLimit: 6, cuPrice: 1n })).toBe(false);
  });

  it('parseConfig reads P_CULIM (17) and P_CUPRICE (18) of the live parameter block (offset 48 + 8 i)', () => {
    const b = new Uint8Array(912);
    b.set(new TextEncoder().encode('P1V2CFG'), 0);
    const P = launchParams();
    P[17] = 1_234_567n; P[18] = 89n;
    const dv = new DataView(b.buffer);
    P.forEach((v, i) => dv.setBigUint64(48 + 8 * i, v, true));
    expect(parseConfig(b).vjsBudget).toEqual({ cuLimit: 1_234_567, cuPrice: 89n });
    // the launch block (chain/admin.ts launchParams, value_pool/mod.rs launch_params): 1,400,000 and 0
    launchParams().forEach((v, i) => dv.setBigUint64(48 + 8 * i, v, true));
    expect(parseConfig(b).vjsBudget).toEqual(LAUNCH_VJS_BUDGET);
  });

  it('customCode matches the program error of one code in both phrasings, never a longer code', () => {
    expect(VJS_BUDGET_ERROR).toBe(9133);
    expect(customCode('{"InstructionError":[1,{"Custom":9133}]}', 9133)).toBe(true);
    expect(customCode('InstructionError(2, Custom(9133))', 9133)).toBe(true);
    expect(customCode('{"InstructionError":[1,{"Custom":91330}]}', 9133)).toBe(false);
    expect(customCode('InstructionError(2, Custom(91330))', 9133)).toBe(false);
    expect(customCode('InstructionError(2, Custom(9123))', 9133)).toBe(false);
  });
});

describe('task 4: the runner across a vp_config_apply', () => {
  const OLD: VjsBudget = { cuLimit: 1_400_000, cuPrice: 0n };
  const NEW: VjsBudget = { cuLimit: 1_250_000, cuPrice: 3n };
  const isVjs = (ixs: TransactionInstruction[]) => ixs.some((ix) => ix.programId.equals(ZK_SHIELDED) && Buffer.from(ix.data.subarray(0, 8)).equals(Buffer.from(disc('vp_vjs'))));
  /**
   * One flow on fake endpoints. `chain()` is the config's budget now; a pool transaction whose budget differs from it
   * fails with 9133, as vp_vjs does. `reader` is the runner's config read (default: the chain's budget).
   */
  async function run(o: { start: VjsBudget; chain: () => VjsBudget; reader?: () => Promise<VjsBudget>; noReader?: boolean; onVjs?: (n: number) => void }) {
    const signer = Keypair.generate();
    const vjsSent: [string, bigint][][] = [];
    let reads = 0;
    let n = 0;
    const rpc: RpcLike = {
      name: 'a',
      latestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1_000 }),
      sendRaw: async () => `a-${n++}`,
      confirmed: async () => {},
    };
    let pending: TransactionInstruction[] | null = null;
    const wrapped: RpcLike = {
      ...rpc,
      sendRaw: async (w) => {
        const ixs = pending; pending = null;
        if (ixs && isVjs(ixs)) {
          o.onVjs?.(vjsSent.length);
          const b = budgetOf(ixs) as [string, bigint][];
          vjsSent.push(b);
          const want = budgetOf(vjsBudgetIxs(o.chain()));
          if (JSON.stringify(b.map(([k, v]) => [k, String(v)])) !== JSON.stringify(want.map(([k, v]) => [k, String(v)]))) throw new Error(`{"InstructionError":[1,{"Custom":${VJS_BUDGET_ERROR}}]}`);
        }
        return rpc.sendRaw(w);
      },
    };
    const runner = createChainRunner({
      rpcs: [wrapped], signer, bufferRentLamports: 1_228_000_000, digest: () => new Uint8Array(32), rowOf: async () => 3n,
      nfModel: async () => new NfModel(),
      pa: async () => pa(o.start),
      vjsBudget: o.noReader ? undefined : (o.reader ?? (async () => { reads++; return o.chain(); })),
      onSend: (_n, ixs) => { pending = ixs; },
    });
    const statement = randomCanonicalLimbs(platformCsprng, 40);
    statement.fill(0, 21 * 8, 22 * 8);
    statement.fill(0, 28 * 8, 33 * 8);
    const sub: Submission = { mode: 'immediate', kind: 'real', statement, proof: randomBytes(platformCsprng, PROOF_BYTES_V61), records: [new Uint8Array(RECORD_BYTES), new Uint8Array(RECORD_BYTES)], recipient: new Uint8Array(32) };
    const r = await runner.runFlow(sub, { openNextTree: false, endpoints: [] }).then(() => 'landed', (e: Error) => e.message);
    return { r, vjsSent, reads };
  }

  it('the config changed after the flow started: the budget read with the aggregation sends the new values at once', async () => {
    const x = await run({ start: OLD, chain: () => NEW });
    expect(x.r).toBe('landed');
    expect(x.vjsSent).toEqual([[['limit', 1_250_000n], ['price', 3n]]]);
    expect(x.reads).toBe(1);
  });

  it('no change: one read, one pool transaction with the config values', async () => {
    const x = await run({ start: OLD, chain: () => OLD });
    expect(x.r).toBe('landed');
    expect(x.vjsSent).toEqual([[['limit', 1_400_000n]]]);
    expect(x.reads).toBe(1);
  });

  it('the apply lands between the read and the pool transaction: 9133, the runner reads the new budget and sends again once', async () => {
    let applied = false;
    const x = await run({ start: OLD, chain: () => (applied ? NEW : OLD), onVjs: () => { applied = true; } });
    expect(x.r).toBe('landed');
    expect(x.vjsSent).toEqual([[['limit', 1_400_000n]], [['limit', 1_250_000n], ['price', 3n]]]);
    expect(x.reads).toBe(2);
  });

  it('the apply is not yet visible to the read: the runner reads again a slot apart, and resends only with a new budget', async () => {
    let applied = false; let lag = 0;
    const x = await run({
      start: OLD, chain: () => (applied ? NEW : OLD), onVjs: () => { applied = true; },
      // the config read trails the chain by two reads after the apply (processed, not yet confirmed)
      reader: async () => (applied && ++lag > 2 ? NEW : OLD),
    });
    expect(x.r).toBe('landed');
    expect(x.vjsSent.length).toBe(2);
    expect(x.vjsSent[1]).toEqual([['limit', 1_250_000n], ['price', 3n]]);
  });

  it('a 9133 the config does not explain (the read keeps the refused budget): BUDGET_READS reads, no resend, the flow fails', async () => {
    let reads = 0;
    const x = await run({ start: OLD, chain: () => NEW, reader: async () => { reads++; return OLD; } });
    expect(x.r).toMatch(/9133/);
    expect(x.vjsSent.length).toBe(1);
    expect(reads).toBe(1 + BUDGET_READS);
  }, 10_000);

  it('at most two resends: a budget that changes at every pool transaction fails the flow at the third', async () => {
    let k = 0;
    const budgets = [OLD, NEW, { cuLimit: 1_100_000, cuPrice: 0n }, { cuLimit: 1_000_000, cuPrice: 0n }];
    const x = await run({ start: OLD, chain: () => budgets[k], onVjs: () => { k++; }, reader: async () => budgets[k] });
    expect(x.r).toMatch(/9133/);
    expect(x.vjsSent.length).toBe(3);
  });

  it('without a config reader the runner re-reads the pool accounts (pa) for the budget', async () => {
    const x = await run({ start: NEW, chain: () => NEW, noReader: true });
    expect(x.r).toBe('landed');
    expect(x.vjsSent).toEqual([[['limit', 1_250_000n], ['price', 3n]]]);
  });
});
