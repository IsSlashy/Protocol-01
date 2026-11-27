/**
 * Part 5 of the hold lane (2026-11-27), finding F5 of the review of part 4: one ticked confirmation forced any number
 * of withdrawals. `withdraw` checked its forceHeld against the plan the user was shown, and that plan stayed good for
 * every later call with the same address and amount: a second withdrawal left on the first confirmation, with a
 * second `holdForced` event. No screen did it (each dialog calls once), but the core is the rule.
 * Now the shown plan is used up when the forced withdrawal starts. Real proofs, real constants.
 */
import { describe, expect, it } from 'vitest';
import { HOLD_FORCE_ACK } from '../src/constants.js';
import { HoldForceError } from '../src/wallet.js';
import { fresh, world } from './world.js';

const SOL = 1_000_000_000n;
const PAY = 300_000_000n;
type W = ReturnType<typeof world>;
type M = ReturnType<W['mk']>;

const relays = (W: W, from = 0) => W.requests.slice(from).filter((r) => r.body && r.url.includes('/api/v2/relay'));
const tick = (ms = 150) => new Promise((r) => setTimeout(r, ms));
const force = (planId: string) => ({ ack: HOLD_FORCE_ACK, planId, reason: 'the user confirmed the dialog' });

async function rowAndSync(W: W, A: M) {
  W.sim.endEpoch();
  W.setClock(W.sim.unixTs + 400);
  await A.wal.sync();
}

describe('review F5: one confirmation, one forced withdrawal', () => {
  it('the confirmation of one shown plan forces one withdrawal; a second call with it is refused, also through prepare, and a stopped withdrawal has used it up too', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const dep = fresh();
    await A.wal.deposit(SOL, { address: dep.toBase58(), sendDeposit: async (d, x) => W.sim.deposit(dep.toBytes(), d, x) });
    await rowAndSync(W, A);
    const own = fresh().toBase58();
    A.wal.connect(own);
    const plan = () => A.wal.planPayment({ to: { kind: 'address', address: own }, amountLamports: PAY });

    // a forced withdrawal the user stops while it waits for the exit guard: nothing left, and its confirmation is spent
    const stopped = plan();
    expect(stopped.guard.hold?.state).toBe('held');
    const ctl = new AbortController();
    const waiting = A.wal.withdraw({ address: own, amountLamports: PAY, forceHeld: force(stopped.id), confirmExactExit: true, pollMs: 20, signal: ctl.signal });
    await tick(200);
    ctl.abort();
    await expect(waiting).rejects.toMatchObject({ code: 'cancelled' });
    await expect(A.wal.withdraw({ address: own, amountLamports: PAY, forceHeld: force(stopped.id), confirmExactExit: true, pollMs: 20 })).rejects.toBeInstanceOf(HoldForceError);

    // a new plan, a new confirmation: it leaves, once
    const held = plan();
    const token = force(held.id);
    const before = W.requests.length;
    let leavesBy = 0;
    const run = A.wal.withdraw({ address: own, amountLamports: PAY, forceHeld: token, confirmExactExit: true, pollMs: 20, waitLandingMs: 30_000, onHold: (h) => { leavesBy = h.leavesBy; } });
    let out: unknown = null;
    void run.then((r) => { out = r; }, (x) => { out = x; });
    await tick(300);
    if (out === null && leavesBy) W.setClock(leavesBy);
    expect((await run).slot).toBeGreaterThan(0n);
    const sent = relays(W, before).length;
    expect(sent).toBeGreaterThan(0);
    if (W.clock() > W.sim.unixTs) W.sim.unixTs = W.clock();
    await rowAndSync(W, A);
    // the balance is still held, no new plan was shown, no new confirmation given: the same token sends nothing more
    expect(plan().guard.hold?.state).toBe('held');
    await expect(A.wal.withdraw({ address: own, amountLamports: PAY, forceHeld: token, confirmExactExit: true, pollMs: 20 })).rejects.toBeInstanceOf(HoldForceError);
    await expect(A.wal.prepare(held, { forceHeld: token, confirmExactExit: true })).rejects.toBeInstanceOf(HoldForceError);
    expect(relays(W, before)).toHaveLength(sent);
    expect(A.events.filter((e) => e.kind === 'holdForced')).toHaveLength(1);
    expect(JSON.parse(new TextDecoder().decode((await A.storage.get('wallet:hold-log'))!))).toHaveLength(1);
  }, 900_000);
});
