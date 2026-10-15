/**
 * crank-2026-10-15: the crank against a slot-level model of the program and the mirror grid. A deposit enters the queue;
 * a tick (every `tick` slots, skipped while the previous one runs) flushes it (each transaction lands 2 to 4 slots after
 * it is sent, the confirmed slot trails by 1), then writes a row when planCheckpoint says so; the program refuses a row
 * before last + E. A wallet sees a deposit when the window holding the first row that names it is complete: the wait is
 * that window's end less the deposit slot (the finality and sync lag after the window end is the same for every rule and
 * is left out).
 */
import { planCheckpoint, type CrankGrid } from '../src/server/crank.js';

export interface SimOptions {
  slots: number;
  /** slots between two deposits, drawn uniformly in [lo, hi] */
  gap: [number, number];
  grid?: CrankGrid;
  /** with a grid: wait inside the tick for a row due within these slots (0: never) */
  nearSlots?: number;
  tick?: number;
  E?: number; W?: number; keepAlive?: number;
  seed?: number;
}

export interface SimResult {
  waits: number[]; mean: number; p90: number; max: number;
  rows: number; refused: number; worstServe: number;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function simulateCrank(o: SimOptions): SimResult {
  const rng = mulberry32(o.seed ?? 1);
  const E = o.E ?? 750; const W = o.W ?? 3 * E; const K = o.keepAlive ?? 1_050; const tick = o.tick ?? 17;
  const P = o.grid ? Number(o.grid.slots) : E; const G0 = o.grid ? Number(o.grid.firstSlot) : 0;
  const land = () => 2 + Math.floor(rng() * 3);
  const deposits: number[] = [];
  for (let s = 1_000 + Math.floor(rng() * o.gap[1]); s < o.slots - 3 * P; s += o.gap[0] + Math.floor(rng() * (o.gap[1] - o.gap[0] + 1))) deposits.push(s);
  let last = 0; let rowCount = 0; let inTree = 0; let queued = 0; let rows = 0; let refused = 0; let worstServe = Number.POSITIVE_INFINITY;
  const seenAt: number[] = new Array(deposits.length).fill(-1);
  let flushedTo = 0; // deposits[0 .. flushedTo) are in the tree
  let arrived = 0;
  const arrive = (t: number) => { while (arrived < deposits.length && deposits[arrived] <= t) { arrived++; queued++; } };
  const flush = (t: number): number => { arrive(t); if (queued === 0) return t; const at = t + land(); inTree += queued; flushedTo += queued; queued = 0; return at; };
  const plan = (t: number) => planCheckpoint({
    slot: BigInt(t - 1), lastCheckpointSlot: BigInt(last), E: BigInt(E), W: BigInt(W), keepAliveSlots: BigInt(K),
    rowTree: 0n, rowCount: BigInt(rowCount), curTree: 0n, curLeaves: BigInt(inTree), grid: o.grid,
  });
  let t = Math.floor(rng() * tick);
  while (t < o.slots) {
    const start = t;
    t = flush(t);
    let p = plan(t);
    if (o.grid && (o.nearSlots ?? 0) > 0 && BigInt(t - 1) < p.at && p.at - BigInt(t - 1) <= BigInt(o.nearSlots!)) {
      t = Number(p.at) + 2; // the confirmed slot reaches the aim one slot after the tip, and a 250 ms poll adds about one
      t = flush(t);
      p = plan(t);
    }
    if (BigInt(t - 1) >= p.at) {
      const r = t + land();
      if (rows > 0 && r < last + E) refused++;
      else {
        for (let i = 0; i < flushedTo; i++) if (seenAt[i] < 0) seenAt[i] = r;
        last = r; rowCount = inTree; rows++;
      }
      t = r;
    }
    if (rows > 0) worstServe = Math.min(worstServe, last + W - t);
    t = start + tick * Math.max(1, Math.ceil((t - start + 1) / tick));
  }
  const waits: number[] = [];
  deposits.forEach((d, i) => { if (seenAt[i] >= 0) waits.push(G0 + (Math.floor((seenAt[i] - G0) / P) + 1) * P - d); });
  const sorted = [...waits].sort((a, b) => a - b);
  return {
    waits, mean: waits.reduce((s, x) => s + x, 0) / Math.max(1, waits.length), p90: sorted[Math.floor(0.9 * (sorted.length - 1))] ?? 0, max: sorted.at(-1) ?? 0,
    rows, refused, worstServe,
  };
}
