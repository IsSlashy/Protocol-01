/**
 * D65 (founder 2026-11-28, OPEN), the interim of hold part 6: a payment to a request with money added AFTER this
 * device first saw the request can never leave (D47 never ready, D64 nothing forced to someone else), so it is not
 * offered, queued or funded, and the screen says why. The whole rule is ONE function, hold.ts requestFunding, over one
 * constant, HOLD_MONEY_AFTER_REQUEST: the screens and the web queue ask it and nothing else, so the coming solution
 * plugs in there. Real constants; the wallet part runs on the simulated pool of the e2e suite (test/world.ts), with no
 * assertion that depends on a draw (the request case is held whatever the count and time draws).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HOLD_AFTER_REQUEST, HOLD_MONEY_AFTER_REQUEST, HOLD_SPREAD_SECONDS } from '../src/constants.js';
import { requestFunding } from '../src/hold.js';
import { crowd, fresh, world } from './world.js';

const SOL = 1_000_000_000n;
const PAY = 300_000_000n;
type W = ReturnType<typeof world>;
type M = ReturnType<W['mk']>;
const REFUSE = { verdict: 'refuse', reason: 'money-after-request' };
const PAYS = { verdict: 'pay' };

async function rowAndSync(W: W, A: M) {
  W.sim.endEpoch();
  W.setClock(W.sim.unixTs + 400);
  await A.wal.sync();
}
async function add(W: W, A: M) {
  const dep = fresh();
  await A.wal.deposit(SOL, { address: dep.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(dep.toBytes(), door, x) });
  await rowAndSync(W, A);
}

describe('D65: the one decision point for a request paid with money added after it', () => {
  it('the constants as decided: the request rule of D47, and the interim answer refuse (reading (a))', () => {
    expect(HOLD_AFTER_REQUEST).toBe('never-ready');
    expect(HOLD_MONEY_AFTER_REQUEST).toBe('refuse');
  });

  it('refuses a request that money added after it would pay, before the deposit (addsMoney) or once it is made (afterRequest); pays everything else', () => {
    expect(requestFunding({ request: true, addsMoney: true })).toEqual(REFUSE);
    expect(requestFunding({ request: true, afterRequest: true })).toEqual(REFUSE);
    expect(requestFunding({ request: true, addsMoney: true, afterRequest: true })).toEqual(REFUSE);
    // a request the balance already covers with money from before it: the hold decides, the queue may wait for it
    expect(requestFunding({ request: true })).toEqual(PAYS);
    expect(requestFunding({ request: true, addsMoney: false, afterRequest: false })).toEqual(PAYS);
    // not a request (an address, a link, a move between the user's own balances): never this rule's business
    for (const addsMoney of [false, true]) for (const afterRequest of [false, true]) expect(requestFunding({ request: false, addsMoney, afterRequest })).toEqual(PAYS);
  });

  it('the constant is read in one place: requestFunding, and nothing in the hold\'s own decision reads it', () => {
    const src = path.resolve(__dirname, '../src');
    const files = ['constants.ts', 'hold.ts', 'guard.ts', 'wallet/core.ts', 'index.ts'];
    const uses = files.map((f) => [f, (readFileSync(path.join(src, f), 'utf8').match(/HOLD_MONEY_AFTER_REQUEST/g) ?? []).length] as const);
    // constants.ts declares it (and names it in D47's note); hold.ts imports it, names it in requestFunding's comment
    // and reads it once, in requestFunding
    expect(Object.fromEntries(uses)).toEqual({ 'constants.ts': 2, 'hold.ts': 3, 'guard.ts': 0, 'wallet/core.ts': 0, 'index.ts': 0 });
    const hold = readFileSync(path.join(src, 'hold.ts'), 'utf8');
    const at = hold.indexOf('export function requestFunding(');
    const body = hold.slice(at, hold.indexOf('\n}\n', at));
    expect(body).toContain('switch (HOLD_MONEY_AFTER_REQUEST)');
    expect(hold.slice(0, at).split('HOLD_MONEY_AFTER_REQUEST').length - 1).toBe(2);
  });

  it('on the real wallet: a request seen BEFORE money was added is refused for that money, a request first seen after it is not; the core holds the first one whatever it waits', async () => {
    const W = world();
    const A = W.mk();
    const B = W.mk();
    await A.wal.create();
    await B.wal.create();
    // a request shown to this device before it added money: the deposit is after it for ever
    const early = await B.wal.createRequest({ amountLamports: PAY });
    A.wal.requestSeen(early.text);
    await add(W, A);
    // every count and time draw is long over
    W.sim.unixTs += HOLD_SPREAD_SECONDS + 3_600;
    crowd(W.sim, 40);
    await rowAndSync(W, A);
    const toEarly = A.wal.planPayment({ to: { kind: 'request', text: early.text }, amountLamports: PAY }).guard;
    expect(toEarly.verdict).toBe('hold');
    expect(toEarly.hold).toMatchObject({ state: 'held', afterRequest: true });
    expect(requestFunding({ request: true, afterRequest: toEarly.hold!.afterRequest })).toEqual(REFUSE);
    // a request first seen now, after the money: the money was there before it, so it pays it once past its hold
    const late = await B.wal.createRequest({ amountLamports: PAY });
    const toLate = A.wal.planPayment({ to: { kind: 'request', text: late.text }, amountLamports: PAY }).guard;
    expect(toLate.hold).toMatchObject({ afterRequest: false });
    expect(requestFunding({ request: true, afterRequest: toLate.hold!.afterRequest })).toEqual(PAYS);
    // and the Send card's one go for it, before any deposit: money added now would come after it
    expect(requestFunding({ request: true, addsMoney: true })).toEqual(REFUSE);
  }, 600_000);
});
