/**
 * ops-2026-11-03: the flush planner (server/flushPlan.ts) against the program's own accounting (ctree.rs step, ix.rs
 * flush) and against the CU the devnet crank measured on 2026-10-04 (c01-crank.jsonl in
 * D:\Protocol-01-HQ\v2-run-backup\logs\v2f-wp10): a flush transaction runs at most 13 Poseidon2 permutations of
 * 95,462 CU each (ix.rs FLUSH_PERMS).
 */
import { describe, expect, it } from 'vitest';
import { batchK, flushOnce, flushPlan, idleTree, treeStepOf, FLUSH_PERMS, TREE_DEPTH } from '../src/server/flushPlan.js';
import { u64le } from '../src/felt.js';
import { mulberry32 } from './crankSim.js';

/** permutations of one batch of 2^k leaves: 2^k - 1 to fold it, 22 - k to climb */
const batchPerms = (k: number) => (1 << k) - 1 + TREE_DEPTH - k;

describe('the flush planner', () => {
  it('batch_k: the largest 2^k <= min(32, queued) that the leaf count is a multiple of', () => {
    expect(batchK(0n, 1n)).toBe(0);
    expect(batchK(0n, 2n)).toBe(1);
    expect(batchK(0n, 1_000n)).toBe(5);
    expect(batchK(1n, 1_000n)).toBe(0);
    expect(batchK(2n, 4n)).toBe(1);
    expect(batchK(4n, 3n)).toBe(1);
    expect(batchK(96n, 64n)).toBe(5);
    expect(batchK(48n, 64n)).toBe(4);
  });

  it('a lone leaf costs 22 permutations in 2 transactions (13 + 9); a batch of 32 costs 48 in 4', () => {
    expect(flushPlan(idleTree(0n), 1n)).toEqual({ txs: 2, batches: [1n], perms: [13, 9] });
    expect(flushPlan(idleTree(0n), 2n)).toEqual({ txs: 2, batches: [2n], perms: [13, 9] });
    const p32 = flushPlan(idleTree(0n), 32n);
    expect(p32.batches).toEqual([32n]);
    expect(p32.perms.reduce((a, b) => a + b, 0)).toBe(batchPerms(5));
    expect(p32.txs).toBe(4);
    // 1,024 leaves on an aligned tree: 32 batches of 32, 128 transactions (the plan review's estimate, now computed)
    const full = flushPlan(idleTree(0n), 1_024n);
    expect(full.batches.length).toBe(32);
    expect(full.txs).toBe(128);
  });

  it('matches the measured devnet flushes: each transaction is its permutations x 95,462 CU plus under 6,000 of overhead', () => {
    // c01-crank.jsonl 2026-10-04T20:55:50Z..20:55:58Z: (queue head, tail) before each flush and its measured CU
    const measured: [number, number, number][] = [[0, 1, 1_243_744], [0, 2, 864_723], [1, 3, 1_243_882], [1, 4, 864_710], [2, 6, 1_244_042], [2, 6, 864_884]];
    // replay them: leaves in the tree = head, queued = tail - head
    let t = idleTree(0n);
    for (const [head, tail, cu] of measured) {
      expect(t.phase === 0 ? t.leaves : t.bstart).toBe(BigInt(head));
      const r = flushOnce(t, BigInt(tail - head));
      const over = cu - r.used * 95_462;
      expect(over).toBeGreaterThan(0);
      expect(over).toBeLessThan(6_000);
      t = r.next;
    }
    // value_pool.rs litesvm (f05-value-pool-all-measure.txt, 2026-10-05): aligned batches of 4 and 8, two transactions each
    for (const [k, cus] of [[2, [1_244_332, 959_837]], [3, [1_244_955, 1_245_590]]] as [number, number[]][]) {
      const p = flushPlan(idleTree(0n), BigInt(1 << k));
      expect(p.txs).toBe(2);
      p.perms.forEach((n, i) => { const over = cus[i] - n * 95_462; expect(over).toBeGreaterThan(0); expect(over).toBeLessThan(6_000); });
    }
  });

  it('for 2,000 random states and queues: every transaction stays within 13 permutations, the batches add up to the queue, and the total is the sum of the batch costs', () => {
    const rng = mulberry32(11);
    for (let n = 0; n < 2_000; n++) {
      const leaves = BigInt(Math.floor(rng() * 5_000));
      const queued = BigInt(1 + Math.floor(rng() * 1_200));
      const p = flushPlan(idleTree(leaves), queued);
      expect(p.perms.every((x) => x <= FLUSH_PERMS && x >= 0)).toBe(true);
      expect(p.batches.reduce((a, b) => a + b, 0n)).toBe(queued);
      const want = p.batches.reduce((a, b) => a + batchPerms(Math.log2(Number(b))), 0);
      expect(p.perms.reduce((a, b) => a + b, 0)).toBe(want);
      // a transaction completes at most one batch
      expect(p.txs).toBeGreaterThanOrEqual(p.batches.length);
    }
  });

  it('resumes a batch in progress from the tree account bytes (phase, start, k, folded, climb)', () => {
    const t0 = idleTree(64n);
    const r = flushOnce(t0, 32n);
    expect(r.completed).toBe(0n);
    const bytes = new Uint8Array(1_168);
    const put = (o: number, v: bigint) => bytes.set(u64le(v), o);
    put(64, r.next.leaves); put(816, BigInt(r.next.phase)); put(824, r.next.bstart); put(832, BigInt(r.next.bk)); put(840, r.next.folded); put(848, BigInt(r.next.climb));
    expect(treeStepOf(bytes)).toEqual(r.next);
    const rest = flushPlan(treeStepOf(bytes), 32n);
    expect(rest.batches).toEqual([32n]);
    expect(rest.txs).toBe(3);
  });

  it('refuses where the program refuses: nothing queued', () => {
    expect(() => flushOnce(idleTree(0n), 0n)).toThrow('NothingToFlush');
  });
});
