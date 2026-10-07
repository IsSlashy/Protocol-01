/**
 * WP10f in the wallet core (real proofs, simulated pool). Item 2 (forensics pass 2: a 10M + 50M split from one wallet
 * in the same second published the amount): one door per deposit action. Item 3 (exits): see the exit-crowd tests below.
 */
import { describe, expect, it } from 'vitest';
import { fresh, world } from './world.js';

describe('WP10f item 2: one amount is never published as several doors from one wallet at once', () => {
  it('depositMany refuses more than one door; a second door from the same wallet within an hour is refused; after it, accepted', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const dep = fresh();
    const signer = { address: dep.toBase58(), sendDeposit: async (d: bigint, x: Uint8Array) => W.sim.deposit(dep.toBytes(), d, x), sendDeposits: async (items: { door: bigint; x: Uint8Array }[]) => items.map((it) => W.sim.deposit(dep.toBytes(), it.door, it.x)) };
    const n0 = W.sim.seq;
    const before = A.wal.vault().all().length;
    await expect(A.wal.depositMany([50_000_000n, 10_000_000n], signer)).rejects.toMatchObject({ code: 'deposit-split' });
    expect(W.sim.seq).toBe(n0);
    expect(A.wal.vault().all().length).toBe(before);
    await A.wal.deposit(50_000_000n, signer);
    W.setClock(W.clock() + 1);
    await expect(A.wal.deposit(10_000_000n, signer)).rejects.toMatchObject({ code: 'deposit-spacing' });
    W.setClock(W.clock() + 3_598); // 3,599 s after the first door: still inside the hour
    await expect(A.wal.deposit(10_000_000n, signer)).rejects.toMatchObject({ code: 'deposit-spacing' });
    // another wallet of the same user is not refused (no chain link between the two addresses)
    const dep2 = fresh();
    await A.wal.deposit(10_000_000n, { address: dep2.toBase58(), sendDeposit: async (d, x) => W.sim.deposit(dep2.toBytes(), d, x) });
    W.setClock(W.clock() + 2);
    await A.wal.deposit(10_000_000n, signer);
    // one door through depositMany is a deposit like any other
    const dep3 = fresh();
    await A.wal.depositMany([5_000_000n], { address: dep3.toBase58(), sendDeposit: async (d, x) => W.sim.deposit(dep3.toBytes(), d, x) });
    expect(W.sim.seq - n0).toBe(4n);
  }, 120_000);

  it('planDeposit spreads a multi-door top-up: 0.06 SOL is 0.05 then 0.01 SOL 1 to 6 hours later, never at once', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    for (let i = 0; i < 20; i++) {
      const plan = A.wal.planDeposit({ targetLamports: 60_000_000n });
      expect(plan.pieces).toEqual([50_000_000n, 10_000_000n]);
      expect(plan.spreadSeconds[0]).toBe(0);
      expect(plan.spreadSeconds[1]).toBeGreaterThanOrEqual(3_600);
      expect(plan.spreadSeconds[1]).toBeLessThanOrEqual(6 * 3_600);
    }
    const ds = Array.from({ length: 20 }, () => A.wal.depositSpreadSeconds());
    for (const d of ds) { expect(d).toBeGreaterThanOrEqual(3_600); expect(d).toBeLessThanOrEqual(6 * 3_600); }
    // drawn, not a fixed hour (a fixed spacing is a fingerprint of the client)
    expect(new Set(ds).size).toBeGreaterThan(10);
    expect(new Set(Array.from({ length: 20 }, () => A.wal.planDeposit({ targetLamports: 60_000_000n }).spreadSeconds[1])).size).toBeGreaterThan(10);
  }, 60_000);
});
