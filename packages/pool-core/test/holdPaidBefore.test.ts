/**
 * Repair of 2026-11-19 (security review H1 of the hold lane). The wallet classes a payout to an address it paid before,
 * or to the funder of one of its deposit wallets, with the user's own withdrawals (point 82: the exit guard and the
 * dilution). Before this repair that class also escaped the hold on money just added, so a shop paid once by address
 * was paid a second time, right after a deposit, within the own withdrawal's 12 minutes: the returning receiver matched
 * the payment to the deposit by time and amount.
 *
 * The rule of that repair: the hold spared only the connected wallet and the user's own deposit wallets; an address
 * paid before and a funder keep the exit guard AND get the hold.
 * D50 (founder 2026-11-19): the hold spares nothing any more. The connected wallet and the user's own deposit wallets
 * are held like any payee; the verdict still names them ('own') for the screen's words.
 * D60 (founder 2026-11-27): one exemption comes back, by the address graph and not by the class: a withdrawal to the
 * wallet that made every deposit now in its hold (test/holdExempt.test.ts). The connected wallet as such, an address
 * paid before and a funder stay held: the three tests below.
 * D64 (founder 2026-11-28): only the user's own money is forced (the connected wallet, an own deposit wallet, a move).
 * An address paid before and a funder are someone else's for that rule: the forced send to them is refused.
 * Real proofs, the simulated pool of the e2e suite, real constants.
 */
import { describe, expect, it } from 'vitest';
import { HOLD_FORCE_ACK, HOLD_SPREAD_SECONDS, OWN_EXIT_CAP_MAX_SECONDS, OWN_EXIT_CAP_MIN_SECONDS } from '../src/constants.js';
import { GuardHoldError, HoldForceError } from '../src/wallet.js';
import { crowd, fresh, world } from './world.js';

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

/** one deposit of 1 SOL from a new deposit wallet (with the funders the app read for it, when given); one row holds it */
async function add(W: W, A: M, funders?: string[]) {
  const dep = fresh();
  await A.wal.deposit(SOL, { address: dep.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(dep.toBytes(), door, x), ...(funders ? { funders: async () => funders } : {}) });
  await rowAndSync(W, A);
  return dep.toBase58();
}

/**
 * through the hold of everything deposited so far: 40 others and 7 days on the chain's clock. The others add 1 SOL
 * each (part 5, review F1): a second payment to the shop is counted with the first, 0.6 SOL in all, and they could
 * pay that too, so what holds it below is the money just added and nothing else
 */
async function through(W: W, A: M) {
  crowd(W.sim, 40, SOL);
  W.sim.unixTs += HOLD_SPREAD_SECONDS;
  await rowAndSync(W, A);
}

