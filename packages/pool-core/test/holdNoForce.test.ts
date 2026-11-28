/**
 * D64 (founder 2026-11-28): NO forced send to pay someone. A payment to someone else's address, to a request or by a
 * link waits for its hold (the wallet's queue, D63); the core refuses the forced send for it, not only the screen.
 * Only the user's OWN money can be taken back before its hold ends: a withdrawal to the connected wallet or to an own
 * deposit wallet, and a move between two balances of the user (planPayment's ownRequest, for a request this device
 * never saw as a payment request). An address paid before and the funder of a deposit wallet are someone else's for
 * this rule (D61: a receiver can make itself either).
 * Real proofs, the simulated pool and relayer of the e2e suite (test/world.ts), the real constants. No assertion
 * depends on a draw: right after a deposit the count is 0, under every count draw (1 to 40), so every payment is held.
 */
import { describe, expect, it } from 'vitest';
import { HOLD_FORCE_ACK, HOLD_SPREAD_SECONDS } from '../src/constants.js';
import { GuardHoldError, HoldForceError } from '../src/wallet.js';
import { crowd, fresh, world } from './world.js';

const SOL = 1_000_000_000n;
const PAY = 300_000_000n;
type W = ReturnType<typeof world>;
type M = ReturnType<W['mk']>;

const relays = (W: W, from = 0) => W.requests.slice(from).filter((r) => r.body && r.url.includes('/api/v2/relay'));
const force = (planId: string) => ({ ack: HOLD_FORCE_ACK, planId, reason: 'the user confirmed the dialog' });
const refusedOwnOnly = async (p: Promise<unknown>) => {
  const e = await p.then(() => null, (x: unknown) => x);
  expect(e).toBeInstanceOf(HoldForceError);
  expect(e).toMatchObject({ code: 'force-own-only', name: 'HoldForceError' });
};
async function rowAndSync(W: W, A: M) {
  W.sim.endEpoch();
  W.setClock(W.sim.unixTs + 400);
  await A.wal.sync();
}
/** one deposit of 1 SOL from a new deposit wallet (with the funders the app read for it, when given); one row holds it */
async function add(W: W, A: M, funders?: string[]) {
  const dep = fresh();
  await A.wal.deposit(SOL, { address: dep.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(dep.toBytes(), door, x), ...(funders ? { funders: async () => funders } : {}) });
  await rowAndSync(W, A);
  return dep.toBase58();
}
async function requestOf(W: W, amount = PAY) {
  const B = W.mk();
  await B.wal.create();
  return (await B.wal.createRequest({ amountLamports: amount })).text;
}
async function holdLog(A: M) {
  return JSON.parse(new TextDecoder().decode((await A.storage.get('wallet:hold-log'))!)) as unknown[];
}

