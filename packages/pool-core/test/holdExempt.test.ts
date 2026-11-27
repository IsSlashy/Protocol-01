/**
 * D60 (founder 2026-11-27, part 5 of the hold lane): a withdrawal to the wallet that made the deposit is exempt from
 * the hold on money just added, and leaves under the exit guard (its 8 to 12 minute limit) as before D50. The chain
 * shows that wallet on the deposit and on the withdrawal whatever the time between the two, so the hold would cost
 * days and hide nothing.
 *
 * Built narrowly, and this file is the adversary of that narrowness. Exempt ONLY when every deposit of the user in its
 * hold, or on its way, was made by the destination itself:
 *  - two deposits from two wallets, a withdrawal to one of them: held;
 *  - the connected wallet as such: held (what counts is the graph, not the class);
 *  - the funder of the deposit wallet: held, whether the record and the mirror both name it or the funders could not
 *    be read. The funder half of D60 is NOT built: a receiver can make itself the first funder of a wallet nobody
 *    funded yet (test/mirrorFunder.test.ts, "a transfer sent first to an address nobody funded yet");
 *  - an address merely paid before: held (test/holdPaidBefore.test.ts, the H1 of the first review);
 *  - a payment to a request or by a link: held, whoever made the request: the wallet cannot know where it goes;
 *  - a v1 note being moved in, a deposit the record and the chain do not agree on: held;
 *  - a device restored from the words: the same exemption, from the chain's data alone;
 *  - a deposit made by another wallet while an exempt withdrawal waits for the exit guard, or after its proof
 *    started: held again, nothing handed over.
 * Real proofs, the simulated pool of the e2e suite, real constants.
 */
import { describe, expect, it } from 'vitest';
import type { PublicKey } from '@solana/web3.js';
import { HOLD_FORCE_ACK, HOLD_SPREAD_SECONDS, OWN_EXIT_CAP_MAX_SECONDS, OWN_EXIT_CAP_MIN_SECONDS } from '../src/constants.js';
import { GuardHoldError, HoldForceError } from '../src/wallet.js';
import { fakeV1Prover } from './v1fake.js';
import { crowd, fresh, world } from './world.js';

const SOL = 1_000_000_000n;
const PAY = 300_000_000n;
type W = ReturnType<typeof world>;
type M = ReturnType<W['mk']>;

const relays = (W: W, from = 0) => W.requests.slice(from).filter((r) => r.body && r.url.includes('/api/v2/relay'));
const tick = (ms = 150) => new Promise((r) => setTimeout(r, ms));
const force = (planId: string) => ({ ack: HOLD_FORCE_ACK, planId, reason: 'the user confirmed the dialog' });
const guardOf = (m: M, to: string, amount = PAY) => m.wal.planPayment({ to: { kind: 'address', address: to }, amountLamports: amount }).guard;
/** the hold of a withdrawal to the wallet that made every deposit in its hold: nothing of the user's is in play for it */
const NOTHING_HELD = { state: 'ready', others: 40, of: 40, held: 0, afterRequest: false };

async function rowAndSync(W: W, ...ws: M[]) {
  W.sim.endEpoch();
  W.setClock(W.sim.unixTs + 400);
  for (const w of ws) await w.wal.sync();
}

/** a deposit (1 SOL unless `door`) signed by `dep`, not yet in a row; `payer`: the fee payer the chain shows, when it is not `dep` */
async function send(W: W, A: M, dep: PublicKey, o: { funders?: string[] | 'unreadable'; firstFunder?: PublicKey; payer?: PublicKey; door?: bigint } = {}) {
  await A.wal.deposit(o.door ?? SOL, {
    address: dep.toBase58(),
    sendDeposit: async (door, x) => W.sim.deposit((o.payer ?? dep).toBytes(), door, x, o.firstFunder?.toBytes()),
    ...(o.funders ? { funders: async () => { if (o.funders === 'unreadable') throw new Error('rpc down'); return o.funders as string[]; } } : {}),
  });
}

