/**
 * Part 5 of the hold lane (2026-11-27), finding F1 of the review of part 4: the count of the hold was per PAYMENT.
 * A deposit, 7 days and 40 other wallets of 0.5 SOL later, one payment of 0.6 SOL to an address was held (no other
 * wallet could pay it), and the same 0.6 SOL left at once as two payments of 0.3 SOL to that address, with no
 * confirmation: the receiver, and any reader of the chain, adds up what one address got.
 *
 * The fix: for a payout to an address the count is taken for the amount plus everything this balance already sent to
 * that address, landed or handed over (wallet/core.ts sentTo), with no window.
 * The limit, asserted here so that nobody reads more into the fix: a payment to a request or by a link is counted
 * alone, and so is a payout to another address.
 * Real proofs, the simulated pool of the e2e suite, real constants. No draw decides an assertion: 7 days is past every
 * time draw, a count of 0 is under every count draw and 40 is at or above every one.
 */
import { describe, expect, it } from 'vitest';
import { HOLD_FORCE_ACK, HOLD_SPREAD_SECONDS, mintedValue } from '../src/constants.js';
import { GuardHoldError, HoldForceError } from '../src/wallet.js';
import { crowd, fresh, world } from './world.js';

const SOL = 1_000_000_000n;
const PART = 300_000_000n;
type W = ReturnType<typeof world>;
type M = ReturnType<W['mk']>;

const relays = (W: W, from = 0) => W.requests.slice(from).filter((r) => r.body && r.url.includes('/api/v2/relay'));

async function rowAndSync(W: W, A: M) {
  W.sim.endEpoch();
  W.setClock(W.sim.unixTs + 400);
  await A.wal.sync();
}

/** a balance of 1 SOL, old: 7 days and 40 other wallets of 0.5 SOL after its one deposit */
async function oldBalance(W: W, A: M) {
  await A.wal.create();
  const dep = fresh();
  await A.wal.deposit(SOL, { address: dep.toBase58(), sendDeposit: async (d, x) => W.sim.deposit(dep.toBytes(), d, x) });
  await rowAndSync(W, A);
  W.sim.unixTs += HOLD_SPREAD_SECONDS;
  crowd(W.sim, 40);
  W.sim.endEpoch();
  await rowAndSync(W, A);
}
const READY = { state: 'ready', others: 40, of: 40, held: 0, afterRequest: false };

