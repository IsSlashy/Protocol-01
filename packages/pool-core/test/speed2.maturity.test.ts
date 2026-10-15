/**
 * speed2-2026-10-15 item 6 (founder pick): the maturity RULE stays (maturitySeconds, 300 s at E = 750 and 400 ms); only
 * the wait the wallet SHOWS uses the chain's real values: E slots at the slot time the synced checkpoints show, and P(8).
 */
import { describe, expect, it } from 'vitest';
import { observedSlotMs, paramsFromConfig } from '../src/chain/poolChain.js';
import { fresh, world } from './world.js';

/** config bytes: E, W and P(8) as given, no doors */
function config(o: { E: bigint; W: bigint; p8: bigint }): Uint8Array {
  const b = new Uint8Array(912);
  b.set(new TextEncoder().encode('P1V2CFG'), 0);
  const dv = new DataView(b.buffer);
  dv.setBigUint64(48 + 8 * 8, o.p8, true);
  dv.setBigUint64(48 + 8 * 11, o.E, true);
  dv.setBigUint64(48 + 8 * 12, o.W, true);
  return b;
}

describe('the maturity the wallet shows (item 6)', () => {
  it('the rule is unchanged (300 s at E = 750); P(8) is kept apart for the screens', () => {
    const p = paramsFromConfig(config({ E: 750n, W: 2_250n, p8: 0n }));
    expect(p.maturitySeconds).toBe(300);
    expect(p.slotMs).toBe(400);
    expect(p.chainMaturitySeconds).toBe(0);
    const slow = paramsFromConfig(config({ E: 750n, W: 2_250n, p8: 600n }));
    expect(slow.maturitySeconds).toBe(600);
    expect(slow.chainMaturitySeconds).toBe(600);
  });

  it('observedSlotMs: the newest checkpoint against the newest one at least 10 epochs older; null without one, or when implausible', () => {
    const cps = Array.from({ length: 20 }, (_, i) => ({ slot: 1_000n + 750n * BigInt(i), unixTs: 1_800_000_000n + 179n * BigInt(i) }));
    expect(observedSlotMs(cps)).toBeCloseTo(238.67, 1);
    expect(observedSlotMs(cps.slice(0, 10))).toBeNull();
    expect(observedSlotMs([])).toBeNull();
    expect(observedSlotMs(cps.map((c, i) => ({ ...c, unixTs: 1_800_000_000n + 2_000n * BigInt(i) })))).toBeNull();
  });

  it('a maturing deposit shows the next checkpoint at the chain\'s slot time and P(8) (devnet: 179 s), not 300 s', async () => {
    const W = world({ params: { chainMaturitySeconds: 0 } });
    const A = W.mk();
    await A.wal.create();
    // 12 epochs of 750 slots at 179 s each (238.7 ms a slot, the devnet of 2026-10-15)
    for (let i = 0; i < 12; i++) { W.sim.endEpoch(); W.sim.unixTs += 179 - 300; }
    const oneTime = fresh();
    await A.wal.deposit(5_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    // the deposit's window completes with no checkpoint after it: the note is synced and maturing
    W.sim.epoch += 1n; W.sim.epochs.set(W.sim.epoch, []); W.sim.slot += 750n;
    await A.wal.sync();
    const cp = A.wal.replica.latestCheckpoint()!;
    W.setClock(Number(cp.unixTs) + 10);
    const m = A.wal.balance().v2.maturing;
    expect(m.length).toBe(1);
    expect(m[0].secondsLeft).toBe(169);
    // a device clock behind the checkpoint still shows at most one real epoch
    W.setClock(Number(cp.unixTs) - 100);
    expect(A.wal.balance().v2.maturing[0].secondsLeft).toBe(179);
  });

  it('without a slot time from the chain (too few checkpoints), the wait shown is as before', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    W.sim.endEpoch();
    const oneTime = fresh();
    await A.wal.deposit(5_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.epoch += 1n; W.sim.epochs.set(W.sim.epoch, []); W.sim.slot += 750n;
    await A.wal.sync();
    const cp = A.wal.replica.latestCheckpoint()!;
    W.setClock(Number(cp.unixTs) + 10);
    expect(A.wal.balance().v2.maturing[0].secondsLeft).toBe(290);
  });
});
