/**
 * Founder decision 82 (2026-10-07): the SENDER never waits. A payment of any kind (a request, a Styx address, a link,
 * someone else's Solana address) leaves at once, like v1; when the crowd is small the guard's verdict is information,
 * the short notice that the receiver could match the payment by time, never a hold. The user's OWN withdrawal (to the
 * connected wallet, an earlier exit wallet, or one of its deposit wallets or their funders) keeps the exit guard and
 * the dilution exactly as before. What is still waited for is a protocol rule: a deposit is spendable once a checkpoint
 * holds it (the VJS proves membership against a checkpointed root).
 */
import { describe, expect, it } from 'vitest';
import { GuardHoldError } from '../src/wallet.js';
import { fresh, world } from './world.js';

const SOL = 1_000_000_000n;
type W = ReturnType<typeof world>;
type M = ReturnType<W['mk']>;

/** A with one 1 SOL deposit held by a checkpoint, and NO crowd at all */
async function lone(W: W, A: M) {
  await A.wal.create();
  const dep = fresh();
  await A.wal.deposit(SOL, { address: dep.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(dep.toBytes(), door, x) });
  W.sim.endEpoch(); W.sim.endEpoch();
  W.setClock(W.sim.unixTs + 400);
  await A.wal.sync();
  return dep.toBase58();
}

describe('point 82: a send never waits for the crowd', () => {
  it('a request with no crowd at all: the verdict is send with the notice, and the payment lands', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await lone(W, A);
    await B.wal.create(); await B.wal.sync();
    const req = await B.wal.createRequest({});
    const plan = A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 300_000_000n });
    expect(plan.guard).toMatchObject({ verdict: 'send', notice: true });
    expect(plan.guard.crowd).toBeLessThan(plan.guard.threshold);
    const r = await A.wal.send(await A.wal.prepare(plan), { waitLandingMs: 30_000 });
    expect(r.slot).toBeGreaterThan(0n);
  }, 600_000);

  it('someone else\'s Solana address: a send too, with no exact-amount warning or shifted withdrawal', async () => {
    const W = world();
    const A = W.mk();
    await lone(W, A);
    const plan = A.wal.planPayment({ to: { kind: 'address', address: fresh().toBase58() }, amountLamports: 300_000_000n });
    expect(plan.guard).toMatchObject({ verdict: 'send', notice: true });
    expect(plan.exactExit).toBeUndefined();
    expect(plan.dilution).toBeUndefined();
    await A.wal.send(await A.wal.prepare(plan), { waitLandingMs: 30_000 });
  }, 600_000);
});

describe('point 82: the user\'s OWN withdrawal keeps the exit guard', () => {
  it('to the connected wallet: held with no crowd, and no proof starts', async () => {
    const W = world();
    const A = W.mk();
    await lone(W, A);
    const own = fresh().toBase58();
    A.wal.connect(own);
    const plan = A.wal.planPayment({ to: { kind: 'address', address: own }, amountLamports: 300_000_000n });
    expect(plan.guard.verdict).toBe('hold');
    expect(plan.guard.notice).toBeUndefined();
    await expect(A.wal.prepare(plan)).rejects.toBeInstanceOf(GuardHoldError);
  }, 600_000);

  it('to one of its own deposit wallets: the self-link and the hold', async () => {
    const W = world();
    const A = W.mk();
    const dep = await lone(W, A);
    const plan = A.wal.planPayment({ to: { kind: 'address', address: dep }, amountLamports: 300_000_000n });
    expect(plan.selfLink).toBeDefined();
    expect(plan.guard.verdict).toBe('hold');
  }, 600_000);

  it('a received payment withdrawn to the connected wallet keeps the exact-amount check and the dilution; to someone else it does not', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await lone(W, A);
    await B.wal.create(); await B.wal.sync();
    const req = await B.wal.createRequest({ amountLamports: 370_000_000n });
    await A.wal.send(await A.wal.prepare(A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 370_000_000n })), { waitLandingMs: 30_000 });
    W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await B.wal.sync();
    const ownB = fresh().toBase58();
    B.wal.connect(ownB);
    const own = B.wal.planPayment({ to: { kind: 'address', address: ownB }, amountLamports: 369_300_000n });
    expect(own.exactExit).toBe('equals-received');
    expect(own.dilution).toBeDefined();
    const other = B.wal.planPayment({ to: { kind: 'address', address: fresh().toBase58() }, amountLamports: 369_300_000n });
    expect(other.exactExit).toBeUndefined();
    expect(other.guard.verdict).toBe('send');
  }, 600_000);
});

describe('point 82: what is still waited for is the protocol', () => {
  it('a fresh deposit pays as soon as a checkpoint holds it, with no crowd; before that the plan is refused, not held', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await A.wal.create(); await A.wal.sync();
    await B.wal.create(); await B.wal.sync();
    const req = await B.wal.createRequest({});
    const dep = fresh();
    await A.wal.deposit(SOL, { address: dep.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(dep.toBytes(), door, x) });
    const before = A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 300_000_000n });
    expect(before.route.route).toBe('refused');
    W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 60);
    await A.wal.sync();
    const after = A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 300_000_000n });
    expect(after.route.route).toBe('v2');
    expect(after.guard.verdict).toBe('send');
  }, 600_000);
});
