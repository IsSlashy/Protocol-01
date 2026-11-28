/**
 * The hold on money just added, in the wallet (finding F12; founder D39 to D45 of 2026-11-10): a payment made while a
 * deposit of the user is in its hold does not leave; it leaves once the secret count and the secret time are both
 * there at the row the proof names; the forced send needs the exact sentence, the plan's id and a reason, is recorded
 * on the device only and looks like any other send to the relayer; the request rule; the user's own withdrawal is
 * under the same hold (D50 of 2026-11-19). Real proofs, the simulated pool and relayer of the e2e suite (test/world.ts), the real constants.
 */
import { describe, expect, it } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import { HOLD_FORCE_ACK, HOLD_SPREAD_SECONDS, HOLD_UNLANDED_SECONDS, OWN_EXIT_CAP_MAX_SECONDS, OWN_EXIT_CAP_MIN_SECONDS } from '../src/constants.js';
import { holdDraw, ownExitDraw } from '../src/hold.js';
import { holdKey, msFromWords } from '../src/keys.js';
import { fromHex } from '../src/felt.js';
import { GuardHoldError, HoldForceError } from '../src/wallet.js';
import { decodeSubmission } from '../src/relayer/submission.js';
import { MemoryStore } from '../src/vault.js';
import { crowd, fresh, world } from './world.js';

const SOL = 1_000_000_000n;
const PAY = 300_000_000n;
type W = ReturnType<typeof world>;
type M = ReturnType<W['mk']>;

const signerOf = (W: W) => { const dep = fresh(); return { address: dep.toBase58(), sendDeposit: async (door: bigint, x: Uint8Array) => W.sim.deposit(dep.toBytes(), door, x) }; };
const relays = (W: W, from = 0) => W.requests.slice(from).filter((r) => r.body && r.url.includes('/api/v2/relay'));

/** close one epoch (a row that holds everything deposited so far), then sync `ws` with their clocks past it */
async function rowAndSync(W: W, ...ws: M[]) {
  W.sim.endEpoch();
  W.setClock(W.sim.unixTs + 400);
  for (const w of ws) await w.wal.sync();
}

/** a new wallet that deposited 1 SOL; one row holds the deposit. Returns the deposit's two secret draws and its time. */
async function added(W: W, A: M, mode: 'everlasting' | 'recoverable' = 'everlasting') {
  const { words } = await A.wal.create({ mode });
  await A.wal.deposit(SOL, signerOf(W));
  await rowAndSync(W, A);
  const e = A.wal.vault().all().find((v) => v.type === 'deposit')!;
  const x = fromHex(e.data.x);
  const ev = A.wal.replica.events.find((v) => v.kind === 'deposit' && Buffer.from(v.log.x).equals(Buffer.from(x)))!;
  const at = ev.kind === 'deposit' ? ev.meta.unixTs : 0;
  return { words, draw: holdDraw(holdKey(msFromWords(words)), x), at, ownCount: ownExitDraw(holdKey(msFromWords(words)), x) };
}

/** `n` other wallets add 0.5 SOL each, and the chain's clock moves to `unixTs` (never back) before the next row */
function others(W: W, n: number, unixTs?: number) {
  crowd(W.sim, n);
  if (unixTs !== undefined && unixTs > W.sim.unixTs) W.sim.unixTs = unixTs;
}

/** through its hold: 40 others after it and the chain's clock 7 days past it */
async function through(W: W, A: M, at: number) {
  others(W, 40, at + HOLD_SPREAD_SECONDS);
  await rowAndSync(W, A);
}

const made = new WeakSet<object>();
/** a request of `amount` from B (a new wallet the first time) */
async function requestOf(B: M, amount = PAY) {
  if (!made.has(B)) { await B.wal.create(); made.add(B); }
  return (await B.wal.createRequest({ amountLamports: amount })).text;
}

const HELD = { state: 'held', of: 40, afterRequest: false };
/** the device's record of forced sends: a row that exists from the first open, padded to one fixed length */
async function holdLog(storage: { get(k: string): Promise<Uint8Array | undefined> }) {
  const b = (await storage.get('wallet:hold-log'))!;
  expect(b.length).toBe(65_536);
  return JSON.parse(new TextDecoder().decode(b)) as unknown[];
}

