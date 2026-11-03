/**
 * ops-2026-11-03: how many vp_flush transactions the crank needs, computed from the tree state and the queue, pure.
 *
 * A port of the budget accounting of programs/zk_shielded/src/value_pool/ctree.rs `step` and ix.rs `flush`:
 * - a batch is the largest 2^k with 2^k <= min(32, queued) and the tree's leaf count a multiple of 2^k (batch_k);
 * - phase 1 folds the batch into its subtree root: leaf j costs min(trailing_ones(j), k) Poseidon2 permutations,
 *   2^k - 1 in all; phase 2 climbs from level k to the depth-22 root, one permutation per level, 22 - k in all;
 * - one transaction runs at most FLUSH_PERMS = 13 permutations (ix.rs FLUSH_PERMS, 13 x 95,462 CU), stops before a
 *   leaf whose permutations do not fit, and completes at most ONE batch (ix.rs flush calls step once).
 * So a lone leaf costs 22 permutations, 2 transactions; a batch of 32 costs 31 + 17 = 48, 4 transactions.
 * Nothing here is measured: the measured CU per transaction are in the ops report (c01-crank.jsonl, 2026-10-04).
 */
import { readU64le } from '../felt';

export const FLUSH_PERMS = 13;
export const TREE_DEPTH = 22;
export const MAX_BATCH_K = 5;

/** The tree's crank state (value_pool/mod.rs T_* offsets). */
export interface TreeStep {
  /** leaves already in the tree (T_LEAVES) */
  leaves: bigint;
  /** 0 idle, 1 folding, 2 climbing (T_PHASE) */
  phase: number;
  /** first leaf index of the batch in progress (T_BSTART) */
  bstart: bigint;
  /** log2 of the batch in progress (T_BK) */
  bk: number;
  /** leaves of the batch folded so far (T_FOLDED) */
  folded: bigint;
  /** the level phase 2 resumes at (T_CLIMB) */
  climb: number;
}

export function treeStepOf(tree: Uint8Array): TreeStep {
  return {
    leaves: readU64le(tree, 64), phase: Number(readU64le(tree, 816)), bstart: readU64le(tree, 824), bk: Number(readU64le(tree, 832)),
    folded: readU64le(tree, 840), climb: Number(readU64le(tree, 848)),
  };
}

/** ctree.rs batch_k */
export function batchK(leafCount: bigint, avail: bigint): number {
  const m = avail < 32n ? avail : 32n;
  let k = 0;
  while (k < MAX_BATCH_K && 1n << BigInt(k + 1) <= m && leafCount % (1n << BigInt(k + 1)) === 0n) k++;
  return k;
}

const trailingOnes = (j: bigint): number => { let n = 0; while ((j >> BigInt(n)) & 1n) n++; return n; };

/**
 * One vp_flush transaction on state `t` with `avail` leaves queued for this tree: the permutations it runs and the
 * batch it completes (0n when it completes none). Returns the next state. Throws where the program refuses
 * (NothingToFlush).
 */
export function flushOnce(t: TreeStep, avail: bigint, perms = FLUSH_PERMS): { next: TreeStep; used: number; completed: bigint } {
  let s = { ...t };
  let used = 0;
  const budget = (n: number): boolean => { if (used + n <= perms) { used += n; return true; } return false; };
  if (s.phase === 0) {
    if (avail <= 0n) throw new Error('NothingToFlush');
    const k = batchK(s.leaves, avail);
    s = { ...s, bstart: s.leaves, bk: k, folded: 0n, climb: k, phase: 1 };
  }
  const k = s.bk;
  const size = 1n << BigInt(k);
  if (avail < size) throw new Error('NothingToFlush');
  if (s.phase === 1) {
    let j = s.folded;
    while (j < size) {
      const need = Math.min(trailingOnes(j), k);
      if (!budget(need)) return { next: { ...s, folded: j }, used, completed: 0n };
      j++;
    }
    s = { ...s, folded: j, phase: 2 };
  }
  let level = s.climb;
  while (level < TREE_DEPTH) {
    if (!budget(1)) return { next: { ...s, climb: level }, used, completed: 0n };
    level++;
  }
  return { next: { ...s, leaves: s.bstart + size, phase: 0, climb: 0, folded: 0n }, used, completed: size };
}

export interface FlushPlan {
  /** flush transactions until the queue is empty */
  txs: number;
  /** the batch sizes completed, in order */
  batches: bigint[];
  /** permutations per transaction */
  perms: number[];
}

/** Every flush transaction the crank sends to drain `queued` leaves from state `t` (the crank's flushAll). */
export function flushPlan(t: TreeStep, queued: bigint, perms = FLUSH_PERMS): FlushPlan {
  const out: FlushPlan = { txs: 0, batches: [], perms: [] };
  let s = t; let left = queued;
  // a batch already in progress counts its leaves as queued (they are still between head and tail)
  while (left > 0n) {
    const r = flushOnce(s, left, perms);
    out.txs++; out.perms.push(r.used);
    if (r.completed > 0n) { out.batches.push(r.completed); left -= r.completed; }
    s = r.next;
    if (out.txs > 1_000_000) throw new Error('flushPlan: no progress');
  }
  return out;
}

/** An idle tree holding `leaves` leaves. */
export const idleTree = (leaves: bigint): TreeStep => ({ leaves, phase: 0, bstart: 0n, bk: 0, folded: 0n, climb: 0 });
