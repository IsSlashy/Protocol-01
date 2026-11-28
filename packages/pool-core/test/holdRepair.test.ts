/**
 * The hold lane's repair round of 2026-11-19, after the three reviews: the boundary cases the correctness review
 * reproduced with scratch tests (its L1, L2, L3), turned into tests of the behaviour as it is now, and the other
 * pool-core points of the round (correctness L4 and L7, security L3 and L4).
 *
 * Part one is the pure hold (hold.ts). Part two goes through the wallet, with the simulated pool of the e2e suite and
 * the real constants.
 */
import { describe, expect, it } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import { holdDetail, holdDraw, holdPool, holdStatus, holdView, othersAfter, type HoldInput, type OwnHoldDeposit } from '../src/hold.js';
import { holdKey } from '../src/keys.js';
import { DEFAULT_POOL_PARAMS, HOLD_SPREAD_SECONDS, HOLD_UNLANDED_SECONDS } from '../src/constants.js';
import { REQUEST_LOOKBACK_SECONDS } from '../src/linkChecks.js';
import type { PoolDeposit } from '../src/guard.js';
import { MemoryStore, type KeyValueStore } from '../src/vault.js';
import { crowd, fresh, world } from './world.js';

const p = DEFAULT_POOL_PARAMS;
const SOL = 1_000_000_000n;
const PAY = 300_000_000n;
const DAY = 86_400;
const bytes = (tag: string, i: number) => sha256(new TextEncoder().encode(`${tag}:${i}`));
const KEY = holdKey(bytes('ms', 1));
const dep = (address: string, idx: number, funder?: string): PoolDeposit => ({ address, door: SOL, time: 1_000 + idx, g: 0, idx, ...(funder ? { funder } : {}) });
/** the X of a deposit whose secret count is exactly `k` */
function xWithCount(tag: string, k: number): Uint8Array {
  let i = 0;
  while (holdDraw(KEY, bytes(tag, i)).k !== k) i++;
  return bytes(tag, i);
}