describe('the hold in the wallet: a payment from money just added does not leave', () => {
  it('held right after the deposit: the plan says so with the public count only, nothing is proved or handed over', async () => {
    const W = world();
    const A = W.mk();
    const B = W.mk();
    await added(W, A);
    const text = await requestOf(B);
    // an hour after the deposit and more: the request is not what holds it
    W.setClock(W.clock() + 7_200);
    const before = W.requests.length;
    const plan = A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY });
    expect(plan.route.route).toBe('v2');
    expect(plan.guard.verdict).toBe('hold');
    expect(plan.guard.hold).toEqual({ ...HELD, others: 0, held: 1 });
    expect(plan.guard.waitSeconds).toBeNull();
    expect(plan.guard.notice).toBeUndefined();
    const r = plan.guard.reasons.find((x) => x.code === 'fresh-money');
    expect(r?.blocking).toBe(true);
    await expect(A.wal.prepare(plan)).rejects.toBeInstanceOf(GuardHoldError);
    expect(relays(W, before)).toHaveLength(0);
    expect(A.events.some((e) => e.kind === 'proofStarted')).toBe(false);
    // the balance view says the same, with no payment at hand
    expect(A.wal.moneyHold({ amountLamports: PAY })).toEqual({ ...HELD, others: 0, held: 1 });
  }, 600_000);

  it('the count: with the time long over, k - 1 others still hold; the k-th releases, and the payment lands', async () => {
    const W = world();
    const A = W.mk();
    const B = W.mk();
    const { draw, at } = await added(W, A);
    const text = await requestOf(B);
    others(W, draw.k - 1, at + 3 * HOLD_SPREAD_SECONDS);
    await rowAndSync(W, A);
    let plan = A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY });
    expect(plan.guard.verdict).toBe('hold');
    // (D59: three ranges after the deposit the money is old, and the view says so: what is missing is the count)
    expect(plan.guard.hold).toEqual({ ...HELD, others: draw.k - 1, held: 1, oldMoney: true });
    others(W, 1);
    await rowAndSync(W, A);
    plan = A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY });
    expect(plan.guard.hold).toEqual({ state: 'ready', others: draw.k, of: 40, held: 0, afterRequest: false });
    expect(plan.guard.verdict).toBe('send');
    const r = await A.wal.send(await A.wal.prepare(plan), { waitLandingMs: 30_000 });
    expect(r.slot).toBeGreaterThan(0n);
  }, 600_000);

  it('the time: with 40 others in, a row one second before the secret time still holds; a row past it releases', async () => {
    const W = world();
    const A = W.mk();
    const B = W.mk();
    const { draw, at } = await added(W, A);
    const text = await requestOf(B);
    // the row's own time decides, not the device's clock (which runs 400 s ahead of the row here)
    others(W, 40, at + draw.waitSeconds - 1);
    const early = W.sim.unixTs === at + draw.waitSeconds - 1;
    await rowAndSync(W, A);
    let plan = A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY });
    if (early) {
      expect(plan.guard.verdict).toBe('hold');
      expect(plan.guard.hold).toEqual({ ...HELD, others: 40, held: 1 });
    }
    await rowAndSync(W, A);
    plan = A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY });
    expect(plan.guard.hold?.state).toBe('ready');
    expect(plan.guard.verdict).toBe('send');
    // a draw under a minute cannot be tested from below in this pool (its rows are 300 s apart): say so if it happens
    expect(early || draw.waitSeconds < 400).toBe(true);
  }, 600_000);

  it('nothing the wallet says while it holds carries a draw: the plan, the events and the view are those of any held wallet', async () => {
    const W = world();
    const A = W.mk();
    const B = W.mk();
    const { at } = await added(W, A);
    const text = await requestOf(B);
    others(W, 5, at + 3_600);
    await rowAndSync(W, A);
    const plan = A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY });
    expect(plan.guard.verdict).toBe('hold');
    expect(Object.keys(plan.guard.hold!).sort()).toEqual(['afterRequest', 'held', 'of', 'others', 'state']);
    await expect(A.wal.prepare(plan)).rejects.toBeInstanceOf(GuardHoldError);
    const d = A.events.filter((e) => e.kind === 'guardDecision').at(-1)!;
    expect(d.kind === 'guardDecision' && d.verdict).toBe('hold');
    expect(d.kind === 'guardDecision' && d.waitSeconds).toBeNull();
    const fm = d.kind === 'guardDecision' ? d.reasons.find((x) => x.code === 'fresh-money') : undefined;
    // (security review L3: the reason kept in the device's flow record carries no count)
    expect(fm).toEqual({ code: 'fresh-money', blocking: true, crowd: undefined, detail: 'money added to this balance is still held' });
    expect(JSON.stringify(A.events.filter((e) => e.kind === 'guardDecision' || e.kind === 'guardHold'))).not.toMatch(/of 40/);
    const h = A.events.filter((e) => e.kind === 'guardHold').at(-1)!;
    expect(h.kind === 'guardHold' && h.waitSeconds).toBeNull();
  }, 600_000);

  it('the hold is on the balance: older money that is through its hold does not pay while a newer deposit is in its hold', async () => {
    const W = world();
    const A = W.mk();
    const B = W.mk();
    const { at } = await added(W, A);
    const text = await requestOf(B);
    await through(W, A, at);
    expect(A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY }).guard.verdict).toBe('send');
    // a second deposit: sent, not on chain as far as the wallet has synced. A link payment (no request, so the
    // request rule is not what holds it) that the first note alone could pay is held
    W.setClock(W.clock() + 3_700);
    await A.wal.deposit(SOL, signerOf(W));
    const link = () => A.wal.planPayment({ to: { kind: 'claim' }, amountLamports: PAY });
    let plan = link();
    expect(plan.guard.verdict).toBe('hold');
    expect(plan.guard.hold).toEqual({ ...HELD, others: 0, held: 1 });
    // on chain and synced: held by its own count and time
    await rowAndSync(W, A);
    plan = link();
    expect(plan.guard.verdict).toBe('hold');
    expect(plan.guard.hold).toEqual({ ...HELD, others: 0, held: 1 });
    // (the request seen before that deposit is held by the request rule as well)
    expect(A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY }).guard.hold).toEqual({ state: 'held', others: 0, of: 40, held: 1, afterRequest: true });
    const second = A.wal.replica.events.filter((v) => v.kind === 'deposit').at(-1)!;
    await through(W, A, second.kind === 'deposit' ? second.meta.unixTs : 0);
    plan = link();
    expect(plan.guard.verdict).toBe('send');
    expect(plan.guard.hold?.state).toBe('ready');
  }, 600_000);

  it('a deposit made between the plan and the click holds the payment at the re-check: nothing is handed over', async () => {
    const W = world();
    const A = W.mk();
    const B = W.mk();
    const { at } = await added(W, A);
    const text = await requestOf(B);
    await through(W, A, at);
    const plan = A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY });
    const pp = await A.wal.prepare(plan);
    W.setClock(W.clock() + 3_700);
    await A.wal.deposit(SOL, signerOf(W));
    const before = W.requests.length;
    await expect(A.wal.send(pp, { waitLandingMs: 30_000 })).rejects.toBeInstanceOf(GuardHoldError);
    expect(relays(W, before)).toHaveLength(0);
  }, 600_000);

  it('a deposit that was sent and never landed stops holding once a synced row is 900 s past its sending and past the first row synced after it', async () => {
    const W = world();
    const A = W.mk();
    const B = W.mk();
    const { at } = await added(W, A);
    const text = await requestOf(B);
    await through(W, A, at);
    W.setClock(W.sim.unixTs + 3_700);
    const sentAt = W.clock();
    const dep = fresh();
    await A.wal.deposit(SOL, { address: dep.toBase58(), sendDeposit: async () => 'a-signature-that-never-lands' });
    expect(A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY }).guard.verdict).toBe('hold');
    W.sim.unixTs = sentAt + HOLD_UNLANDED_SECONDS - 1;
    await rowAndSync(W, A);
    expect(A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY }).guard.verdict).toBe('hold');
    // the first row synced after the sending is 899 s past it: 900 s count from that row too (review L2), so a row
    // 300 s later still holds, and one 900 s later lets go
    const first = W.sim.unixTs;
    await rowAndSync(W, A);
    expect(A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY }).guard.verdict).toBe('hold');
    W.sim.unixTs = first + HOLD_UNLANDED_SECONDS;
    await rowAndSync(W, A);
    expect(A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY }).guard.verdict).toBe('send');
  }, 600_000);

  it('every kind of payment to someone else is held: a link payment, a payout to another wallet; withdraw() says so at once', async () => {
    const W = world();
    const A = W.mk();
    await added(W, A);
    W.setClock(W.clock() + 7_200);
    const link = A.wal.planPayment({ to: { kind: 'claim' }, amountLamports: PAY });
    expect(link.guard.verdict).toBe('hold');
    expect(link.guard.hold?.state).toBe('held');
    const stranger = fresh().toBase58();
    const out = A.wal.planPayment({ to: { kind: 'address', address: stranger }, amountLamports: 200_000_000n });
    expect(out.guard.verdict).toBe('hold');
    expect(out.guard.reasons.some((x) => x.code === 'fresh-money' && x.blocking)).toBe(true);
    const before = W.requests.length;
    const t0 = Date.now();
    await expect(A.wal.withdraw({ address: stranger, amountLamports: 200_000_000n, pollMs: 20 })).rejects.toBeInstanceOf(GuardHoldError);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(relays(W, before)).toHaveLength(0);
  }, 60_000);

  it('D50: the user\'s own withdrawal of money just added is under the same hold as a payment: the same view at every row, no time limit releases it, and past the hold the exit guard alone decides, with its limit', async () => {
    // Part 5 (the review's section 7): no branch of this test depends on a draw. A balance is made again until its
    // deposit's draws are the case under test: a count above 1 (so that "one short of the count" exists), and an
    // own-withdrawal count above it (so that the exit guard still holds once the hold is over)
    let W = world();
    let A = W.mk();
    let got = await added(W, A);
    for (let i = 0; i < 400 && !(got.draw.k > 1 && got.ownCount > got.draw.k); i++) {
      W = world();
      A = W.mk();
      got = await added(W, A);
    }
    const { at, draw } = got;
    expect(draw.k).toBeGreaterThan(1);
    expect(got.ownCount).toBeGreaterThan(draw.k);
    const own = fresh().toBase58();
    A.wal.connect(own);
    const stranger = fresh().toBase58();
    const toOwn = () => A.wal.planPayment({ to: { kind: 'address', address: own }, amountLamports: PAY });
    const toOther = () => A.wal.planPayment({ to: { kind: 'address', address: stranger }, amountLamports: PAY });
    const before = W.requests.length;
    let p = toOwn();
    expect(p.guard.ownExit).toBe('own');
    expect(p.guard.verdict).toBe('hold');
    expect(p.guard.hold).toMatchObject({ ...HELD, held: 1, others: 0 });
    expect(p.guard.hold).toEqual(toOther().guard.hold);
    expect(p.guard.waitSeconds).toBeNull();
    expect(p.guard.capped).toBeUndefined();
    expect(p.guard.reasons.find((x) => x.code === 'fresh-money')?.blocking).toBe(true);
    // the withdrawal's own route refuses at once, and still does once the longest time limit has passed since
    await expect(A.wal.withdraw({ address: own, amountLamports: PAY, confirmExactExit: true, pollMs: 20 })).rejects.toBeInstanceOf(GuardHoldError);
    W.setClock(W.clock() + OWN_EXIT_CAP_MAX_SECONDS + 60);
    await expect(A.wal.withdraw({ address: own, amountLamports: PAY, confirmExactExit: true, pollMs: 20 })).rejects.toBeInstanceOf(GuardHoldError);
    p = toOwn();
    expect(p.guard.verdict).toBe('hold');
    expect(p.guard.capped).toBeUndefined();
    await expect(A.wal.prepare(p, { confirmExactExit: true })).rejects.toBeInstanceOf(GuardHoldError);
    expect(relays(W, before)).toHaveLength(0);
    expect(A.events.some((e) => e.kind === 'proofStarted')).toBe(false);
    // one other short of the secret count, the secret time long past: still held, and the same view as the payment
    {
      others(W, draw.k - 1, at + HOLD_SPREAD_SECONDS);
      await rowAndSync(W, A);
      p = toOwn();
      expect(p.guard.hold).toMatchObject({ ...HELD, held: 1, others: draw.k - 1 });
      expect(p.guard.hold).toEqual(toOther().guard.hold);
      expect(p.guard.verdict).toBe('hold');
      expect(p.guard.waitSeconds).toBeNull();
    }
    // the k-th other: the hold is over for the withdrawal at the row it is over for the payment
    others(W, 1, at + HOLD_SPREAD_SECONDS);
    await rowAndSync(W, A);
    p = toOwn();
    expect(p.guard.hold?.state).toBe('ready');
    expect(toOther().guard.hold?.state).toBe('ready');
    expect(toOther().guard.verdict).toBe('send');
    expect(p.guard.ownExit).toBe('own');
    expect(p.guard.reasons.some((x) => x.code === 'fresh-money' || x.code === 'after-request')).toBe(false);
    // what is left is the exit guard of money past its hold (point 84): held by it, the withdrawal waits at most the
    // 8 to 12 minute limit from the click, then leaves; not held, it leaves at once. Never a forced send.
    // (the balance was chosen so that the exit guard holds here: its own count is above the hold's)
    expect(p.guard.verdict).toBe('hold');
    expect(p.guard.waitSeconds!).toBeLessThanOrEqual(OWN_EXIT_CAP_MAX_SECONDS);
    const t0 = W.clock();
    let leavesBy = 0;
    const run = A.wal.withdraw({ address: own, amountLamports: PAY, confirmExactExit: true, pollMs: 20, waitLandingMs: 30_000, onHold: (h) => { leavesBy = h.leavesBy; } });
    {
      let out: unknown = null;
      void run.then((r) => { out = r; }, (x) => { out = x; });
      await new Promise((r) => setTimeout(r, 150));
      expect(out).toBeNull();
      expect(leavesBy - t0).toBeGreaterThanOrEqual(OWN_EXIT_CAP_MIN_SECONDS);
      expect(leavesBy - t0).toBeLessThanOrEqual(OWN_EXIT_CAP_MAX_SECONDS);
      expect(relays(W, before)).toHaveLength(0);
      W.setClock(leavesBy);
    }
    const r = await run;
    expect(r.slot).toBeGreaterThan(0n);
    expect(relays(W, before).length).toBeGreaterThan(0);
    expect(A.events.some((e) => e.kind === 'holdForced')).toBe(false);
  }, 900_000);

  it('a wallet that only received money has no deposit to hold it: it pays at once', async () => {
    const W = world();
    const A = W.mk();
    const B = W.mk();
    const C = W.mk();
    const { at } = await added(W, A);
    const text = await requestOf(B);
    await through(W, A, at);
    await A.wal.send(await A.wal.prepare(A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY })), { waitLandingMs: 30_000 });
    await rowAndSync(W, B);
    await rowAndSync(W, B);
    const toC = await requestOf(C, 100_000_000n);
    const plan = B.wal.planPayment({ to: { kind: 'request', text: toC }, amountLamports: 100_000_000n });
    expect(plan.guard.hold).toEqual({ state: 'ready', others: 40, of: 40, held: 0, afterRequest: false });
    expect(plan.guard.verdict).toBe('send');
  }, 600_000);

  it('the same words on another device hold and release at the same rows', async () => {
    const W = world();
    const A = W.mk();
    const A2 = W.mk();
    const B = W.mk();
    const { words, draw, at } = await added(W, A, 'recoverable');
    const text = await requestOf(B);
    await A2.wal.restore({ words, mode: 'recoverable' });
    const state = (m: M) => m.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY }).guard.hold;
    others(W, draw.k - 1, at + 3 * HOLD_SPREAD_SECONDS);
    await rowAndSync(W, A, A2);
    expect(state(A)).toEqual({ ...HELD, others: draw.k - 1, held: 1, oldMoney: true });
    expect(state(A2)).toEqual(state(A));
    others(W, 1);
    await rowAndSync(W, A, A2);
    expect(state(A)?.state).toBe('ready');
    expect(state(A2)).toEqual(state(A));
  }, 600_000);
});

