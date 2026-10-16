/**
 * WP10c item 5: the worker's crank is lazy (a checkpoint only when new leaves wait or the newest row is about to stop
 * serving a new proof) and refilled from the relayer's margin within a daily cap. The lazy rule keeps the founder's
 * 5-minute rule (a fresh leaf gets its row at the first slot the program allows) and never leaves a new payment
 * without a usable row.
 */
import { describe, expect, it } from 'vitest';
import { crankGridFromEnv, gridSlot, planCheckpoint, refillAmount, shouldCheckpoint, type CrankGrid } from '../src/server/crank.js';
import { mulberry32, simulateCrank } from './crankSim.js';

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

/**
 * crank-2026-10-15 (lever 10 of the speed study): rows aimed at the end of the mirror's windows. The defaults of the
 * worker (aim 60, late 20, snap 375) on the devnet grid shape (E = 750, W = 3E, keep-alive 1,050).
 */
describe('the grid-aligned crank', () => {
  const grid: CrankGrid = { firstSlot: 0n, slots: 750n, aimSlots: 60n, lateSlots: 20n, snapSlots: 375n };
  const g = { ...base, keepAliveSlots: 1_050n, grid };
  const leaves = { curLeaves: 11n };

  it('a leaf waits for the aim slot of its window (end less 60), not for last + E early in the window', () => {
    // last row at slot 400 (window 0); a leaf waits at slot 1,200 (window 1): the rule before wrote at once, at phase 450
    expect(shouldCheckpoint({ ...g, ...leaves, slot: 1_200n, lastCheckpointSlot: 400n })).toBeNull();
    expect(planCheckpoint({ ...g, ...leaves, slot: 1_200n, lastCheckpointSlot: 400n })).toEqual({ why: 'leaves', at: 1_440n });
    expect(shouldCheckpoint({ ...g, ...leaves, slot: 1_439n, lastCheckpointSlot: 400n })).toBeNull();
    expect(shouldCheckpoint({ ...g, ...leaves, slot: 1_440n, lastCheckpointSlot: 400n })).toBe('leaves');
    // a tick that comes after the aim but before end - 20 still writes in this window
    expect(shouldCheckpoint({ ...g, ...leaves, slot: 1_480n, lastCheckpointSlot: 400n })).toBe('leaves');
    // later, the row would risk the next window: it waits, here for the keep-alive slot (last + W - 1,050), which
    // bounds every row as before
    expect(planCheckpoint({ ...g, ...leaves, slot: 1_481n, lastCheckpointSlot: 400n }).at).toBe(1_600n);
  });

  it('allowed past the aim: written at the allowed slot while it is before end - 20, else at the next aim (realign)', () => {
    const k = { ...g, keepAliveSlots: K };
    expect(planCheckpoint({ ...k, ...leaves, slot: 1_000n, lastCheckpointSlot: 700n }).at).toBe(1_450n);
    expect(planCheckpoint({ ...k, ...leaves, slot: 1_000n, lastCheckpointSlot: 730n }).at).toBe(1_480n);
    expect(planCheckpoint({ ...k, ...leaves, slot: 1_000n, lastCheckpointSlot: 731n }).at).toBe(2_190n);
    // a row that landed past its window's end (slot 1,510, window 2): the next one aims at window 3; with the
    // worker's keep-alive of 1,050 slots, the keep-alive slot (2,710) comes first
    expect(planCheckpoint({ ...k, ...leaves, slot: 2_000n, lastCheckpointSlot: 1_510n }).at).toBe(2_940n);
    expect(planCheckpoint({ ...g, ...leaves, slot: 2_000n, lastCheckpointSlot: 1_510n }).at).toBe(2_710n);
    expect(gridSlot(grid, -100n)).toBe(-60n);
  });

  it('idle: the keep-alive moves to an aim slot when that costs at most half a window, else it lands as before', () => {
    // after an aimed row (1,440) the aim of the next window (2,190) is 450 slots before the keep-alive slot: no move
    expect(planCheckpoint({ ...g, slot: 2_000n, lastCheckpointSlot: 1_440n })).toEqual({ why: 'keep-alive', at: 2_640n });
    // after that row (2,645), the aim of window 4 (3,690) is 155 slots before the keep-alive slot (3,845): moved
    expect(planCheckpoint({ ...g, slot: 3_000n, lastCheckpointSlot: 2_645n })).toEqual({ why: 'keep-alive', at: 3_690n });
    // snap 0 keeps the cadence before
    expect(planCheckpoint({ ...g, grid: { ...grid, snapSlots: 0n }, slot: 3_000n, lastCheckpointSlot: 2_645n }).at).toBe(3_845n);
    // a leaf never waits past the keep-alive slot: last 2,645, keep-alive moved to 3,690, the leaf's aim is 3,690 too
    expect(planCheckpoint({ ...g, ...leaves, slot: 3_400n, lastCheckpointSlot: 2_645n }).at).toBe(3_690n);
  });

  it('never before last + E, never after the keep-alive slot, for 20,000 random inputs and grids', () => {
    const rng = mulberry32(7);
    const r = (n: number) => BigInt(Math.floor(rng() * n));
    for (let n = 0; n < 20_000; n++) {
      const P = 300n + r(1_200); const aim = r(Number(P) - 1) + 1n; const late = r(Number(aim) + 1);
      const gr: CrankGrid = { firstSlot: r(2_000_000) - 1_000_000n, slots: P, aimSlots: aim, lateSlots: late, snapSlots: r(Number(P)) };
      const Ei = 100n + r(1_500); const Wi = Ei * (2n + r(2)); const Ki = r(Number(Wi));
      const last = 1_000_000n + r(1_000_000); const slot = last + r(4_000);
      const p = planCheckpoint({ slot, lastCheckpointSlot: last, E: Ei, W: Wi, keepAliveSlots: Ki, rowTree: 0n, rowCount: 5n, curTree: 0n, curLeaves: 5n + r(2), grid: gr });
      expect(p.at).toBeGreaterThanOrEqual(last + Ei);
      expect(p.at).toBeLessThanOrEqual(last + Ei > last + Wi - Ki ? last + Ei : last + Wi - Ki);
    }
  });

  it('modelled over 1,000,000 slots (tick 17 slots, 2 to 4 slots to land): the window wait drops, the row count stays about the same, every new payment finds a row', () => {
    const loads: [string, [number, number]][] = [['busy', [30, 300]], ['idle', [2_000, 12_000]]];
    for (const [name, gap] of loads) {
      const before = simulateCrank({ slots: 1_000_000, gap, seed: 3 });
      const after = simulateCrank({ slots: 1_000_000, gap, grid, nearSlots: 30, seed: 3 });
      console.log(`[crank grid] ${name}: mean window wait ${before.mean.toFixed(0)} -> ${after.mean.toFixed(0)} slots, max ${before.max} -> ${after.max}, rows ${before.rows} -> ${after.rows}, worst serve ${after.worstServe}`);
      expect(after.refused).toBe(0);
      expect(after.worstServe).toBeGreaterThanOrEqual(1_050);
      expect(after.mean).toBeLessThan((name === 'busy' ? 0.8 : 0.9) * before.mean);
      expect(after.rows).toBeLessThanOrEqual(Math.ceil(1.1 * before.rows));
    }
  });
});