describe('the pure hold: what the reviews found at its edges', () => {
  it('review L1, as the header now says: a later deposit that joins two counted wallets into one group lowers the count, and a hold that was ready is held again at the same row (the stricter side)', () => {
    const mine: OwnHoldDeposit = { x: xWithCount('x', 2), leaf: 'aa', g: 0, idx: 0, time: 1_000 };
    const row = { tree: 0, count: 3, unixTs: 1_000 + 8 * DAY };
    const base = [dep('me', 0), dep('A', 1, 'Fa'), dep('B', 2, 'Fb')];
    const input = (pool: PoolDeposit[]): HoldInput => ({ key: KEY, amount: SOL / 2n, params: p, row, own: { deposits: [mine], pending: [], addresses: ['me'] }, pool });
    expect(othersAfter(holdPool(base, ['me'], [], p.depositFeeBps), mine, row, SOL / 2n + p.F)).toBe(2);
    expect(holdStatus(input(base)).state).toBe('ready');
    // beyond the row: wallet Fa (the funder of A) deposits, funded by Fb (the funder of B): A and B are one group now
    const later = [...base, dep('Fa', 3, 'Fb')];
    expect(othersAfter(holdPool(later, ['me'], [], p.depositFeeBps), mine, row, SOL / 2n + p.F)).toBe(1);
    expect(holdStatus(input(later))).toMatchObject({ state: 'held', others: 1 });
    // the TIME alone never goes back: with the count met either way, a later row is never earlier than an earlier one
    const one: OwnHoldDeposit = { x: xWithCount('t', 1), leaf: 'bb', g: 0, idx: 0, time: 1_000 };
    const at = (unixTs: number) => holdDetail({ ...input(base), own: { deposits: [one], pending: [], addresses: ['me'] }, row: { ...row, unixTs } }).deposits[0].timeDone;
    let done = false;
    for (let t = 1_000; t <= 1_000 + HOLD_SPREAD_SECONDS; t += 3_600) { const now = at(t); expect(done && !now).toBe(false); done = now; }
    expect(done).toBe(true);
  });

  it('review L2: a deposit just sent holds whatever the device clock says, until a sync that started after it ended; then 900 s count from the later of the two times', () => {
    const row = { tree: 0, count: 0, unixTs: 2_000_000 };
    const input = (pending: HoldInput['own']['pending'], r = row): HoldInput => ({ key: KEY, amount: SOL / 2n, params: p, row: r, own: { deposits: [], pending, addresses: ['me'] }, pool: [] });
    // the device is 15 minutes and more behind the chain: with the sync mark it still holds (before the repair: ready)
    for (const behind of [0, HOLD_UNLANDED_SECONDS, 3_600, 10 * DAY]) {
      expect(holdStatus(input([{ sentAt: row.unixTs - behind, rowAfter: null }]))).toMatchObject({ state: 'held', held: 1, others: 0 });
      expect(holdStatus(input([{ sentAt: row.unixTs - behind, rowAfter: row.unixTs }])).state).toBe('held');
      const past = { ...row, unixTs: row.unixTs + HOLD_UNLANDED_SECONDS };
      expect(holdStatus(input([{ sentAt: row.unixTs - behind, rowAfter: row.unixTs }], { ...past, unixTs: past.unixTs - 1 })).state).toBe('held');
      expect(holdStatus(input([{ sentAt: row.unixTs - behind, rowAfter: row.unixTs }], past)).state).toBe('ready');
    }
    // a device clock AHEAD keeps it longer, never shorter
    expect(holdStatus(input([{ sentAt: row.unixTs + 3_600, rowAfter: row.unixTs }], { ...row, unixTs: row.unixTs + 3_600 + HOLD_UNLANDED_SECONDS - 1 })).state).toBe('held');
    // a caller that gives no mark (the simulations) keeps the former rule: the sending time alone
    expect(holdStatus(input([{ sentAt: row.unixTs }])).state).toBe('held');
    expect(holdStatus(input([{ sentAt: row.unixTs - HOLD_UNLANDED_SECONDS }])).state).toBe('ready');
  });

  it('review L4: a deposit on its way that was sent after the request says "after the request" at once, not only when a row shows it', () => {
    const row = { tree: 0, count: 0, unixTs: 2_000_000 };
    const input = (sentAt: number, requestSeenAt?: number): HoldInput => ({ key: KEY, amount: SOL / 2n, params: p, row, own: { deposits: [], pending: [{ sentAt, rowAfter: null }], addresses: ['me'] }, pool: [], requestSeenAt });
    const seen = row.unixTs;
    expect(holdStatus(input(seen + 60, seen))).toEqual({ state: 'held', others: 0, of: 40, held: 1, afterRequest: true });
    expect(holdDetail(input(seen + 60, seen)).pendingAfterRequest).toBe(true);
    // sent more than the lookback before the request was seen, or with no request at all: an ordinary held deposit
    expect(holdStatus(input(seen - REQUEST_LOOKBACK_SECONDS - 1, seen)).afterRequest).toBe(false);
    expect(holdStatus(input(seen + 60)).afterRequest).toBe(false);
    // the plain rule of the comparison runs (never the wallet's) does not set it
    expect(holdView(holdDetail({ ...input(seen + 60, seen), afterRequest: 'as-any-deposit' })).afterRequest).toBe(false);
  });
});

type W = ReturnType<typeof world>;
type M = ReturnType<W['mk']>;
const signerOf = (W: W) => { const d = fresh(); return { address: d.toBase58(), sendDeposit: async (door: bigint, x: Uint8Array) => W.sim.deposit(d.toBytes(), door, x) }; };
async function rowAndSync(W: W, A: M, deviceAhead = 400) {
  W.sim.endEpoch();
  W.setClock(W.sim.unixTs + deviceAhead);
  await A.wal.sync();
}
async function through(W: W, A: M) {
  crowd(W.sim, 40);
  W.sim.unixTs += HOLD_SPREAD_SECONDS;
  await rowAndSync(W, A);
}
const requestOf = async (W: W, amount = PAY) => { const B = W.mk(); await B.wal.create(); return (await B.wal.createRequest({ amountLamports: amount })).text; };
const newestRow = (A: M) => Number(A.wal.replica.latestCheckpoint()!.unixTs);