describe('the forced send (D39): explicit, recorded on the device only, like any other send to the relayer', () => {
  const force = (planId: string) => ({ ack: HOLD_FORCE_ACK, planId, reason: 'the user confirmed the dialog' });

  it('refused without the exact sentence, the id of this plan and a reason; nothing is proved or handed over', async () => {
    const W = world();
    const A = W.mk();
    const B = W.mk();
    await added(W, A);
    const text = await requestOf(B);
    W.setClock(W.clock() + 7_200);
    const plan = A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY });
    const before = W.requests.length;
    const bad: unknown[] = [
      true, {}, { ack: true, planId: plan.id, reason: 'x' }, { ack: 'yes', planId: plan.id, reason: 'x' }, { ack: HOLD_FORCE_ACK.toUpperCase(), planId: plan.id, reason: 'x' },
      { ack: HOLD_FORCE_ACK, planId: 'pay:0000000000000000', reason: 'x' }, { ack: HOLD_FORCE_ACK, reason: 'x' }, { ack: HOLD_FORCE_ACK, planId: plan.id }, { ack: HOLD_FORCE_ACK, planId: plan.id, reason: '   ' },
      { ack: HOLD_FORCE_ACK, planId: plan.id, reason: 'x'.repeat(201) },
    ];
    for (const b of bad) {
      const e = await A.wal.prepare(plan, { forceHeld: b as never }).then(() => null, (x: unknown) => x);
      expect(e).toBeInstanceOf(HoldForceError);
      expect(e).toMatchObject({ code: 'force-ack', name: 'HoldForceError' });
    }
    // the other confirmations do not force it either
    await expect(A.wal.prepare(plan, { confirmSelfLink: true, confirmExactExit: true })).rejects.toBeInstanceOf(GuardHoldError);
    expect(relays(W, before)).toHaveLength(0);
    expect(A.events.some((e) => e.kind === 'proofStarted' || e.kind === 'holdForced')).toBe(false);
    expect(await holdLog(A.storage)).toEqual([]);
  }, 600_000);

  it('with them, a held move of the user\'s own money leaves and lands; the device keeps the fact and the reason, the plan says it was forced', async () => {
    const W = world();
    const A = W.mk();
    const B = W.mk();
    await added(W, A);
    const text = await requestOf(B);
    W.setClock(W.clock() + 7_200);
    // D64 (founder 2026-11-28): forced only for the user's own money; a move into another balance of the user (a
    // request it made, planned with ownRequest) is one. Until part 6 this test forced a payment to someone's request
    const plan = A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY, ownRequest: true });
    expect(plan.guard.verdict).toBe('hold');
    const pp = await A.wal.prepare(plan, { forceHeld: force(plan.id) });
    expect(pp.plan.guard.verdict).toBe('send');
    expect(pp.plan.guard.forced).toBe(true);
    expect(pp.plan.guard.notice).toBe(true);
    expect(pp.plan.guard.hold).toEqual({ ...HELD, others: 0, held: 1 });
    expect(pp.plan.guard.reasons.find((x) => x.code === 'fresh-money')?.blocking).toBe(false);
    const r = await A.wal.send(pp, { waitLandingMs: 30_000 });
    expect(r.slot).toBeGreaterThan(0n);
    // the fact, its time and the reason; nothing of the hold's state (security review L3)
    expect(await holdLog(A.storage)).toEqual([{ planId: plan.id, at: W.clock(), reason: 'the user confirmed the dialog' }]);
    const ev = A.events.filter((e) => e.kind === 'holdForced');
    expect(ev).toEqual([{ kind: 'holdForced', planId: plan.id, at: W.clock() }]);
    // the two re-checks before the hand-over were forced too, and say so locally
    const ds = A.events.filter((e) => e.kind === 'guardDecision' && e.phase !== 'plan');
    expect(ds.length).toBeGreaterThanOrEqual(2);
    for (const d of ds) expect(d.kind === 'guardDecision' && d.verdict).toBe('send');
  }, 600_000);

  it('the force covers the hold only: it is for this plan, and a move that is not held records nothing', async () => {
    const W = world();
    const A = W.mk();
    const B = W.mk();
    const { at } = await added(W, A);
    const text = await requestOf(B);
    await through(W, A, at);
    const plan = A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY, ownRequest: true });
    expect(plan.guard.verdict).toBe('send');
    const pp = await A.wal.prepare(plan, { forceHeld: force(plan.id) });
    expect(pp.plan.guard.forced).toBeUndefined();
    await A.wal.send(pp, { waitLandingMs: 30_000 });
    expect(await holdLog(A.storage)).toEqual([]);
    expect(A.events.some((e) => e.kind === 'holdForced')).toBe(false);
  }, 600_000);

  it('the user\'s own withdrawal is not forced by it: its guard still holds', async () => {
    const W = world();
    const A = W.mk();
    await added(W, A);
    const own = fresh().toBase58();
    A.wal.connect(own);
    const plan = A.wal.planPayment({ to: { kind: 'address', address: own }, amountLamports: PAY });
    expect(plan.guard.verdict).toBe('hold');
    await expect(A.wal.prepare(plan, { forceHeld: force(plan.id), confirmExactExit: true })).rejects.toBeInstanceOf(GuardHoldError);
    expect(await holdLog(A.storage)).toEqual([]);
  }, 600_000);

  it('to the relayer a forced send and a ready send are the same: same requests, same sizes, same mode and kind, no extra field', async () => {
    const run = async (forced: boolean) => {
      const W = world();
      const A = W.mk();
      const B = W.mk();
      const { at } = await added(W, A);
      const text = await requestOf(B);
      if (forced) { others(W, 40); await rowAndSync(W, A); W.setClock(W.clock() + 7_200); } else await through(W, A, at);
      // (D64: a forced send is a move of the user's own money, so both runs are moves)
      const plan = A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY, ownRequest: true });
      expect(plan.guard.verdict).toBe(forced ? 'hold' : 'send');
      const before = W.requests.length;
      const pp = await A.wal.prepare(plan, forced ? { forceHeld: force(plan.id) } : {});
      // short waits: a send the relayer would hold (another mode) fails here in seconds instead of waiting it out
      await A.wal.send(pp, { waitLandingMs: 5_000, queueWaitMs: 5_000 });
      const reqs = W.requests.slice(before);
      const body = relays(W, before)[0].body!;
      const sub = decodeSubmission(body);
      return {
        urls: reqs.map((r) => new URL(r.url).pathname + (r.body ? ` ${r.body.length}` : '')).filter((u) => !u.startsWith('/api/v2/status')),
        relayed: relays(W, before).length, bodyLength: body.length, mode: sub.mode, kind: sub.kind, statement: sub.statement.length, proof: sub.proof.length,
        records: sub.records.map((x) => x.length), recipient: sub.recipient?.length ?? -1, claimSig: sub.claimSig?.length ?? -1, keys: Object.keys(sub).sort(),
      };
    };
    const a = await run(true);
    const b = await run(false);
    expect(a).toEqual(b);
    expect(a.relayed).toBe(1);
    expect(a.mode).toBe('immediate');
  }, 600_000);
});

