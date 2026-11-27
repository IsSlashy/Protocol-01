/**
 * Part 5 of the hold lane (2026-11-27), three findings of the review of part 4, each on the real core with the real
 * constants (none of these paths met the real hold before: their suites run with the hold pinned open).
 *  F4: a withdrawal in parts (exitDiluted) under the hold waited its random start, up to 2 hours, and told the screen
 *      "the first part leaves within about 2 hours", before saying it was held. It now says so at once.
 *  F6: a move between two balances of the same user (to a request this device just made) took a request sight, so a
 *      deposit of the paying balance under an hour old was "after the request" and the move could never leave by
 *      itself. `ownRequest` keeps the request out of the hold.
 *  F7: a sweep marked every move with no note as on its way, also one never handed over (its v1 proof failed), and
 *      held the whole balance at each call.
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

const relays = (W: W, from = 0) => W.requests.slice(from).filter((r) => r.body && r.url.includes('/api/v2/relay'));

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
async function through(W: W, A: M) {
  crowd(W.sim, 40, SOL);
  W.sim.unixTs += HOLD_SPREAD_SECONDS;
  await rowAndSync(W, A);
}

describe('review F4: a withdrawal in parts under the hold says it is held at once', () => {
  it('money just added: exitDiluted refuses before any start is drawn or said, and nothing is proved or handed over', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    await add(W, A);
    const own = fresh().toBase58();
    A.wal.connect(own);
    const before = W.requests.length;
    let scheduled = 0;
    const run = A.wal.exitDiluted({ address: own, amountLamports: PAY, onSchedule: () => { scheduled++; } }).then((r) => r, (e: unknown) => e);
    // (it must answer now: before the fix it slept towards a start up to 2 hours away)
    const r = await Promise.race([run, new Promise((ok) => setTimeout(() => ok('still waiting'), 3_000))]);
    expect(r).toBeInstanceOf(GuardHoldError);
    expect((r as GuardHoldError).verdict.hold).toMatchObject({ state: 'held', held: 1 });
    expect(scheduled).toBe(0);
    expect(relays(W, before)).toHaveLength(0);
    expect(A.events.some((e) => e.kind === 'proofStarted')).toBe(false);
    expect(A.events.filter((e) => e.kind === 'guardHold')).toHaveLength(1);
  }, 600_000);
});

describe('review F6: a move between two balances of the same user takes no request sight', () => {
  it('a request this device made for a move (ownRequest): held like any payment, never "after the request"; the same request without it is the request case', async () => {
    const W = world();
    const A = W.mk();
    const Mine = W.mk();
    await A.wal.create();
    await Mine.wal.create();
    await add(W, A);
    const req = await Mine.wal.createRequest({ amountLamports: PAY });
    const move = A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: PAY, ownRequest: true });
    expect(move.guard.hold).toMatchObject({ state: 'held', held: 1, afterRequest: false });
    expect(move.guard.reasons.some((r) => r.code === 'after-request')).toBe(false);
    expect(move.requestTime).toBeUndefined();
    expect(move.guard.verdict).toBe('hold');
    await expect(A.wal.prepare(move)).rejects.toBeInstanceOf(GuardHoldError);
    // the request was not kept as seen: a first real sight, later, is that later moment
    // (what a sight keeps is the clock less what it ran ahead of the newest row at the last sync: minutes here)
    const t0 = W.clock();
    W.setClock(t0 + 50_000);
    expect(A.wal.requestSeen(req.text)).toBeGreaterThan(t0 + 40_000);
    // once the money is through its hold the move is ready, although the request is younger than nothing here
    await through(W, A);
    const later = await Mine.wal.createRequest({ amountLamports: PAY });
    expect(A.wal.planPayment({ to: { kind: 'request', text: later.text }, amountLamports: PAY, ownRequest: true }).guard.hold?.state).toBe('ready');

    // the rule itself is untouched: without the flag, money added within the hour before the first sight is after it
    const B = W.mk();
    await B.wal.create();
    await add(W, B);
    const other = await Mine.wal.createRequest({ amountLamports: PAY });
    const pay = B.wal.planPayment({ to: { kind: 'request', text: other.text }, amountLamports: PAY });
    expect(pay.guard.hold).toMatchObject({ state: 'held', afterRequest: true });
    expect(pay.guard.reasons.find((r) => r.code === 'after-request')?.blocking).toBe(true);
  }, 600_000);
});

describe('review F7: a sweep puts on its way only a move that was handed over', () => {
  it('a move whose v1 proof failed was never handed over: a sweep leaves the balance ready, at every call; a move that was handed over is on its way again', async () => {
    const W = world();
    // (0.5 SOL added and two v1 notes of 0.1 SOL: under the vault's limit of money not yet backed up)
    const v1 = [{ id: 'v1-a', lamports: SOL / 10n }, { id: 'v1-b', lamports: SOL / 10n }];
    let failProof = true;
    const good = fakeV1Prover(() => v1);
    const A = W.mk({
      v1Notes: () => v1,
      v1Prover: { proveToRecipient: async (a, b, c) => { if (failProof) throw new Error('prover down'); return good.proveToRecipient(a, b, c); } },
      wrapRelayer: (r) => ({ ...r, migrate: async () => new Uint8Array(0), sweep: async () => new Uint8Array(0) }),
    });
    await A.wal.create();
    await add(W, A, SOL / 2n);
    await through(W, A);
    const shop = fresh().toBase58();
    const state = () => A.wal.planPayment({ to: { kind: 'address', address: shop }, amountLamports: PAY }).guard.hold?.state;
    expect(state()).toBe('ready');
    await expect(A.wal.migrate('v1-a', { residualShown: true })).rejects.toThrow(/prover down/);
    const entries = () => A.wal.vault().all().filter((e) => e.type === 'migration');
    expect(entries()[0].data.sentAt).toBeUndefined();
    for (let i = 0; i < 3; i++) {
      expect(await A.wal.sweepMigrations()).toHaveLength(1);
      expect(entries()[0].data.sentAt).toBeUndefined();
      expect(state()).toBe('ready');
    }
    // a move that is handed over holds; let go after the delay of a deposit on its way; a sweep puts it on its way again
    failProof = false;
    await A.wal.migrate('v1-b', { residualShown: true });
    expect(state()).toBe('held');
    await rowAndSync(W, A);
    expect(state()).toBe('held');
    W.sim.unixTs += 2 * HOLD_UNLANDED_SECONDS;
    await rowAndSync(W, A);
    expect(state()).toBe('ready');
    expect(await A.wal.sweepMigrations()).toHaveLength(2);
    expect(entries().filter((e) => e.data.sentAt).length).toBe(1);
    expect(state()).toBe('held');
  }, 600_000);
});
