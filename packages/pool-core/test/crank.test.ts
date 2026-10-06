/**
 * WP10c item 5: the worker's crank is lazy (a checkpoint only when new leaves wait or the newest row is about to stop
 * serving a new proof) and refilled from the relayer's margin within a daily cap. The lazy rule keeps the founder's
 * 5-minute rule (a fresh leaf gets its row at the first slot the program allows) and never leaves a new payment
 * without a usable row.
 */
import { describe, expect, it } from 'vitest';
import { refillAmount, shouldCheckpoint } from '../src/server/crank.js';

const E = 750n; const W = 2_250n; const K = 450n;
const base = { E, W, keepAliveSlots: K, rowTree: 0n, rowCount: 10n, curTree: 0n, curLeaves: 10n };

describe('the lazy checkpoint rule', () => {
  it('never before last + E; at last + E when leaves wait; idle, only when the newest row would serve less than the headroom', () => {
    expect(shouldCheckpoint({ ...base, slot: 1_000n + E - 1n, lastCheckpointSlot: 1_000n, curLeaves: 11n })).toBeNull();
    expect(shouldCheckpoint({ ...base, slot: 1_000n + E, lastCheckpointSlot: 1_000n, curLeaves: 11n })).toBe('leaves');
    expect(shouldCheckpoint({ ...base, slot: 1_000n + E, lastCheckpointSlot: 1_000n, curTree: 1n, curLeaves: 0n })).toBe('leaves');
    expect(shouldCheckpoint({ ...base, slot: 1_000n + W - K - 1n, lastCheckpointSlot: 1_000n })).toBeNull();
    expect(shouldCheckpoint({ ...base, slot: 1_000n + W - K, lastCheckpointSlot: 1_000n })).toBe('keep-alive');
  });

  it('simulated over 100,000 slots with a tick every 20 slots: a new leaf is in a row within E + 20 slots, and a payment started at any slot finds a row valid for at least the headroom', () => {
    let last = 0n; let rowCount = 0n; let leaves = 0n; let worstMaturity = 0n; let worstServe = W; let rows = 0;
    const deposits = new Set<bigint>([5_000n, 5_010n, 40_000n, 77_777n]);
    let pendingSince: bigint | null = null;
    for (let s = 1n; s <= 100_000n; s++) {
      if (deposits.has(s)) { leaves++; pendingSince ??= s; }
      if (s % 20n === 0n) {
        const why = shouldCheckpoint({ ...base, slot: s, lastCheckpointSlot: last, rowCount, curLeaves: leaves });
        if (why) {
          last = s; rowCount = leaves; rows++;
          if (pendingSince !== null) { if (s - pendingSince > worstMaturity) worstMaturity = s - pendingSince; pendingSince = null; }
        }
      }
      const serve = last + W - s;
      if (serve < worstServe) worstServe = serve;
    }
    expect(worstMaturity).toBeLessThanOrEqual(E + 20n);
    expect(worstServe).toBeGreaterThanOrEqual(K - 20n);
    // idle most of the time: about one row per W - K slots instead of one per E
    expect(rows).toBeLessThan(Number(100_000n / (W - K - 20n)) + 10);
    console.log(`[crank] rows ${rows} over 100,000 slots (eager: ${100_000 / 750}), worst maturity ${worstMaturity} slots, worst serve ${worstServe} slots`);
  });
});

describe('the crank refill', () => {
  const r = { minLamports: 50_000_000n, targetLamports: 100_000_000n, maxPerDayLamports: 60_000_000n };
  it('nothing above the threshold; up to the target below it; never past the daily cap', () => {
    expect(refillAmount({ ...r, balance: 50_000_000n, today: 0n })).toBe(0n);
    expect(refillAmount({ ...r, balance: 49_000_000n, today: 0n })).toBe(51_000_000n);
    expect(refillAmount({ ...r, balance: 10_000_000n, today: 0n })).toBe(60_000_000n);
    expect(refillAmount({ ...r, balance: 10_000_000n, today: 55_000_000n })).toBe(5_000_000n);
    expect(refillAmount({ ...r, balance: 10_000_000n, today: 60_000_000n })).toBe(0n);
  });
});
