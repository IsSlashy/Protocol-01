/**
 * D59 (founder 2026-11-27, part 5 of the hold lane): no cap on the wait of old money. A payment whose amount too few
 * other wallets could pay stays held however old the money is, and leaves by the forced send; the view says that the
 * money is old (`oldMoney`), so that a screen can say what holds the payment (its amount) and what sending now gives.
 *
 * `oldMoney` must tell no draw: it is true only when it follows from the deposits' ages and the public range alone.
 * Real constants, the simulated pool of the e2e suite. No draw decides any assertion here: 7 days is past every time
 * draw, a count of 0 is under every count draw, and 40 is at or above every one.
 */
import { describe, expect, it } from 'vitest';
import { HOLD_FORCE_ACK, HOLD_SPREAD_SECONDS } from '../src/constants.js';
import { GuardHoldError, HoldForceError } from '../src/wallet.js';
import { crowd, fresh, world } from './world.js';

const SOL = 1_000_000_000n;
type W = ReturnType<typeof world>;
type M = ReturnType<W['mk']>;

async function rowAndSync(W: W, A: M) {
  W.sim.endEpoch();
  W.setClock(W.sim.unixTs + 400);
  await A.wal.sync();
}
async function add(W: W, A: M, door = SOL) {
  const dep = fresh();
  await A.wal.deposit(door, { address: dep.toBase58(), sendDeposit: async (d, x) => W.sim.deposit(dep.toBytes(), d, x) });
  await rowAndSync(W, A);
  return dep.toBase58();
}

describe('D59: old money, no cap; the view says that the amount is what holds the payment', () => {
  it('a 1 SOL deposit, 7 days and 40 wallets of 0.5 SOL later: 0.3 SOL is ready, 0.6 SOL is held as old money with a count of 0, for ever and with no limit; a new deposit ends "old"', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    await add(W, A);
    const shop = fresh().toBase58();
    const hold = (amount: bigint) => A.wal.planPayment({ to: { kind: 'address', address: shop }, amountLamports: amount }).guard.hold!;
    // fresh: held, and not old (its time may or may not be over: saying so would tell the draw)
    expect(hold(300_000_000n)).toMatchObject({ state: 'held', held: 1 });
    expect(hold(300_000_000n).oldMoney).toBeUndefined();
    // half the range later, with the 40 others: the large payment is held and still not said to be old (for a
    // deposit younger than the whole range, "old" would say that its secret time is over)
    W.sim.unixTs += HOLD_SPREAD_SECONDS / 2;
    crowd(W.sim, 40);
    W.sim.endEpoch();
    await rowAndSync(W, A);
    expect(hold(600_000_000n).state).toBe('held');
    expect(hold(600_000_000n).oldMoney).toBeUndefined();
    // past the whole range: a small payment is ready; the large one is held by its amount alone, and says so
    W.sim.unixTs += HOLD_SPREAD_SECONDS;
    await rowAndSync(W, A);
    expect(hold(300_000_000n)).toEqual({ state: 'ready', others: 40, of: 40, held: 0, afterRequest: false });
    const big = A.wal.planPayment({ to: { kind: 'address', address: shop }, amountLamports: 600_000_000n });
    expect(big.guard.hold).toEqual({ state: 'held', others: 0, of: 40, held: 1, afterRequest: false, oldMoney: true });
    expect(big.guard.verdict).toBe('hold');
    expect(big.guard.waitSeconds).toBeNull();
    await expect(A.wal.prepare(big)).rejects.toBeInstanceOf(GuardHoldError);
    // no cap: a year later, with nobody able to pay it, it is held the same way
    W.sim.unixTs += 365 * 86_400;
    await rowAndSync(W, A);
    expect(hold(600_000_000n)).toEqual({ state: 'held', others: 0, of: 40, held: 1, afterRequest: false, oldMoney: true });
    // the balance card (the smallest payment) is ready: the money is old AND its count is reached
    expect(A.wal.moneyHold()).toEqual({ state: 'ready', others: 40, of: 40, held: 0, afterRequest: false });
    // D64 (founder 2026-11-28): a payment to someone else from old money is never forced either: the confirmation is
    // refused, nothing is proved, and it waits in the queue (until part 6 the forced send was its way out)
    const refused = await A.wal.prepare(big, { forceHeld: { ack: HOLD_FORCE_ACK, planId: big.id, reason: 'the user confirmed the dialog' } }).then(() => null, (x: unknown) => x);
    expect(refused).toBeInstanceOf(HoldForceError);
    expect(refused).toMatchObject({ code: 'force-own-only' });
    expect(A.events.some((e) => e.kind === 'proofStarted' || e.kind === 'holdForced')).toBe(false);
    // a new deposit on its way (signed, in no row yet): nothing is said to be old while it is
    const dep2 = fresh();
    await A.wal.deposit(SOL / 10n, { address: dep2.toBase58(), sendDeposit: async (d, x) => W.sim.deposit(dep2.toBytes(), d, x) });
    expect(hold(600_000_000n)).toMatchObject({ state: 'held', held: 2 });
    expect(hold(600_000_000n).oldMoney).toBeUndefined();
    // landed: the balance holds a deposit younger than the range, so nothing is said to be old any more
    await rowAndSync(W, A);
    expect(hold(600_000_000n)).toMatchObject({ state: 'held', held: 2 });
    expect(hold(600_000_000n).oldMoney).toBeUndefined();
    expect(hold(300_000_000n).oldMoney).toBeUndefined();
  }, 600_000);

  it('old money asked for by a request seen before the deposit keeps the old-money view; a deposit made after the request is the request case, never "old"', async () => {
    const W = world();
    const A = W.mk();
    const B = W.mk();
    await A.wal.create();
    await B.wal.create();
    // a request this wallet saw BEFORE it added money: the deposit is after it for ever
    const early = await B.wal.createRequest({ amountLamports: 600_000_000n });
    A.wal.requestSeen(early.text);
    await add(W, A);
    W.sim.unixTs += HOLD_SPREAD_SECONDS + 3_600;
    crowd(W.sim, 40);
    W.sim.endEpoch();
    await rowAndSync(W, A);
    // that request, with every deposit past the whole range: the request case, never "old" (waiting does not help
    // there, whatever the amount)
    const toEarly = A.wal.planPayment({ to: { kind: 'request', text: early.text }, amountLamports: 600_000_000n }).guard.hold!;
    expect(toEarly).toMatchObject({ state: 'held', afterRequest: true });
    expect(toEarly.oldMoney).toBeUndefined();
    // a request first seen now, long after the deposit: old money, held by the amount
    const late = await B.wal.createRequest({ amountLamports: 600_000_000n });
    expect(A.wal.planPayment({ to: { kind: 'request', text: late.text }, amountLamports: 600_000_000n }).guard.hold).toEqual({ state: 'held', others: 0, of: 40, held: 1, afterRequest: false, oldMoney: true });
    // the same request once money was added after it: the request case decides, and no "old" is said
    await add(W, A, SOL / 10n);
    const g = A.wal.planPayment({ to: { kind: 'request', text: late.text }, amountLamports: 600_000_000n }).guard;
    expect(g.hold).toMatchObject({ state: 'held', afterRequest: true });
    expect(g.hold!.oldMoney).toBeUndefined();
  }, 600_000);
});
