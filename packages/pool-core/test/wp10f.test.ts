/**
 * WP10f item 3 (founder points 75 to 77, forensics pass 2 L3 and L4): the payer knows when it paid, so the payee's own
 * withdrawal right after it was the only exit in its window. Pure tests on guardSend; the simulations are in
 * test/wp10f.measure.test.ts. Point 82: the rule holds the user's OWN withdrawal only (a send never waits).
 */
import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { exitCrowdTarget, guardSend, type GuardInput, type PoolDeposit, type PoolExit } from '../src/guard.js';
import * as C from '../src/constants.js';

const p = C.DEFAULT_POOL_PARAMS;
const T0 = 5_000_000;
const tR = T0 + 10_000;

/** an own withdrawal by a wallet that received a payment at tR; `others` exits to other wallets landed after tR */
function exitInput(others: number, key: Uint8Array | undefined, extra: PoolExit[] = []): GuardInput {
  const big: PoolDeposit[] = Array.from({ length: 70 }, (_, k) => ({ address: `f${k}`, door: 500_000_000n, time: T0 - 86_400 + 60 * k, g: 0 }));
  const exits: PoolExit[] = Array.from({ length: others }, (_, k) => ({ recipient: `x${k}`, amount: 30_000_000n, time: tR + 60 * (k + 1) }));
  return {
    kind: 'exit', amount: 20_000_000n, landingTime: tR + 60 * (others + 1) + 30, g: 0, params: p, recipient: 'payout', ownWithdrawal: true,
    own: { addresses: ['me'], deposits: [], exits: [], inflows: [], payees: [], received: [{ time: tR }] },
    pool: { deposits: big, exits: [...exits, ...extra] },
    releaseKey: key,
  };
}

function exitRelease(key: Uint8Array | undefined): number {
  for (let n = 0; n <= 60; n++) if (guardSend(exitInput(n, key)).verdict === 'send') return n;
  return -1;
}

describe('WP10f item 3: the user\'s own withdrawal of received money is never alone in its window', () => {
  it('the exit crowd constants of the core', () => {
    expect(C.EXIT_CROWD_MIN).toBe(1);
    expect(C.EXIT_CROWD_SPREAD).toBe(39);
  });

  it('right after a received payment, with no other exit since, the withdrawal is held with the exit-crowd reason', () => {
    const v = guardSend(exitInput(0, randomBytes(32)));
    expect(v.verdict).toBe('hold');
    expect(v.reasons.find((r) => r.code === 'exit-crowd')).toMatchObject({ blocking: true, crowd: 1 });
  });

  it('over 800 wallets the withdrawal leaves after 1 to 40 other exits, spread uniformly', () => {
    const counts = new Map<number, number>();
    for (let i = 0; i < 800; i++) { const n = exitRelease(randomBytes(32)); counts.set(n, (counts.get(n) ?? 0) + 1); }
    const values = [...counts.keys()];
    expect(Math.min(...values)).toBeGreaterThanOrEqual(1);
    expect(Math.max(...values)).toBeLessThanOrEqual(40);
    // 40 values, 800 draws: about 20 each; at least 38 seen and none above 40 (a tell)
    expect(values.length).toBeGreaterThanOrEqual(38);
    expect(Math.max(...counts.values())).toBeLessThanOrEqual(40);
  });

  it('the target reaches both ends of its band, every value in between, and is stable for one wallet and one payment', () => {
    const seen = new Set<number>();
    for (let i = 0; i < 4_000; i++) seen.add(exitCrowdTarget(randomBytes(32), 7));
    expect(Math.min(...seen)).toBe(1); expect(Math.max(...seen)).toBe(40); expect(seen.size).toBe(40);
    const key = randomBytes(32);
    expect(exitCrowdTarget(key, tR)).toBe(exitCrowdTarget(key, tR));
    expect(exitRelease(key)).toBe(exitRelease(key));
    expect(exitCrowdTarget(undefined, tR)).toBe(C.EXIT_CROWD_MIN);
  });

  it('only exits to OTHER wallets after the payment count: own exits, the same recipient and older exits do not', () => {
    const key = randomBytes(32);
    const need = exitRelease(key);
    // 30 exits that must not count: before the payment, to this exit's recipient, to the wallet's own earlier exit wallet
    const noise: PoolExit[] = [
      ...Array.from({ length: 10 }, (_, k) => ({ recipient: `old${k}`, amount: 1n, time: tR - 100 - k })),
      ...Array.from({ length: 10 }, (_, k) => ({ recipient: 'payout', amount: 1n, time: tR + 5 + k })),
      ...Array.from({ length: 10 }, (_, k) => ({ recipient: 'mine1', amount: 1n, time: tR + 5 + k })),
    ];
    const inp = exitInput(need - 1, key, noise);
    inp.own.exits = [{ recipient: 'mine1', amount: 1n, time: tR + 5 }];
    expect(guardSend(inp).verdict).toBe('hold');
    const inp2 = exitInput(need, key, noise);
    inp2.own.exits = [{ recipient: 'mine1', amount: 1n, time: tR + 5 }];
    expect(guardSend(inp2).verdict).toBe('send');
  });

  it('a payment between users, a send to someone else\'s address and a withdrawal with nothing received are not held by it', () => {
    const none = exitInput(0, randomBytes(32));
    none.own.received = [];
    expect(guardSend(none).reasons.some((r) => r.code === 'exit-crowd')).toBe(false);
    const internal = exitInput(0, randomBytes(32));
    internal.kind = 'internal';
    expect(guardSend(internal).reasons.some((r) => r.code === 'exit-crowd')).toBe(false);
    const other = exitInput(0, randomBytes(32));
    other.ownWithdrawal = false;
    expect(guardSend(other).reasons.some((r) => r.code === 'exit-crowd')).toBe(false);
  });

  it('held only by the exit crowd, the expected wait counts missing exits at the exit rate, without the deposit maturity', () => {
    const key = randomBytes(32);
    const inp = exitInput(0, key);
    // one exit per 10 minutes over the past week
    inp.pool.exits = Array.from({ length: 1_000 }, (_, k) => ({ recipient: `w${k}`, amount: 1n, time: tR - 600 * (k + 1) }));
    const v = guardSend(inp);
    expect(v.verdict).toBe('hold');
    expect(v.reasons.filter((r) => r.blocking).map((r) => r.code)).toEqual(['exit-crowd']);
    expect(v.waitSeconds).toBe(Math.ceil(exitCrowdTarget(key, tR) / (1_000 / C.GUARD_WINDOW_SECONDS)));
  });
});