describe('the wallet: device clock against chain time (reviews L2, L3, security M2)', () => {
  it('review L3: a device clock two hours fast does not make a deposit made after the request look older than it', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    await A.wal.deposit(SOL, signerOf(W));
    await through(W, A);
    // the device runs two hours ahead of the chain, and the wallet syncs with that clock
    const FAST = 7_200;
    await rowAndSync(W, A, FAST);
    const text = await requestOf(W);
    const seen = A.wal.requestSeen(text);
    // stamped against the newest verified row, not the device's "now"
    expect(W.clock() - W.sim.unixTs).toBe(FAST);
    expect(seen).toBe(newestRow(A));
    expect(seen).toBeLessThanOrEqual(W.sim.unixTs);
    // one minute later on the chain the user adds money, and it goes through its own hold
    W.sim.unixTs += 60;
    await A.wal.deposit(SOL, signerOf(W));
    W.sim.endEpoch();
    crowd(W.sim, 40);
    W.sim.unixTs += HOLD_SPREAD_SECONDS;
    await rowAndSync(W, A, FAST);
    const plan = A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY });
    // before the repair the sight was sim time + 7,200 s, the lookback is 3,600 s, and this payment was ready
    expect(plan.guard.hold).toMatchObject({ state: 'held', afterRequest: true });
    expect(plan.guard.verdict).toBe('hold');
    expect(plan.guard.reasons.find((r) => r.code === 'after-request')?.blocking).toBe(true);
  }, 600_000);

  it('review L3: a request seen before this session synced is stamped on the device clock, then lowered to the newest row at the first verified sync; never raised', async () => {
    const W = world();
    const storage = new MemoryStore();
    const A = W.mk({ storage });
    await A.wal.create();
    await A.wal.deposit(SOL, signerOf(W));
    await rowAndSync(W, A);
    // a new session on the same device, its clock a day fast, nothing synced yet
    const A2 = W.mk({ storage });
    await A2.wal.unlock();
    W.setClock(W.sim.unixTs + DAY);
    const text = await requestOf(W);
    expect(A2.wal.syncVerified()).toBe(false);
    expect(A2.wal.requestSeen(text)).toBe(W.clock());
    await A2.wal.sync();
    expect(A2.wal.requestSeen(text)).toBe(newestRow(A2));
    // the clock keeps running a day fast: a request seen an hour later is stamped an hour after that row
    W.setClock(W.clock() + 3_600);
    expect(A2.wal.requestSeen(await requestOf(W))).toBe(newestRow(A2) + 3_600);
    await new Promise((r) => setTimeout(r, 0));
    // a reload keeps the corrected moment; and a slow clock is left alone (earlier is the safe side)
    const A3 = W.mk({ storage });
    W.setClock(newestRow(A2) - 500);
    await A3.wal.unlock();
    expect(A3.wal.requestSeen(text)).toBe(newestRow(A2));
    const text2 = await requestOf(W);
    expect(A3.wal.requestSeen(text2)).toBe(newestRow(A2) - 500);
    await A3.wal.sync();
    expect(A3.wal.requestSeen(text2)).toBe(newestRow(A2) - 500);
  }, 600_000);

  it('review L2: with the device an hour behind the chain, a deposit that was sent and is not on chain yet holds older money, before and after the next sync', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    await A.wal.deposit(SOL, signerOf(W));
    await through(W, A);
    const text = await requestOf(W);
    W.setClock(W.sim.unixTs - 3_600);
    expect(A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY }).guard.verdict).toBe('send');
    // sent, and the chain does not show it (before the repair: the row was already 900 s past the device's time)
    await A.wal.deposit(SOL, { address: fresh().toBase58(), sendDeposit: async () => 'not-landed-yet' });
    let plan = A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY });
    expect(plan.guard.hold).toMatchObject({ state: 'held', others: 0, held: 1 });
    expect(plan.guard.verdict).toBe('hold');
    // a sync that started after the sending: still held, by that sync's newest row
    W.sim.endEpoch();
    await A.wal.sync();
    plan = A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY });
    expect(plan.guard.verdict).toBe('hold');
    const first = newestRow(A);
    // released only by a row 900 s past that one (the deposit never landed)
    W.sim.unixTs = first + HOLD_UNLANDED_SECONDS - 301;
    W.sim.endEpoch();
    await A.wal.sync();
    expect(newestRow(A)).toBe(first + HOLD_UNLANDED_SECONDS - 301);
    expect(A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY }).guard.verdict).toBe('hold');
    W.sim.unixTs = first + HOLD_UNLANDED_SECONDS;
    W.sim.endEpoch();
    await A.wal.sync();
    expect(A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY }).guard.verdict).toBe('send');
  }, 600_000);

  it('review L4 in the wallet: the deposit of a one-go request payment is "after the request" while it is still on its way', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    await A.wal.deposit(SOL, signerOf(W));
    await through(W, A);
    const text = await requestOf(W);
    expect(A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY }).guard.verdict).toBe('send');
    W.setClock(W.clock() + 3_700);
    await A.wal.deposit(SOL, signerOf(W));
    // no row holds it yet
    const plan = A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY });
    expect(plan.guard.hold).toEqual({ state: 'held', others: 0, of: 40, held: 1, afterRequest: true });
    expect(plan.guard.reasons.map((r) => r.code)).toContain('after-request');
    // a payment that answers no request is an ordinary held payment
    expect(A.wal.planPayment({ to: { kind: 'claim' }, amountLamports: PAY }).guard.hold).toEqual({ state: 'held', others: 0, of: 40, held: 1, afterRequest: false });
  }, 600_000);
});