describe('the request rule (D45): money added after a request is never ready for that request', () => {
  it('the wallet keeps the moment it first saw a request, also when it could not pay yet and across a reload; the deposit made after it stays held for it, and since D64 nothing pays it', async () => {
    const W = world();
    const storage = new MemoryStore();
    const A = W.mk({ storage });
    const B = W.mk();
    await A.wal.create();
    const text = await requestOf(B);
    const seenAt = W.clock();
    // no money yet: the plan cannot be made, the request was seen all the same
    let threw = false;
    try { const p0 = A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY }); threw = p0.route.route !== 'v2'; } catch { threw = true; }
    expect(threw).toBe(true);
    W.setClock(seenAt + 120);
    await A.wal.deposit(SOL, signerOf(W));
    await rowAndSync(W, A);
    const dep = A.wal.replica.events.find((v) => v.kind === 'deposit')!;
    await through(W, A, dep.kind === 'deposit' ? dep.meta.unixTs : 0);
    // its own hold is over (40 others, 7 days), another payee is paid at once, this request is not
    const other = await requestOf(W.mk());
    expect(A.wal.planPayment({ to: { kind: 'request', text: other }, amountLamports: PAY }).guard.verdict).toBe('send');
    const plan = A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY });
    expect(plan.guard.verdict).toBe('hold');
    expect(plan.guard.hold).toEqual({ state: 'held', others: 40, of: 40, held: 1, afterRequest: true });
    expect(plan.guard.reasons.find((x) => x.code === 'after-request')?.blocking).toBe(true);
    // a reload: a new wallet object on the same device storage still knows when it first saw the request
    const A2 = W.mk({ storage });
    await A2.wal.unlock();
    await A2.wal.sync();
    const again = A2.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY });
    expect(again.guard.hold).toEqual({ state: 'held', others: 40, of: 40, held: 1, afterRequest: true });
    // a later "first seen" handed in by a caller does not move it forward
    expect(A2.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY, requestSeenAt: W.clock() }).guard.verdict).toBe('hold');
    // (review L3: the sight was taken before any sync of that session, on the device's clock; the first verified
    // sync took off what that clock ran ahead of the chain's newest row: 400 s in this suite, and the row's 300 s)
    expect(A2.wal.requestSeen(text)).toBe(seenAt - 700);
    // the device's row names the request by a hash under the wallet's key: the request's text alone does not find it
    const rows = Object.keys(JSON.parse(new TextDecoder().decode((await storage.get('wallet:reqseen'))!)));
    const plain = Buffer.from(sha256(new TextEncoder().encode(`P01/v2/reqseen\0${text.trim()}`)).subarray(0, 12)).toString('hex');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows).not.toContain(plain);
    // D64 (founder 2026-11-28): until part 6 the forced send paid it. It is refused now (a request is someone else's),
    // and a caller that calls this request its own move (ownRequest) does not get it forced either: this device saw it
    // as a payment request, so it answers that request (D47) and stays held
    const no = await A2.wal.prepare(again, { forceHeld: { ack: HOLD_FORCE_ACK, planId: again.id, reason: 'the user confirmed the dialog' } }).then(() => null, (x: unknown) => x);
    expect(no).toBeInstanceOf(HoldForceError);
    expect(no).toMatchObject({ code: 'force-own-only' });
    const asMove = A2.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY, ownRequest: true });
    expect(asMove.guard.hold).toEqual({ state: 'held', others: 40, of: 40, held: 1, afterRequest: true });
    await expect(A2.wal.prepare(asMove, { forceHeld: { ack: HOLD_FORCE_ACK, planId: asMove.id, reason: 'the user confirmed the dialog' } })).rejects.toMatchObject({ code: 'force-own-only' });
    expect(A2.events.some((e) => e.kind === 'proofStarted' || e.kind === 'holdForced')).toBe(false);
    expect(await holdLog(storage)).toEqual([]);
  }, 600_000);

  it('money added more than an hour before the request was seen pays it once its own hold is over; an earlier sighting handed in by the caller counts', async () => {
    const W = world();
    const A = W.mk();
    const B = W.mk();
    const { at } = await added(W, A);
    await through(W, A, at);
    const text = await requestOf(B);
    const plan = A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY });
    expect(plan.guard.verdict).toBe('send');
    expect(plan.guard.hold?.afterRequest).toBe(false);
    // the page saw the link before the wallet did (a checkout opened earlier): the earlier moment is the one kept
    const text2 = await requestOf(B);
    const early = A.wal.planPayment({ to: { kind: 'request', text: text2 }, amountLamports: PAY, requestSeenAt: at - 10 });
    expect(early.guard.verdict).toBe('hold');
    expect(early.guard.hold?.afterRequest).toBe(true);
    expect(A.wal.requestSeen(text2)).toBe(at - 10);
  }, 600_000);
});