/** the same, and one row holds it */
async function add(W: W, A: M, dep = fresh(), o: Parameters<typeof send>[3] = {}) {
  await send(W, A, dep, o);
  await rowAndSync(W, A);
  return dep.toBase58();
}

/** through the hold of everything deposited so far: 40 others and 7 days on the chain's clock */
async function through(W: W, A: M) {
  crowd(W.sim, 40);
  W.sim.unixTs += HOLD_SPREAD_SECONDS;
  await rowAndSync(W, A);
}

describe('D60: a withdrawal to the wallet that made the deposit is exempt from the hold, and nothing else is', () => {
  it('to the deposit wallet: not held by the hold, it waits for the exit guard 8 to 12 minutes and leaves, unforced; the connected wallet and a stranger stay held', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const dep = await add(W, A);
    const connected = fresh().toBase58();
    A.wal.connect(connected);
    const before = W.requests.length;
    const plan = A.wal.planPayment({ to: { kind: 'address', address: dep }, amountLamports: PAY });
    expect(plan.guard.holdExempt).toBe('deposit-wallet');
    expect(plan.guard.hold).toEqual(NOTHING_HELD);
    expect(plan.guard.reasons.some((r) => r.code === 'fresh-money' || r.code === 'after-request')).toBe(false);
    // the exit guard decides, as before D50: held by it, with a wait of at most its time limit
    expect(plan.guard.ownExit).toBe('own');
    expect(plan.guard.verdict).toBe('hold');
    expect(plan.guard.exitHeld).toBeUndefined();
    expect(plan.guard.forced).toBeUndefined();
    expect(plan.guard.waitSeconds!).toBeLessThanOrEqual(OWN_EXIT_CAP_MAX_SECONDS);
    expect(plan.selfLink).toEqual({ kind: 'own-deposit-wallet', address: dep });
    // the balance itself is held, and so is every other way out at the same moment: the connected wallet as such is
    // no class of its own for the hold, and a stranger is a payment
    expect(A.wal.moneyHold().state).toBe('held');
    for (const to of [connected, fresh().toBase58()]) {
      const g = guardOf(A, to);
      expect(g.holdExempt).toBeUndefined();
      expect(g.hold).toMatchObject({ state: 'held', held: 1 });
      expect(g.verdict).toBe('hold');
      expect(g.waitSeconds).toBeNull();
      await expect(A.wal.withdraw({ address: to, amountLamports: PAY, confirmSelfLink: true, confirmExactExit: true, pollMs: 20 })).rejects.toBeInstanceOf(GuardHoldError);
    }
    // an exempt withdrawal was never shown as held: the forced send's confirmation is refused for it
    await expect(A.wal.withdraw({ address: dep, amountLamports: PAY, forceHeld: force(plan.id), pollMs: 20 })).rejects.toBeInstanceOf(HoldForceError);
    expect(relays(W, before)).toHaveLength(0);
    // the withdrawal: nothing proved or handed over before the time limit drawn at the click, then it leaves
    const t0 = W.clock();
    let leavesBy = 0;
    const run = A.wal.withdraw({ address: dep, amountLamports: PAY, confirmSelfLink: true, confirmExactExit: true, pollMs: 20, waitLandingMs: 30_000, onHold: (h) => { leavesBy = h.leavesBy; } });
    let out: unknown = null;
    void run.then((r) => { out = r; }, (x) => { out = x; });
    await tick(300);
    expect(out).toBeNull();
    expect(leavesBy - t0).toBeGreaterThanOrEqual(OWN_EXIT_CAP_MIN_SECONDS);
    expect(leavesBy - t0).toBeLessThanOrEqual(OWN_EXIT_CAP_MAX_SECONDS);
    expect(relays(W, before)).toHaveLength(0);
    expect(A.events.some((e) => e.kind === 'proofStarted')).toBe(false);
    W.setClock(leavesBy);
    const r = await run;
    expect(r.slot).toBeGreaterThan(0n);
    expect(relays(W, before).length).toBeGreaterThan(0);
    // not a forced send: nothing in the device's record of forced sends, no event
    expect(A.events.some((e) => e.kind === 'holdForced')).toBe(false);
    expect(JSON.parse(new TextDecoder().decode((await A.storage.get('wallet:hold-log'))!))).toEqual([]);
  }, 600_000);

  it('two deposits from two wallets, both in their hold: a withdrawal to either wallet is held; with the first past its hold, only the wallet of the one still held is exempt', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    // (0.1 SOL each and a withdrawal of 0.05 SOL: four deposits in this test, under the vault's limit of money not
    // yet backed up)
    const half = { door: SOL / 10n };
    const guardOf = (m: M, to: string) => m.wal.planPayment({ to: { kind: 'address', address: to }, amountLamports: 50_000_000n }).guard;
    const d1 = await add(W, A, fresh(), half);
    const d2 = await add(W, A, fresh(), half);
    const before = W.requests.length;
    for (const to of [d1, d2]) {
      const g = guardOf(A, to);
      expect(g.holdExempt).toBeUndefined();
      // one deposit is tied to the destination, the other is not: the whole withdrawal is held, and the hold shown is
      // the whole balance's (both deposits), as for any payment
      expect(g.hold).toMatchObject({ state: 'held', held: 2 });
      expect(g.hold).toEqual(guardOf(A, fresh().toBase58()).hold);
      expect(g.verdict).toBe('hold');
      expect(g.waitSeconds).toBeNull();
      expect(g.reasons.find((r) => r.code === 'fresh-money')?.blocking).toBe(true);
      await expect(A.wal.withdraw({ address: to, amountLamports: 50_000_000n, confirmSelfLink: true, confirmExactExit: true, pollMs: 20 })).rejects.toBeInstanceOf(GuardHoldError);
    }
    expect(guardOf(A, fresh().toBase58()).hold).toMatchObject({ state: 'held', held: 2 });
    expect(relays(W, before)).toHaveLength(0);
    // both through their hold, then a third deposit from a third wallet
    await through(W, A);
    expect(guardOf(A, d1).hold?.state).toBe('ready');
    expect(guardOf(A, d1).holdExempt).toBeUndefined();
    const k3 = fresh();
    const d3 = await add(W, A, k3, half);
    expect(guardOf(A, d3)).toMatchObject({ holdExempt: 'deposit-wallet', hold: { state: 'ready', held: 0 }, verdict: 'hold' });
    for (const to of [d1, d2]) {
      const g = guardOf(A, to);
      expect(g.holdExempt).toBeUndefined();
      expect(g.hold).toMatchObject({ state: 'held', held: 1 });
    }
    // a second deposit of that third wallet on its way (signed, in no row yet) is tied to it as well; to anyone else
    // it is one more deposit that holds
    W.sim.unixTs += 2 * 3_600;
    W.setClock(W.sim.unixTs + 400);
    await send(W, A, k3, half);
    expect(guardOf(A, d3)).toMatchObject({ holdExempt: 'deposit-wallet', hold: { state: 'ready', held: 0 } });
    expect(guardOf(A, d1).hold).toMatchObject({ state: 'held', held: 2 });
    expect(guardOf(A, fresh().toBase58()).hold).toMatchObject({ state: 'held', held: 2 });
    expect(relays(W, before)).toHaveLength(0);
  }, 600_000);

  it('the funder of the deposit wallet is not exempt: named by the record and by the mirror, or unreadable, a payout to it is held', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const funder = fresh();
    const dep = await add(W, A, fresh(), { funders: [funder.toBase58()], firstFunder: funder });
    const before = W.requests.length;
    const plan = A.wal.planPayment({ to: { kind: 'address', address: funder.toBase58() }, amountLamports: PAY });
    // both reads name it: the self-link warning and the own class as before, and the hold all the same
    expect(plan.selfLink).toEqual({ kind: 'funder', address: funder.toBase58() });
    expect(plan.guard.ownExit).toBe('linked');
    expect(plan.guard.holdExempt).toBeUndefined();
    expect(plan.guard.hold).toMatchObject({ state: 'held', held: 1 });
    expect(plan.guard.verdict).toBe('hold');
    expect(plan.guard.waitSeconds).toBeNull();
    await expect(A.wal.withdraw({ address: funder.toBase58(), amountLamports: PAY, confirmSelfLink: true, confirmExactExit: true, pollMs: 20 })).rejects.toBeInstanceOf(GuardHoldError);
    // while the deposit wallet itself is exempt
    expect(guardOf(A, dep).holdExempt).toBe('deposit-wallet');
    expect(relays(W, before)).toHaveLength(0);

    // funders that could not be read: the mirror's first funder, and any other address, are held
    const B = W.mk();
    await B.wal.create();
    const f2 = fresh();
    const dep2 = await add(W, B, fresh(), { funders: 'unreadable', firstFunder: f2 });
    const toFunder = B.wal.planPayment({ to: { kind: 'address', address: f2.toBase58() }, amountLamports: PAY });
    expect(toFunder.guard.holdExempt).toBeUndefined();
    expect(toFunder.guard.hold?.state).toBe('held');
    const other = B.wal.planPayment({ to: { kind: 'address', address: fresh().toBase58() }, amountLamports: PAY });
    expect(other.selfLink?.kind).toBe('funders-unknown');
    expect(other.guard.holdExempt).toBeUndefined();
    expect(other.guard.hold?.state).toBe('held');
    expect(guardOf(B, dep2).holdExempt).toBe('deposit-wallet');
  }, 600_000);

  it('a payment to a request, or by a link, is held whoever made the request: the wallet cannot know where it goes', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const dep = await add(W, A);
    // the receiver's balance belongs to the owner of the deposit wallet (it is connected to it): the payer cannot tell
    const B = W.mk();
    await B.wal.create();
    B.wal.connect(dep);
    const req = await B.wal.createRequest({ amountLamports: PAY });
    const before = W.requests.length;
    const toRequest = A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: PAY });
    expect(toRequest.guard.holdExempt).toBeUndefined();
    expect(toRequest.guard.hold?.state).toBe('held');
    expect(toRequest.guard.verdict).toBe('hold');
    await expect(A.wal.prepare(toRequest)).rejects.toBeInstanceOf(GuardHoldError);
    const byLink = A.wal.planPayment({ to: { kind: 'claim' }, amountLamports: PAY });
    expect(byLink.guard.holdExempt).toBeUndefined();
    expect(byLink.guard.hold?.state).toBe('held');
    expect(byLink.guard.verdict).toBe('hold');
    await expect(A.wal.prepare(byLink)).rejects.toBeInstanceOf(GuardHoldError);
    expect(relays(W, before)).toHaveLength(0);
    expect(A.events.some((e) => e.kind === 'proofStarted')).toBe(false);
  }, 600_000);

  it('a v1 note being moved in, or a deposit whose wallet the record and the chain do not agree on, is tied to no wallet: held', async () => {
    const W = world();
    const v1 = [{ id: 'v1-a', lamports: SOL }];
    const A = W.mk({ v1Notes: () => v1, v1Prover: fakeV1Prover(() => v1), wrapRelayer: (r) => ({ ...r, migrate: async () => new Uint8Array(0), sweep: async () => new Uint8Array(0) }) });
    await A.wal.create();
    const dep = await add(W, A);
    expect(guardOf(A, dep).holdExempt).toBe('deposit-wallet');
    // the move is handed over: on its way, made by no wallet of the user
    await A.wal.migrate('v1-a', { residualShown: true });
    const g = guardOf(A, dep);
    expect(g.holdExempt).toBeUndefined();
    expect(g.hold).toMatchObject({ state: 'held', held: 2 });
    expect(g.verdict).toBe('hold');
    expect(g.waitSeconds).toBeNull();

    // the record says wallet X signed, the chain shows another fee payer: neither is exempt
    const C = W.mk();
    await C.wal.create();
    const x = fresh();
    const y = fresh();
    await send(W, C, x, { payer: y });
    await rowAndSync(W, C);
    // (the chain's payer is even the connected wallet, a payout of the own class: still not tied, the record says x)
    C.wal.connect(y.toBase58());
    for (const to of [x.toBase58(), y.toBase58()]) {
      const gc = guardOf(C, to);
      expect(gc.holdExempt).toBeUndefined();
      expect(gc.hold).toMatchObject({ state: 'held', held: 1 });
    }
  }, 600_000);

  it('tied by the chain alone to a wallet that is not of the own class: held. The exemption never applies outside the exit guard (mutant P07 of part 5)', async () => {
    // A state in which the chain ties a deposit to a wallet the user's record does not name: the device marked its
    // deposit as never sent (the signer said so), yet it landed, and from another fee payer than the address the
    // record holds. The deposit is found again by its leaf, so the only wallet known for it is the chain's payer.
    // That payer is no deposit wallet of the record, not the connected wallet, not paid before: a payout to it is a
    // payment to someone else, which leaves at once when nothing holds it. Exempt from the hold, it would leave
    // minutes after the deposit with no exit guard at all. The rule is exempt only inside the own class: it is held.
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const x = fresh();
    const y = fresh();
    await expect(
      A.wal.deposit(SOL, { address: x.toBase58(), sendDeposit: async (door, X) => { W.sim.deposit(y.toBytes(), door, X); throw Object.assign(new Error('the wallet said it sent nothing'), { depositNotSent: true }); } }),
    ).rejects.toThrow(/sent nothing/);
    await rowAndSync(W, A);
    expect(A.wal.vault().all().find((e) => e.type === 'deposit')!.data.notSentAt).toBeDefined();
    // the money is there (the deposit landed) and it is held like any money just added
    const stranger = A.wal.planPayment({ to: { kind: 'address', address: fresh().toBase58() }, amountLamports: PAY });
    expect(stranger.route.route).toBe('v2');
    expect(stranger.guard.hold).toMatchObject({ state: 'held', held: 1 });
    const toPayer = A.wal.planPayment({ to: { kind: 'address', address: y.toBase58() }, amountLamports: PAY });
    expect(toPayer.guard.ownExit).toBeUndefined();
    expect(toPayer.guard.holdExempt).toBeUndefined();
    expect(toPayer.guard.hold).toMatchObject({ state: 'held', held: 1 });
    expect(toPayer.guard.verdict).toBe('hold');
    await expect(A.wal.prepare(toPayer)).rejects.toBeInstanceOf(GuardHoldError);
    // the address the record names is of the own class, and the chain does not tie the deposit to it: held as well
    const toRecord = guardOf(A, x.toBase58());
    expect(toRecord.ownExit).toBe('own');
    expect(toRecord.holdExempt).toBeUndefined();
    expect(toRecord.hold).toMatchObject({ state: 'held', held: 1 });
  }, 600_000);

  it('a device restored from the words: the same exemption for the deposit wallet the chain shows, and for nothing else', async () => {
    const W = world();
    const A = W.mk();
    const A2 = W.mk();
    const { words } = await A.wal.create({ mode: 'recoverable' });
    const dep = await add(W, A);
    await A2.wal.restore({ words, mode: 'recoverable' });
    await A2.wal.sync();
    expect(A2.wal.vault().all().some((v) => v.type === 'deposit')).toBe(false);
    const g = guardOf(A, dep);
    const g2 = guardOf(A2, dep);
    expect(g.holdExempt).toBe('deposit-wallet');
    expect(g2.holdExempt).toBe('deposit-wallet');
    expect(g2.hold).toEqual(NOTHING_HELD);
    expect(g2.hold).toEqual(g.hold);
    expect(g2.verdict).toBe('hold');
    expect(g2.ownExit).toBe('own');
    // every other address: the funders of a deposit found again from the words are unknown, and the hold holds
    const other = A2.wal.planPayment({ to: { kind: 'address', address: fresh().toBase58() }, amountLamports: PAY });
    expect(other.selfLink?.kind).toBe('funders-unknown');
    expect(other.guard.holdExempt).toBeUndefined();
    expect(other.guard.hold).toMatchObject({ state: 'held', held: 1 });
    expect(A2.wal.moneyHold().state).toBe('held');
  }, 600_000);

  it('a deposit made by another wallet while an exempt withdrawal waits for the exit guard stops it, also at its time limit: held again, nothing handed over', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const dep = await add(W, A);
    const before = W.requests.length;
    let leavesBy = 0;
    const run = A.wal.withdraw({ address: dep, amountLamports: PAY, confirmSelfLink: true, confirmExactExit: true, pollMs: 20, waitLandingMs: 30_000, onHold: (h) => { leavesBy = h.leavesBy; } });
    let out: unknown = null;
    void run.then((r) => { out = r; }, (x) => { out = x; });
    await tick(300);
    expect(out).toBeNull();
    expect(leavesBy).toBeGreaterThan(0);
    await send(W, A, fresh());
    W.setClock(leavesBy + 5);
    const r = await run.then((v) => v, (y: unknown) => y);
    expect(r).toBeInstanceOf(GuardHoldError);
    expect((r as GuardHoldError).verdict.holdExempt).toBeUndefined();
    expect((r as GuardHoldError).verdict.hold).toMatchObject({ state: 'held', held: 2 });
    expect((r as GuardHoldError).verdict.capped).toBeUndefined();
    expect(relays(W, before)).toHaveLength(0);
    expect(A.events.some((e) => e.kind === 'proofStarted')).toBe(false);
  }, 600_000);

  it('the same once its proof has started: a deposit of another wallet sent before the hand-over is seen by the re-check, and nothing is handed over', async () => {
    const W = world();
    let armed = false;
    let other: (() => Promise<void>) | null = null;
    // the relayer's key is asked for when the proof is about to start, after the plan passed the guard: the deposit
    // is made at that very moment
    const A = W.mk({ wrapRelayer: (r) => ({ ...r, submitter: async () => { if (armed && other) { armed = false; await other(); } return r.submitter(); } }) });
    await A.wal.create();
    const dep = await add(W, A);
    other = () => send(W, A, fresh());
    const before = W.requests.length;
    let leavesBy = 0;
    const run = A.wal.withdraw({ address: dep, amountLamports: PAY, confirmSelfLink: true, confirmExactExit: true, pollMs: 20, waitLandingMs: 30_000, onHold: (h) => { leavesBy = h.leavesBy; } });
    let out: unknown = null;
    void run.then((r) => { out = r; }, (x) => { out = x; });
    await tick(300);
    expect(out).toBeNull();
    armed = true;
    W.setClock(leavesBy);
    const r = await run.then((v) => v, (y: unknown) => y);
    expect(armed).toBe(false);
    expect(r).toBeInstanceOf(GuardHoldError);
    expect((r as GuardHoldError).verdict.hold?.state).toBe('held');
    expect((r as GuardHoldError).verdict.holdExempt).toBeUndefined();
    expect(A.events.filter((e) => e.kind === 'proofStarted')).toHaveLength(1);
    expect(relays(W, before)).toHaveLength(0);
  }, 600_000);
});