describe('D64: a payment to someone else is never forced; the core refuses it', () => {
  it('held right after a deposit: an address, a request, a link and a funder refuse the exact confirmation of their own held plan; nothing is proved, handed over or recorded', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const funder = fresh().toBase58();
    await add(W, A, [funder]);
    W.setClock(W.clock() + 7_200);
    const before = W.requests.length;
    const stranger = fresh().toBase58();
    const text = await requestOf(W);
    const plans = [
      A.wal.planPayment({ to: { kind: 'address', address: stranger }, amountLamports: PAY }),
      A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY }),
      A.wal.planPayment({ to: { kind: 'claim' }, amountLamports: PAY }),
      A.wal.planPayment({ to: { kind: 'address', address: funder }, amountLamports: PAY }),
    ];
    for (const plan of plans) {
      expect(plan.guard.verdict).toBe('hold');
      expect(plan.guard.hold?.state).toBe('held');
      await refusedOwnOnly(A.wal.prepare(plan, { forceHeld: force(plan.id), confirmSelfLink: true, confirmExactExit: true }));
      // unforced, it is held as before: the queue waits for it
      await expect(A.wal.prepare(plan, { confirmSelfLink: true, confirmExactExit: true })).rejects.toBeInstanceOf(GuardHoldError);
    }
    // the funder is of the own class (exit guard, self-link) and still not the user's own for D64 (D61)
    expect(plans[3].guard.ownExit).toBe('linked');
    // withdraw: the exact confirmation of the held plan of that very address and amount is refused at once too
    await refusedOwnOnly(A.wal.withdraw({ address: stranger, amountLamports: PAY, forceHeld: force(plans[0].id), pollMs: 20 }));
    await refusedOwnOnly(A.wal.withdraw({ address: funder, amountLamports: PAY, forceHeld: force(plans[3].id), confirmSelfLink: true, confirmExactExit: true, pollMs: 20 }));
    // refused before anything is used up: the same confirmation, again, gets the same refusal (not "already used")
    await refusedOwnOnly(A.wal.withdraw({ address: stranger, amountLamports: PAY, forceHeld: force(plans[0].id), pollMs: 20 }));
    // a wrong sentence is still the caller's error of D39, not this one
    await expect(A.wal.prepare(plans[1], { forceHeld: { ack: 'yes', planId: plans[1].id, reason: 'x' } })).rejects.toMatchObject({ code: 'force-ack' });
    expect(relays(W, before)).toHaveLength(0);
    expect(A.events.some((e) => e.kind === 'proofStarted' || e.kind === 'holdForced')).toBe(false);
    expect(await holdLog(A)).toEqual([]);
  }, 600_000);

  it('a payment that is ready refuses a force too: the force is for the user\'s own money, held or not; unforced it leaves', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    await add(W, A);
    crowd(W.sim, 40);
    W.sim.unixTs += HOLD_SPREAD_SECONDS;
    await rowAndSync(W, A);
    const text = await requestOf(W);
    const plan = A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY });
    expect(plan.guard.verdict).toBe('send');
    await refusedOwnOnly(A.wal.prepare(plan, { forceHeld: force(plan.id) }));
    expect(A.events.some((e) => e.kind === 'proofStarted')).toBe(false);
    const r = await A.wal.send(await A.wal.prepare(plan), { waitLandingMs: 30_000 });
    expect(r.slot).toBeGreaterThan(0n);
    expect(await holdLog(A)).toEqual([]);
  }, 600_000);

  it('the user\'s own money: the connected wallet is forced (the exit guard still decides its wait), a move is forced and lands; a request this device saw is no move', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    await add(W, A);
    const own = fresh().toBase58();
    A.wal.connect(own);
    W.setClock(W.clock() + 7_200);
    // the connected wallet: the hold is forced; what still holds it is the exit guard (withdraw waits for it)
    const out = A.wal.planPayment({ to: { kind: 'address', address: own }, amountLamports: PAY });
    expect(out.guard).toMatchObject({ verdict: 'hold', ownExit: 'own', hold: { state: 'held' } });
    const e = await A.wal.prepare(out, { forceHeld: force(out.id), confirmExactExit: true }).then(() => null, (x: unknown) => x);
    expect(e).toBeInstanceOf(GuardHoldError);
    expect((e as GuardHoldError).verdict).toMatchObject({ forced: true, ownExit: 'own' });
    // a request this device was shown as a payment request is not taken as a move, whatever the caller says
    const seen = await requestOf(W);
    A.wal.requestSeen(seen);
    const notMove = A.wal.planPayment({ to: { kind: 'request', text: seen }, amountLamports: PAY, ownRequest: true });
    expect(notMove.guard.hold).toMatchObject({ state: 'held' });
    await refusedOwnOnly(A.wal.prepare(notMove, { forceHeld: force(notMove.id) }));
    // a move into another balance of the user (the other balance made the request, in the same action): forced, lands
    const text = await requestOf(W);
    const move = A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY, ownRequest: true });
    expect(move.guard).toMatchObject({ verdict: 'hold', hold: { state: 'held', afterRequest: false } });
    const pp = await A.wal.prepare(move, { forceHeld: force(move.id) });
    expect(pp.plan.guard).toMatchObject({ verdict: 'send', forced: true });
    const r = await A.wal.send(pp, { waitLandingMs: 30_000 });
    expect(r.slot).toBeGreaterThan(0n);
    expect(await holdLog(A)).toEqual([{ planId: move.id, at: W.clock(), reason: 'the user confirmed the dialog' }]);
  }, 600_000);
});