describe('the wallet: what the device keeps (security L3, L4; correctness L7)', () => {
  it('security L3: the two device rows exist from the first open, at one fixed length each, whatever was seen or forced', async () => {
    const W = world();
    const storage = new MemoryStore();
    const A = W.mk({ storage });
    await A.wal.create();
    const size = async (k: string) => (await storage.get(k))!.length;
    expect(await size('wallet:reqseen')).toBe(32_768);
    expect(await size('wallet:hold-log')).toBe(65_536);
    expect(JSON.parse(new TextDecoder().decode((await storage.get('wallet:hold-log'))!))).toEqual([]);
    await A.wal.deposit(SOL, signerOf(W));
    await rowAndSync(W, A);
    for (let i = 0; i < 6; i++) A.wal.requestSeen(await requestOf(W));
    // D64 (founder 2026-11-28): the forced send is for the user's own money only; a move into another balance of the
    // user (ownRequest) is one, and is not kept as a request seen. Until part 6 this forced a payment to a request
    const text = await requestOf(W);
    const plan = A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY, ownRequest: true });
    await A.wal.send(await A.wal.prepare(plan, { forceHeld: { ack: 'send now: this payment can be matched to the money I added', planId: plan.id, reason: 'test' } }), { waitLandingMs: 30_000 });
    expect(await size('wallet:reqseen')).toBe(32_768);
    expect(await size('wallet:hold-log')).toBe(65_536);
    expect(Object.keys(JSON.parse(new TextDecoder().decode((await storage.get('wallet:reqseen'))!)))).toHaveLength(6);
    const log = JSON.parse(new TextDecoder().decode((await storage.get('wallet:hold-log'))!)) as Record<string, unknown>[];
    expect(log.map((e) => Object.keys(e).sort())).toEqual([['at', 'planId', 'reason']]);
    // a device that refuses the write: the send goes on, and the local event says the record was not kept
    const refusing: KeyValueStore = { get: (k) => storage.get(k), put: async (k, v) => { if (k === 'wallet:hold-log' && new TextDecoder().decode(v).trim() !== '[]') throw new Error('quota'); await storage.put(k, v); }, delete: (k) => storage.delete(k), keys: () => storage.keys() };
    const C = W.mk({ storage: refusing });
    await C.wal.unlock();
    await C.wal.sync();
    await C.wal.deposit(SOL, signerOf(W));
    await rowAndSync(W, C);
    const again = C.wal.planPayment({ to: { kind: 'request', text: await requestOf(W) }, amountLamports: PAY, ownRequest: true });
    const r = await C.wal.send(await C.wal.prepare(again, { forceHeld: { ack: 'send now: this payment can be matched to the money I added', planId: again.id, reason: 'test' } }), { waitLandingMs: 30_000 });
    expect(r.slot).toBeGreaterThan(0n);
    expect(C.events.filter((e) => e.kind === 'holdForced')).toEqual([{ kind: 'holdForced', planId: again.id, at: W.clock(), notKept: true }]);
  }, 600_000);

  it('security L4: 600 newer requests do not make an older one new again; a request that finds no room counts as seen at the oldest kept sight', async () => {
    const W = world();
    const storage = new MemoryStore();
    const A = W.mk({ storage });
    await A.wal.create();
    const t0 = W.clock();
    const first = await requestOf(W);
    expect(A.wal.requestSeen(first)).toBe(t0);
    // an hour later a page shows 600 other requests (their text only has to differ)
    W.setClock(t0 + 3_600);
    const seen: number[] = [];
    for (let i = 0; i < 600; i++) seen.push(A.wal.requestSeen(`flood-${i}`));
    // 511 found room and were seen "now"; the rest found none and count as seen at the oldest sight kept
    expect(seen.slice(0, 511).every((t) => t === t0 + 3_600)).toBe(true);
    expect(seen.slice(511).every((t) => t === t0)).toBe(true);
    W.setClock(t0 + 7_200);
    expect(A.wal.requestSeen(first)).toBe(t0);
    await new Promise((r) => setTimeout(r, 0));
    // across a reload too
    const A2 = W.mk({ storage });
    await A2.wal.unlock();
    expect(A2.wal.requestSeen(first)).toBe(t0);
    expect(Object.keys(JSON.parse(new TextDecoder().decode((await storage.get('wallet:reqseen'))!)))).toHaveLength(512);
    // sights past 30 days make room, oldest first
    W.setClock(t0 + 31 * DAY);
    const late = W.clock();
    expect(A2.wal.requestSeen('much-later')).toBe(late);
    expect(A2.wal.requestSeen('much-later')).toBe(late);
    expect(Object.keys(JSON.parse(new TextDecoder().decode((await storage.get('wallet:reqseen'))!)))).toHaveLength(512);
  }, 600_000);

  it('review L7: a held payment planned again and again keeps at most 64 unprepared plans; an old one is no longer prepared, a new one is', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    await A.wal.deposit(SOL, signerOf(W));
    await rowAndSync(W, A);
    const text = await requestOf(W);
    // (D64: forced, so a move into another balance of the user: a request planned with ownRequest)
    const first = A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY, ownRequest: true });
    let last = first;
    for (let i = 0; i < 300; i++) last = A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY, ownRequest: true });
    const force = (planId: string) => ({ ack: 'send now: this payment can be matched to the money I added', planId, reason: 'test' });
    await expect(A.wal.prepare(first, { forceHeld: force(first.id) })).rejects.toMatchObject({ code: 'plan' });
    const pp = await A.wal.prepare(last, { forceHeld: force(last.id) });
    // a plan being prepared survives any number of later plans
    for (let i = 0; i < 300; i++) A.wal.planPayment({ to: { kind: 'request', text }, amountLamports: PAY, ownRequest: true });
    const r = await A.wal.send(pp, { waitLandingMs: 30_000 });
    expect(r.slot).toBeGreaterThan(0n);
  }, 600_000);
});
