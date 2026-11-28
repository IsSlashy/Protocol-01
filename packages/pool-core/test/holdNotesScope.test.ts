/**
 * The other answer of Q1 (reports/run2-hold.md), built and kept behind the constant HOLD_SCOPE: 'notes'. Here the
 * constant is set to 'notes' for this file alone (a mock of the constants module; the shipped value is 'balance').
 * Under it a deposit in its hold holds only a payment that spends its note or a note made from it: money that was
 * ready stays ready next to a fresh deposit, the change of ready money is ready, the change of held money is held.
 * Real proofs, the simulated pool of the e2e suite, the real count and time constants.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/constants.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), HOLD_SCOPE: 'notes' }));

import { HOLD_FORCE_ACK, HOLD_SCOPE, HOLD_SPREAD_SECONDS } from '../src/constants.js';
import { crowd, fresh, world } from './world.js';

const SOL = 1_000_000_000n;
type W = ReturnType<typeof world>;
type M = ReturnType<W['mk']>;
const signerOf = (W: W) => { const dep = fresh(); return { address: dep.toBase58(), sendDeposit: async (door: bigint, x: Uint8Array) => W.sim.deposit(dep.toBytes(), door, x) }; };
async function rowAndSync(W: W, A: M) { W.sim.endEpoch(); W.setClock(W.sim.unixTs + 400); await A.wal.sync(); }
const link = (A: M, amount: bigint) => A.wal.planPayment({ to: { kind: 'claim' }, amountLamports: amount });

describe('HOLD_SCOPE "notes": the hold follows the money, note by note', () => {
  it('ready money pays next to a fresh deposit; its change is ready; the fresh deposit\'s note is held', async () => {
    expect(HOLD_SCOPE).toBe('notes');
    const W = world();
    const A = W.mk();
    await A.wal.create();
    // the first deposit, through its hold: 40 others and 7 days
    await A.wal.deposit(SOL, signerOf(W));
    await rowAndSync(W, A);
    crowd(W.sim, 40);
    W.sim.unixTs += HOLD_SPREAD_SECONDS;
    await rowAndSync(W, A);
    // a payment from it: its change (about 0.699 SOL) comes from ready money
    let plan = link(A, 300_000_000n);
    expect(plan.guard.verdict).toBe('send');
    await A.wal.send(await A.wal.prepare(plan), { waitLandingMs: 30_000 });
    await rowAndSync(W, A);
    await rowAndSync(W, A);
    // a second deposit, fresh
    W.setClock(W.clock() + 3_700);
    await A.wal.deposit(SOL, signerOf(W));
    await rowAndSync(W, A);
    await rowAndSync(W, A);
    // 0.3 SOL is paid from the change of the first deposit (the planner's smallest clean change): not held
    plan = link(A, 300_000_000n);
    expect(plan.guard.hold).toEqual({ state: 'ready', others: 40, of: 40, held: 0, afterRequest: false });
    expect(plan.guard.verdict).toBe('send');
    // 0.9 SOL needs the fresh deposit's note: held
    const big = link(A, 900_000_000n);
    expect(big.guard.verdict).toBe('hold');
    expect(big.guard.hold).toEqual({ state: 'held', others: 0, of: 40, held: 1, afterRequest: false });
    // the balance as a whole holds a fresh note
    expect(A.wal.moneyHold().state).toBe('held');
    // the ready payment leaves; what is left of the first deposit's money is ready again
    await A.wal.send(await A.wal.prepare(plan), { waitLandingMs: 30_000 });
    await rowAndSync(W, A);
    await rowAndSync(W, A);
    const again = link(A, 100_000_000n);
    expect(again.guard.verdict).toBe('send');
    expect(again.guard.hold?.state).toBe('ready');
  }, 900_000);

  it('the change of a forced payment from held money is held', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    await A.wal.deposit(SOL, signerOf(W));
    await rowAndSync(W, A);
    W.setClock(W.clock() + 7_200);
    // D64 (founder 2026-11-28): only the user's own money is forced; a move into another balance of the user is (a
    // request that balance made, planned with ownRequest). Until part 6 this test forced a link payment
    const B = W.mk();
    await B.wal.create();
    const text = (await B.wal.createRequest({ amountLamports: 300_000_000n })).text;
    const plan = A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: 300_000_000n, ownRequest: true });
    expect(plan.guard.verdict).toBe('hold');
    const pp = await A.wal.prepare(plan, { forceHeld: { ack: HOLD_FORCE_ACK, planId: plan.id, reason: 'the user confirmed the dialog' } });
    await A.wal.send(pp, { waitLandingMs: 30_000 });
    await rowAndSync(W, A);
    await rowAndSync(W, A);
    // the change note is the only unspent note, and it is held by the deposit it came from
    expect(A.wal.notes().filter((n) => n.state === 'ready')).toHaveLength(1);
    const next = link(A, 100_000_000n);
    expect(next.guard.verdict).toBe('hold');
    expect(next.guard.hold).toEqual({ state: 'held', others: 0, of: 40, held: 1, afterRequest: false });
    // and it becomes ready when that deposit's hold is over
    crowd(W.sim, 40);
    W.sim.unixTs += HOLD_SPREAD_SECONDS;
    await rowAndSync(W, A);
    expect(link(A, 100_000_000n).guard.verdict).toBe('send');
  }, 900_000);
});
