/**
 * fix/maturity-display 2026-10-15 (speedstudy-after section 7): after the 2026-10-15 release the wallet showed "about 1
 * min" for a deposit that took about 3 minutes on devnet: it counted to the next checkpoint row only, not to the end of
 * the mirror window that holds the row, which the wallet must wait for. The wait shown now follows the measured model
 * (wallet/maturity.ts), never below its latest case, and is a range when the mirror's grid is not known. Display only:
 * the rule (maturitySeconds) is unchanged.
 *
 * The devnet of 2026-10-15: E = 750 slots, 238.6 ms a slot (179 s an epoch), P(8) = 0, the mirror's grid from slot
 * 507,493,399, a checkpoint row 600 slots into each window (the BEFORE run saw rows at slots 567 to 637 of their window).
 */
import { describe, expect, it } from 'vitest';
import { concat, toHex, u32le, u64le } from '../src/felt.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { gridFirstSlot, maturityShown } from '../src/wallet/maturity.js';
import { paramsFromConfig } from '../src/chain/poolChain.js';
import { fresh, world } from './world.js';
import type { SimPool } from './simpool.js';

const E = 750n;
const FIRST = 507_493_399n;
const SLOT_MS = 238.6;
const T0 = 1_792_000_000;
const ROW_OFFSET = 600n;
const timeOf = (slot: bigint) => T0 + Math.round((Number(slot - FIRST) * SLOT_MS) / 1000);
const at = (sim: SimPool, slot: bigint) => { sim.slot = slot; sim.unixTs = timeOf(slot); };
const felt = () => randomBytes(platformCsprng, 32).map((b, k) => (k % 8 === 7 ? b & 0x3f : b));

/** a checkpoint row at the current slot, its window left open (SimPool.endEpoch also closes it) */
function row(sim: SimPool) {
  sim.cpNumber += 1n;
  const ts = new Uint8Array(8);
  new DataView(ts.buffer).setBigInt64(0, BigInt(sim.unixTs), true);
  const root = sim.tree.root();
  sim.roots.add(toHex(root));
  sim.cpRows.set(sim.cpNumber, { tree: 0, count: sim.tree.size, root, slot: sim.slot });
  sim.epochs.get(sim.epoch)!.push(concat(new TextEncoder().encode('P1V2CKP'), u64le(sim.cpNumber), u32le(0), u32le(sim.tree.size), u64le(sim.slot), ts, root));
}
const close = (sim: SimPool) => { sim.epoch += 1n; sim.epochs.set(sim.epoch, []); };

/**
 * 12 windows with a foreign deposit at their first slot (unless `rowsOnly`) and a row 600 slots in, then window 12:
 * the same, and this wallet's deposit 700 slots in, after the row. Window 12 completes: the deposit is synced, maturing.
 */
async function devnetDeposit(o: { rowsOnly?: boolean } = {}) {
  const W = world({ params: { chainMaturitySeconds: 0 } });
  const A = W.mk();
  await A.wal.create();
  for (let e = 0n; e <= 12n; e++) {
    at(W.sim, FIRST + e * E);
    if (!o.rowsOnly) W.sim.deposit(randomBytes(platformCsprng, 32), 500_000_000n, felt());
    at(W.sim, FIRST + e * E + ROW_OFFSET);
    row(W.sim);
    if (e < 12n) close(W.sim);
  }
  at(W.sim, FIRST + 12n * E + 700n);
  const oneTime = fresh();
  await A.wal.deposit(5_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
  close(W.sim);
  W.setClock(timeOf(FIRST + 12n * E + 700n) + 40);
  await A.wal.sync();
  // what the measured process gives: the next row (600 slots into window 13) is served once window 13 ends, then the
  // page's GET 5.8 s median (p90 8.8 s) and 1.7 s (p90 2.0 s) to "Leaving now" (speedstudy-after 2026-10-15)
  const end13 = timeOf(FIRST + 14n * E - 1n);
  return { A, now: W.clock(), real: { fastest: end13 + 5.8, slowest: end13 + 8.8 + 2.0 } };
}

describe('the maturity the wallet shows, on the measured model (fix/maturity-display)', () => {
  it('devnet parameters: about 2.6 min for a deposit that becomes spendable in about 2.6 min, not 1.9 (the release\'s next row only)', async () => {
    const { A, now, real } = await devnetDeposit();
    const m = A.wal.balance().v2.maturing;
    expect(m.length).toBe(1);
    expect(m[0].secondsLeft).toBeGreaterThanOrEqual(Math.floor(real.fastest - now));
    expect(m[0].secondsLeft).toBeLessThanOrEqual(Math.ceil(real.slowest - now));
    expect(m[0].secondsLeftMin).toBeUndefined();
  });

  it('when the synced windows do not tell where the grid lies: a range that holds the real wait, its top never below it', async () => {
    const { A, now, real } = await devnetDeposit({ rowsOnly: true });
    const [m] = A.wal.balance().v2.maturing;
    expect(m.secondsLeftMin).toBeDefined();
    expect(m.secondsLeftMin!).toBeLessThanOrEqual(Math.floor(real.fastest - now));
    expect(m.secondsLeft).toBeGreaterThanOrEqual(Math.ceil(real.slowest - now));
  });

  it('a late crank: the row is never placed in a window already synced, so the wait moves on instead of showing 0', () => {
    const base = { now: 0, landedAt: 0, checkpoint: { slot: FIRST + 600n, unixTs: 0 }, epochSlots: 750, slotMs: SLOT_MS, grid: { lo: FIRST, hi: FIRST }, chainMaturitySeconds: 0 };
    const onTime = maturityShown({ ...base, syncedEpochs: 1n });
    // three windows later and still no row: the next possible row is in window 3, served at its end
    const late = maturityShown({ ...base, now: 300, syncedEpochs: 3n });
    expect(onTime.seconds).toBe(Math.ceil((Number(2n * E - 1n - 600n) * SLOT_MS) / 1000 + 8));
    expect(late.seconds).toBe(Math.ceil((Number(4n * E - 1n - 600n) * SLOT_MS) / 1000 + 8 - 300));
  });

  it('gridFirstSlot: each window bounds the grid\'s first slot; the bounds tighten to the true one', () => {
    const ws = [{ epoch: 0n, lo: FIRST, hi: FIRST + 600n }, { epoch: 5n, lo: FIRST + 5n * E + 3n, hi: FIRST + 6n * E - 1n }];
    expect(gridFirstSlot(ws, 750)).toEqual({ lo: FIRST, hi: FIRST });
    expect(gridFirstSlot([{ epoch: 0n, lo: FIRST + 600n, hi: FIRST + 600n }], 750)).toEqual({ lo: FIRST - 149n, hi: FIRST + 600n });
    expect(gridFirstSlot([], 750)).toBeNull();
  });

  it('the rule is unchanged: maturitySeconds stays 300 s at E = 750 with P(8) = 0', () => {
    const b = new Uint8Array(912);
    b.set(new TextEncoder().encode('P1V2CFG'), 0);
    new DataView(b.buffer).setBigUint64(48 + 8 * 11, 750n, true);
    expect(paramsFromConfig(b).maturitySeconds).toBe(300);
  });
});