/**
 * verify5-2026-10-17: the worker read these variables with BigInt(), so a typo such as P01_V2_CRANK_AIM_SLOTS=off threw
 * at start and stopped the whole worker (its rows, its relaying). Now every value is read without throwing.
 */
describe('the crank grid from the worker variables', () => {
  const AIM = 'P01_V2_CRANK_AIM_SLOTS'; const LATE = 'P01_V2_CRANK_LATE_SLOTS'; const SNAP = 'P01_V2_CRANK_SNAP_SLOTS';
  const NEAR = 'P01_V2_CRANK_NEAR_SLOTS'; const FIRST = 'P01_V2_FIRST_SLOT'; const SLOTS = 'P01_V2_EPOCH_SLOTS';

  it('unset gives the defaults (60, 20, 375, wait 30); 0 is the off switch; set values are read like the others', () => {
    expect(crankGridFromEnv({})).toEqual({ grid: { firstSlot: 0n, slots: 750n, aimSlots: 60n, lateSlots: 20n, snapSlots: 375n }, nearSlots: 30n, bad: [] });
    expect(crankGridFromEnv({ [AIM]: '', [LATE]: '  ' }).grid?.aimSlots).toBe(60n);
    expect(crankGridFromEnv({ [AIM]: '0' })).toEqual({ grid: undefined, nearSlots: 30n, bad: [] });
    expect(crankGridFromEnv({ [FIRST]: ' 412345678 ', [SLOTS]: '750', [AIM]: '40', [LATE]: '10', [SNAP]: '0', [NEAR]: '12' }))
      .toEqual({ grid: { firstSlot: 412_345_678n, slots: 750n, aimSlots: 40n, lateSlots: 10n, snapSlots: 0n }, nearSlots: 12n, bad: [] });
    // a grid the rule cannot use is off, as before
    for (const env of [{ [AIM]: '750' }, { [AIM]: '-1' }, { [LATE]: '61' }, { [SNAP]: '750' }, { [SLOTS]: '0' }]) expect(crankGridFromEnv(env).grid).toBeUndefined();
  });

  it('a value that is not a whole number turns the aim off (or keeps the default wait) and is named, never thrown', () => {
    for (const k of [AIM, LATE, SNAP, FIRST, SLOTS]) {
      for (const v of ['off', '60s', '6O', '60.5', 'NaN', 'Infinity', '9007199254740993']) {
        expect(crankGridFromEnv({ [k]: v })).toEqual({ grid: undefined, nearSlots: 30n, bad: [k] });
      }
    }
    expect(crankGridFromEnv({ [NEAR]: 'thirty' })).toEqual({ grid: crankGridFromEnv({}).grid, nearSlots: 30n, bad: [NEAR] });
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
