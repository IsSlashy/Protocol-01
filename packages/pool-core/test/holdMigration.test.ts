/**
 * Part 4 of the hold lane (2026-11-19; security review N2, carried from the repair round): a v1 note being moved into
 * the private balance is money on its way, like a deposit sent and not on chain yet. Until this change the move held
 * nothing until a sync showed it, so a payment from older money could leave in the minutes between the hand-over of
 * the move and its landing, and the hold is of the whole balance (D46): the receiver sees a deposit land and a payment
 * leave close together.
 *
 * Now the move's hand-over is written on its entry (`sentAt`) and the hold reads it as a deposit on its way: held
 * until a sync that started after it has ended, then until a row HOLD_UNLANDED_SECONDS past the later of the two
 * times (then it never landed), and as a landed deposit once a sync shows it. Real constants, the simulated pool and
 * relayer of the e2e suite.
 */
import { describe, expect, it } from 'vitest';
import { HOLD_SPREAD_SECONDS, HOLD_UNLANDED_SECONDS } from '../src/constants.js';
import { GuardHoldError } from '../src/wallet.js';
import { fakeV1Prover } from './v1fake.js';
import { crowd, fresh, world } from './world.js';

const SOL = 1_000_000_000n;
const PAY = 300_000_000n;
type W = ReturnType<typeof world>;
type M = ReturnType<W['mk']>;

async function rowAndSync(W: W, A: M) {
  W.sim.endEpoch();
  W.setClock(W.sim.unixTs + 400);
  await A.wal.sync();
}

/** a wallet with 1 SOL through its hold (40 others, 7 days on the chain's clock) and a v1 note it can move in */
async function ripe(W: W, drop = false) {
  const v1 = [{ id: 'v1-a', lamports: SOL }];
  // `drop`: the relayer answers and the move never reaches the chain
  const A = W.mk({ v1Notes: () => v1, v1Prover: fakeV1Prover(() => v1), ...(drop ? { wrapRelayer: (r) => ({ ...r, migrate: async () => new Uint8Array(0), sweep: async () => new Uint8Array(0) }) } : {}) });
  await A.wal.create();
  const dep = fresh();
  await A.wal.deposit(SOL, { address: dep.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(dep.toBytes(), door, x) });
  await rowAndSync(W, A);
  crowd(W.sim, 40);
  W.sim.unixTs += HOLD_SPREAD_SECONDS;
  await rowAndSync(W, A);
  return A;
}

describe('a v1 note being moved in holds the balance like a deposit on its way (security review N2)', () => {
  it('older money pays at once; from the hand-over of the move it is held, before any sync and after one, and stays held once the move has landed', async () => {
    const W = world();
    const A = await ripe(W);
    const shop = fresh().toBase58();
    const plan = () => A.wal.planPayment({ to: { kind: 'address', address: shop }, amountLamports: PAY });
    const ready = plan();
    expect(ready.guard.hold?.state).toBe('ready');
    expect(ready.guard.verdict).toBe('send');
    expect(A.wal.moneyHold().state).toBe('ready');

    const t = W.clock();
    const id = await A.wal.migrate('v1-a', { residualShown: true });
    // the hand-over is on the entry, on the device only
    expect(A.wal.vault().all().find((e) => e.id === id)!.data.sentAt).toBe(String(t));
    // at once, with no sync: the whole balance is held, as for a deposit on its way ("0 of 40", nothing said of where it is)
    let held = plan();
    expect(held.guard.verdict).toBe('hold');
    expect(held.guard.hold).toEqual({ state: 'held', others: 0, of: 40, held: 1, afterRequest: false });
    expect(held.guard.waitSeconds).toBeNull();
    expect(A.wal.moneyHold()).toEqual({ state: 'held', others: 0, of: 40, held: 1, afterRequest: false });
    const before = W.requests.length;
    await expect(A.wal.prepare(held)).rejects.toBeInstanceOf(GuardHoldError);
    // (a plan made while the money was ready is refused at its re-check as well)
    const pp = await A.wal.prepare(ready).catch(() => null);
    if (pp) await expect(A.wal.send(pp, { waitLandingMs: 5_000 })).rejects.toBeInstanceOf(GuardHoldError);
    expect(W.requests.slice(before).filter((r) => r.body && r.url.includes('/api/v2/relay'))).toHaveLength(0);

    // the move lands; a sync shows it: now a deposit of the user in its hold (nobody after it yet)
    for (let i = 0; i < 100 && W.sim.migrations.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(W.sim.migrations).toHaveLength(1);
    await rowAndSync(W, A);
    held = plan();
    expect(held.guard.hold).toMatchObject({ state: 'held', others: 0, held: 1 });
    expect(held.guard.reasons.find((r) => r.code === 'fresh-money')?.blocking).toBe(true);
    // and through that hold in its turn: 40 others and 7 days
    crowd(W.sim, 40);
    W.sim.unixTs += HOLD_SPREAD_SECONDS;
    await rowAndSync(W, A);
    expect(plan().guard.hold?.state).toBe('ready');
  }, 900_000);

  it('a move that never lands stops holding once a synced row is past it by the time a deposit on its way is given, and not before', async () => {
    const W = world();
    const A = await ripe(W, true);
    const shop = fresh().toBase58();
    const state = () => A.wal.planPayment({ to: { kind: 'address', address: shop }, amountLamports: PAY }).guard.hold?.state;
    expect(state()).toBe('ready');
    await A.wal.migrate('v1-a', { residualShown: true });
    expect(state()).toBe('held');
    // a sync that started after the hand-over: still held (its newest row is not past it by the limit)
    await rowAndSync(W, A);
    expect(W.sim.migrations).toHaveLength(0);
    expect(state()).toBe('held');
    // a row well past it (twice the time a deposit on its way is given): it never landed, the older money is ready
    W.sim.unixTs += 2 * HOLD_UNLANDED_SECONDS;
    await rowAndSync(W, A);
    expect(state()).toBe('ready');
  }, 900_000);

  it('asking for the sweep of a move that has not landed puts it on its way again', async () => {
    const W = world();
    const A = await ripe(W, true);
    const shop = fresh().toBase58();
    const state = () => A.wal.planPayment({ to: { kind: 'address', address: shop }, amountLamports: PAY }).guard.hold?.state;
    const id = await A.wal.migrate('v1-a', { residualShown: true });
    await rowAndSync(W, A);
    W.sim.unixTs += 2 * HOLD_UNLANDED_SECONDS;
    await rowAndSync(W, A);
    expect(state()).toBe('ready');
    const t = W.clock();
    expect(await A.wal.sweepMigrations()).toEqual([id]);
    expect(A.wal.vault().all().find((e) => e.id === id)!.data.sentAt).toBe(String(t));
    expect(state()).toBe('held');
  }, 900_000);
});