describe('review F1: paying one address in parts no longer passes the amount part of the hold', () => {
  it('0.6 SOL that no other wallet could pay is held in one payment, and its second half is held after the first: the count is for what the address got in all', async () => {
    const W = world();
    const A = W.mk();
    await oldBalance(W, A);
    const shop = fresh().toBase58();
    const plan = (to: string, amount: bigint) => A.wal.planPayment({ to: { kind: 'address', address: to }, amountLamports: amount });
    expect(plan(shop, 2n * PART).guard.hold).toEqual({ state: 'held', others: 0, of: 40, held: 1, afterRequest: false, oldMoney: true });
    // the first part: 40 other wallets could pay it, it leaves at once, unforced
    const first = plan(shop, PART);
    expect(first.guard.hold).toEqual(READY);
    expect(first.guard.verdict).toBe('send');
    const r = await A.wal.send(await A.wal.prepare(first, { confirmExactExit: true }), { waitLandingMs: 30_000 });
    expect(r.slot).toBeGreaterThan(0n);
    await rowAndSync(W, A);
    const before = W.requests.length;
    // the second part to the same address: counted with the first, which nobody else could have paid
    const second = plan(shop, PART);
    expect(second.guard.hold).toEqual({ state: 'held', others: 0, of: 40, held: 1, afterRequest: false, summed: true, oldMoney: true });
    expect(second.guard.verdict).toBe('hold');
    expect(second.guard.waitSeconds).toBeNull();
    await expect(A.wal.prepare(second, { confirmExactExit: true })).rejects.toBeInstanceOf(GuardHoldError);
    await expect(A.wal.withdraw({ address: shop, amountLamports: PART, confirmExactExit: true, pollMs: 20 })).rejects.toBeInstanceOf(GuardHoldError);
    // a smaller second part that the others could still pay with the first (0.3 + 0.1 and two fees under 0.5): ready
    expect(plan(shop, 100_000_000n).guard.hold).toEqual({ ...READY, summed: true });
    // to the lamport: each part paid its own fee, so a wallet that could have paid both holds the two amounts and
    // two fees. The largest second part the others (0.5 SOL each, less the deposit fee) could still have paid, on the
    // withdrawal grid, is ready; four grid steps more is held
    const pp = A.wal.poolParams();
    const most = mintedValue(500_000_000n, pp.depositFeeBps) - PART - 2n * pp.F;
    const onGrid = (most / 100_000n) * 100_000n;
    expect(plan(shop, onGrid).guard.hold).toEqual({ ...READY, summed: true });
    expect(plan(shop, onGrid + 400_000n).guard.hold).toMatchObject({ state: 'held', others: 0, summed: true });
    expect(relays(W, before)).toHaveLength(0);
    expect(A.events.some((e) => e.kind === 'holdForced')).toBe(false);
    // the limit, as stated to the user: another address, a request and a link are each counted alone
    expect(plan(fresh().toBase58(), PART).guard.hold).toEqual(READY);
    const B = W.mk();
    await B.wal.create();
    const req = await B.wal.createRequest({ amountLamports: PART });
    expect(A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: PART }).guard.hold).toEqual(READY);
    expect(A.wal.planPayment({ to: { kind: 'claim' }, amountLamports: PART }).guard.hold).toEqual(READY);
    // D64 (founder 2026-11-28): no way out for the second part before its hold ends. An address paid before is someone
    // else's for the forced send: the exact confirmation is refused, nothing is proved, handed over or recorded; the
    // payment waits in the queue (until part 6 the forced send was its way out)
    const forced = await A.wal.prepare(second, { forceHeld: { ack: HOLD_FORCE_ACK, planId: second.id, reason: 'the user confirmed the dialog' }, confirmExactExit: true }).then((p) => p, (e: unknown) => e);
    expect(forced).toBeInstanceOf(HoldForceError);
    expect(forced).toMatchObject({ code: 'force-own-only' });
    expect(relays(W, before)).toHaveLength(0);
    expect(A.events.some((e) => e.kind === 'holdForced')).toBe(false);
  }, 900_000);

  it('a first part handed over and not landed yet counts too: the second part planned meanwhile is held', async () => {
    const W = world();
    const A = W.mk();
    await oldBalance(W, A);
    const shop = fresh().toBase58();
    const first = A.wal.planPayment({ to: { kind: 'address', address: shop }, amountLamports: PART });
    expect(first.guard.hold).toEqual(READY);
    // the hand-over is cut: the wallet does not know whether the relayer took it
    await expect(A.wal.send(await A.wal.prepare(first, { confirmExactExit: true }), { via: async () => { throw new Error('line cut'); } })).rejects.toThrow(/line cut/);
    expect(A.wal.vault().all().some((e) => e.type === 'exited')).toBe(false);
    const second = A.wal.planPayment({ to: { kind: 'address', address: shop }, amountLamports: PART });
    expect(second.guard.hold).toMatchObject({ state: 'held', others: 0, summed: true });
    expect(second.guard.verdict).toBe('hold');
    // to another address nothing was sent before
    expect(A.wal.planPayment({ to: { kind: 'address', address: fresh().toBase58() }, amountLamports: PART }).guard.hold).toEqual(READY);
  }, 600_000);

  it('a payment is never added to itself: its second attempt, after a first that did not land, is counted alone and leaves', async () => {
    const W = world();
    let dropped = 0;
    // the relayer takes the first submission and loses it; the next one goes through
    const A = W.mk({ wrapRelayer: (r) => ({ ...r, submit: async (body: Uint8Array) => { if (dropped++ === 0) return undefined as never; return r.submit(body); } }) });
    await oldBalance(W, A);
    const shop = fresh().toBase58();
    const plan = A.wal.planPayment({ to: { kind: 'address', address: shop }, amountLamports: PART });
    expect(plan.guard.hold).toEqual(READY);
    const r = await A.wal.send(await A.wal.prepare(plan, { confirmExactExit: true }), { waitLandingMs: 400, statusPollMs: 100 });
    expect(r.attempts).toBe(2);
    expect(r.slot).toBeGreaterThan(0n);
    expect(dropped).toBeGreaterThanOrEqual(2);
  }, 600_000);
});