describe('security review H1: an address paid before, or a funder, does not escape the hold', () => {
  it('pay A by address from ready money, add money, pay A again: held by the hold, nothing proved or handed over; D64: a forced send to it is refused, nothing recorded', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    await add(W, A);
    await through(W, A);
    const shop = fresh().toBase58();
    // the first payment, from money through its hold: a payment to someone else's address, it leaves at once
    const first = A.wal.planPayment({ to: { kind: 'address', address: shop }, amountLamports: PAY });
    expect(first.guard.verdict).toBe('send');
    expect(first.guard.ownExit).toBeUndefined();
    expect(first.guard.hold?.state).toBe('ready');
    await A.wal.send(await A.wal.prepare(first), { waitLandingMs: 30_000 });
    await rowAndSync(W, A);
    // the wallet now knows the shop as an address it paid: the own class (exit guard), by the existing rule
    expect(A.wal.vault().all().some((e) => e.type === 'exited' && e.data.to === shop)).toBe(true);
    // (a plan of the same payment made while the money was ready: it must not serve as a confirmation later)
    const whileReady = A.wal.planPayment({ to: { kind: 'address', address: shop }, amountLamports: PAY });
    expect(whileReady.guard.hold?.state).toBe('ready');
    // weeks later the user adds money and pays the shop again
    await add(W, A);
    const before = W.requests.length;
    const again = A.wal.planPayment({ to: { kind: 'address', address: shop }, amountLamports: PAY });
    expect(again.guard.ownExit).toBe('linked');
    expect(again.guard.verdict).toBe('hold');
    expect(again.guard.hold).toMatchObject({ state: 'held', held: 1, of: 40, afterRequest: false });
    expect(again.guard.waitSeconds).toBeNull();
    expect(again.guard.reasons.find((r) => r.code === 'fresh-money')?.blocking).toBe(true);
    await expect(A.wal.prepare(again, { confirmExactExit: true })).rejects.toBeInstanceOf(GuardHoldError);
    // the own withdrawal's route does not let it through either: no time limit ends the hold
    await expect(A.wal.withdraw({ address: shop, amountLamports: PAY, confirmExactExit: true, pollMs: 20 })).rejects.toBeInstanceOf(GuardHoldError);
    expect(relays(W, before)).toHaveLength(0);
    expect(A.events.filter((e) => e.kind === 'proofStarted')).toHaveLength(1); // the first payment's only

    // D64 (founder 2026-11-28): an address paid before is someone else's here, so the exact confirmation of the held
    // plan the user saw forces NOTHING: prepare and withdraw refuse it ('force-own-only'), nothing is proved or handed
    // over, nothing is recorded. It waits for its hold (the queue). Until part 6 it was forced and left at the exit
    // guard's time limit, 8 to 12 minutes after a deposit
    const held = A.wal.planPayment({ to: { kind: 'address', address: shop }, amountLamports: PAY });
    expect(held.guard.exitHeld).toBe(true);
    const e = await A.wal.prepare(held, { forceHeld: force(held.id), confirmExactExit: true }).then(() => null, (x: unknown) => x);
    expect(e).toBeInstanceOf(HoldForceError);
    expect(e).toMatchObject({ code: 'force-own-only' });
    expect(relays(W, before)).toHaveLength(0);

    // withdraw refuses a confirmation that is not for a held plan of this address and amount (as before: 'force-ack')
    const other = fresh().toBase58();
    for (const bad of [true, {}, { ack: HOLD_FORCE_ACK, planId: 'pay:0000000000000000', reason: 'x' }, { ack: 'yes', planId: held.id, reason: 'x' }, { ack: HOLD_FORCE_ACK, planId: held.id, reason: ' ' }]) {
      await expect(A.wal.withdraw({ address: shop, amountLamports: PAY, forceHeld: bad as never, pollMs: 20 })).rejects.toBeInstanceOf(HoldForceError);
    }
    await expect(A.wal.withdraw({ address: other, amountLamports: PAY, forceHeld: force(held.id), pollMs: 20 })).rejects.toBeInstanceOf(HoldForceError);
    // nor the id of a plan the user saw when nothing was held: no held payment was ever shown for it
    // (stopped after 3 s if it were taken: a withdrawal that accepted it would wait for the exit guard, not refuse)
    const giveUp = new AbortController();
    const timer = setTimeout(() => giveUp.abort(), 3_000);
    await expect(A.wal.withdraw({ address: shop, amountLamports: PAY, forceHeld: force(whileReady.id), pollMs: 20, signal: giveUp.signal })).rejects.toBeInstanceOf(HoldForceError);
    clearTimeout(timer);
    await expect(A.wal.withdraw({ address: shop, amountLamports: PAY + 100_000n, forceHeld: force(held.id), pollMs: 20 })).rejects.toBeInstanceOf(HoldForceError);
    // and the well-formed confirmation of the held plan of this very address and amount: refused as well, at once
    const t0 = W.clock();
    const w = await A.wal.withdraw({ address: shop, amountLamports: PAY, forceHeld: force(held.id), confirmExactExit: true, pollMs: 20, waitLandingMs: 30_000 }).then(() => null, (x: unknown) => x);
    expect(w).toBeInstanceOf(HoldForceError);
    expect(w).toMatchObject({ code: 'force-own-only' });
    expect(W.clock()).toBe(t0);
    expect(relays(W, before)).toHaveLength(0);
    expect(A.events.filter((x) => x.kind === 'proofStarted')).toHaveLength(1);
    expect(A.events.some((x) => x.kind === 'holdForced')).toBe(false);
    expect(JSON.parse(new TextDecoder().decode((await A.storage.get('wallet:hold-log'))!))).toEqual([]);
    // the plan the user saw was not used up by the refusal: it is still the held plan (the queue plans again anyway)
    expect(A.wal.planPayment({ to: { kind: 'address', address: shop }, amountLamports: PAY }).guard.hold?.state).toBe('held');
  }, 900_000);

  it('the funder of a deposit wallet: the self-link warning and the exit guard as before, and the hold as well', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const funder = fresh().toBase58();
    await add(W, A, [funder]);
    const before = W.requests.length;
    const plan = A.wal.planPayment({ to: { kind: 'address', address: funder }, amountLamports: PAY });
    expect(plan.selfLink).toEqual({ kind: 'funder', address: funder });
    expect(plan.guard.ownExit).toBe('linked');
    expect(plan.guard.verdict).toBe('hold');
    expect(plan.guard.hold).toMatchObject({ state: 'held', held: 1 });
    expect(plan.guard.reasons.find((r) => r.code === 'fresh-money')?.blocking).toBe(true);
    await expect(A.wal.prepare(plan, { confirmSelfLink: true, confirmExactExit: true })).rejects.toBeInstanceOf(GuardHoldError);
    expect(relays(W, before)).toHaveLength(0);
    // once the money is through its hold the funder is paid under the exit guard alone, as before the hold existed
    await through(W, A);
    const later = A.wal.planPayment({ to: { kind: 'address', address: funder }, amountLamports: PAY });
    expect(later.guard.hold?.state).toBe('ready');
    expect(later.guard.ownExit).toBe('linked');
    expect(later.guard.reasons.some((r) => r.code === 'fresh-money')).toBe(false);
  }, 600_000);

  it('D50: the connected wallet, which the hold used to spare, is held too (D60: the wallet that made the deposit is the one exemption); forced, the withdrawal waits for the exit guard at most its time limit, and is recorded once', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const dep = await add(W, A);
    const own = fresh().toBase58();
    A.wal.connect(own);
    const before = W.requests.length;
    // D60: the deposit wallet itself is exempt (the chain ties it to the deposit); the connected wallet is not
    expect(A.wal.planPayment({ to: { kind: 'address', address: dep }, amountLamports: PAY }).guard).toMatchObject({ holdExempt: 'deposit-wallet', ownExit: 'own', hold: { state: 'ready' } });
    for (const to of [own]) {
      const plan = A.wal.planPayment({ to: { kind: 'address', address: to }, amountLamports: PAY });
      expect(plan.guard.holdExempt).toBeUndefined();
      expect(plan.guard.ownExit).toBe('own');
      expect(plan.guard.hold).toMatchObject({ state: 'held', held: 1, of: 40, afterRequest: false });
      expect(plan.guard.exitHeld).toBe(true);
      expect(plan.guard.reasons.find((r) => r.code === 'fresh-money')?.blocking).toBe(true);
      expect(plan.guard.verdict).toBe('hold');
      // no wait is given: the time limit of the exit guard is not the hold's end
      expect(plan.guard.waitSeconds).toBeNull();
      await expect(A.wal.prepare(plan, { confirmSelfLink: true, confirmExactExit: true })).rejects.toBeInstanceOf(GuardHoldError);
      await expect(A.wal.withdraw({ address: to, amountLamports: PAY, confirmSelfLink: true, confirmExactExit: true, pollMs: 20 })).rejects.toBeInstanceOf(GuardHoldError);
    }
    expect(relays(W, before)).toHaveLength(0);
    expect(A.events.some((e) => e.kind === 'proofStarted')).toBe(false);
    // and a stranger's address is no own-class payout at all: the hold alone, the same view as the own withdrawal's
    const stranger = A.wal.planPayment({ to: { kind: 'address', address: fresh().toBase58() }, amountLamports: PAY });
    expect(stranger.guard.ownExit).toBeUndefined();
    expect(stranger.guard.exitHeld).toBeUndefined();
    expect(stranger.guard.hold?.state).toBe('held');
    expect(stranger.guard.hold).toEqual(A.wal.planPayment({ to: { kind: 'address', address: own }, amountLamports: PAY }).guard.hold);
    // forced with the exact confirmation of the held plan the user saw: the hold is forced, the exit guard is not
    const held = A.wal.planPayment({ to: { kind: 'address', address: own }, amountLamports: PAY });
    const e = await A.wal.prepare(held, { forceHeld: force(held.id), confirmExactExit: true }).then(() => null, (x: unknown) => x);
    expect(e).toBeInstanceOf(GuardHoldError);
    expect((e as GuardHoldError).verdict).toMatchObject({ forced: true, exitHeld: true, ownExit: 'own', verdict: 'hold' });
    expect((e as GuardHoldError).verdict.waitSeconds!).toBeLessThanOrEqual(OWN_EXIT_CAP_MAX_SECONDS);
    const t0 = W.clock();
    let leavesBy = 0;
    const run = A.wal.withdraw({ address: own, amountLamports: PAY, forceHeld: force(held.id), confirmExactExit: true, pollMs: 20, waitLandingMs: 30_000, onHold: (h) => { leavesBy = h.leavesBy; } });
    let out: unknown = null;
    void run.then((r) => { out = r; }, (x) => { out = x; });
    await tick();
    expect(out).toBeNull();
    expect(leavesBy - t0).toBeGreaterThanOrEqual(OWN_EXIT_CAP_MIN_SECONDS);
    expect(leavesBy - t0).toBeLessThanOrEqual(OWN_EXIT_CAP_MAX_SECONDS);
    expect(relays(W, before)).toHaveLength(0);
    W.setClock(leavesBy);
    // the time limit of that click is over, and it is the forced withdrawal's alone: a plan of the same withdrawal made
    // now WITHOUT the confirmation (the screen planning again) is held by the hold, not let go by the limit
    const unforced = A.wal.planPayment({ to: { kind: 'address', address: own }, amountLamports: PAY });
    expect(unforced.guard.verdict).toBe('hold');
    expect(unforced.guard.hold?.state).toBe('held');
    expect(unforced.guard.capped).toBeUndefined();
    expect(unforced.guard.forced).toBeUndefined();
    expect(unforced.guard.waitSeconds).toBeNull();
    const r = await run;
    expect(r.slot).toBeGreaterThan(0n);
    expect(A.events.filter((x) => x.kind === 'holdForced')).toHaveLength(1);
    const log = JSON.parse(new TextDecoder().decode((await A.storage.get('wallet:hold-log'))!)) as { planId: string }[];
    expect(log).toHaveLength(1);
  }, 600_000);
});
