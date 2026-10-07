/**
 * WP10d item 6 (founder point 57): the guard's crowd and timing checks count only
 * the depositors that could have funded this payment (their mature deposits in
 * the tree, in the window, cover at least the amount plus the fee). Pass-1 case
 * 4m: 9 eligible wallets among 53 funders, the sender (the bench) holding 80 of
 * the 88 eligible notes.
 */
import { describe, expect, it } from 'vitest';
import { guardSend, type GuardInput, type PoolDeposit } from '../src/guard.js';
import { DEFAULT_POOL_PARAMS } from '../src/constants.js';

const p = DEFAULT_POOL_PARAMS;
const T = 2_000_000;

function fourM(eligible: number, small: number): GuardInput {
  // the sender: 80 notes of 0.2 SOL, an hour before everyone else
  const own: PoolDeposit[] = Array.from({ length: 80 }, (_, k) => ({ address: 'bench', door: 200_000_000n, time: T - 20_000 + k, g: 0 }));
  // eligible funders: one 0.2 SOL note each (covers 120.65 M)
  const big: PoolDeposit[] = Array.from({ length: eligible }, (_, k) => ({ address: `e${k}`, door: 200_000_000n, time: T - 10_000 + 7 * k, g: 0 }));
  // the rest: one 0.005 SOL note each (cannot fund 120 M)
  const tiny: PoolDeposit[] = Array.from({ length: small }, (_, k) => ({ address: `s${k}`, door: 5_000_000n, time: T - 9_000 + 11 * k, g: 0 }));
  return {
    kind: 'internal',
    amount: 120_000_000n,
    landingTime: T,
    g: 0,
    params: p,
    own: { addresses: ['bench'], deposits: own, exits: [], inflows: [], payees: [] },
    pool: { deposits: [...own, ...big, ...tiny], exits: [] },
  };
}

describe('guard crowd counts only those who could have funded the payment (point 57)', () => {
  it('pass-1 case 4m: 9 eligible wallets among 53 funders is a crowd of 10, the guard holds', () => {
    const v = guardSend(fourM(9, 44));
    const crowd = v.reasons.find((r) => r.code === 'crowd')!;
    const timing = v.reasons.find((r) => r.code === 'timing')!;
    expect(crowd.crowd).toBe(10);
    expect(crowd.blocking).toBe(true);
    expect(timing.crowd).toBe(10);
    expect(v.verdict).toBe('hold');
  });

  it('several small notes of one wallet that add up to the payment make it eligible', () => {
    const inp = fourM(9, 0);
    // 30 wallets with 25 notes of 0.005 SOL each (125 M >= 120.65 M)
    for (let w = 0; w < 30; w++) for (let k = 0; k < 25; k++) inp.pool.deposits.push({ address: `m${w}`, door: 5_000_000n, time: T - 8_000 + 30 * w + k, g: 0 });
    const v = guardSend(inp);
    expect(v.reasons.find((r) => r.code === 'crowd')!.crowd).toBe(40);
    expect(v.reasons.find((r) => r.code === 'crowd')!.blocking).toBe(false);
  });

  it('control: 25 eligible wallets pass the crowd and timing checks', () => {
    const v = guardSend(fourM(25, 44));
    expect(v.reasons.find((r) => r.code === 'crowd')!.crowd).toBe(26);
    expect(v.reasons.find((r) => r.code === 'timing')!.crowd).toBe(26);
    expect(v.reasons.filter((r) => (r.code === 'crowd' || r.code === 'timing') && r.blocking)).toEqual([]);
  });
});

/**
 * WP10d item 3, found live on devnet 2026-10-06 (browser P, logs/v2f-wp10d/live): P deposited 0.05 + 0.01 SOL at
 * 21:49:18Z and its scheduled send paid 0.05 SOL at 21:52:07Z with the verdict 'send', crowd 22, and NO timing and
 * no top-up reason: its own deposits were spendable (checkpointed) but younger than maturitySeconds, so the guard left
 * them out of the timing and top-up checks. A receiver sees the landing time and every deposit spendable by then:
 * the payer's fresh deposits are the obvious candidates. The guard must count every own deposit landed before T.
 */
describe('own deposits younger than the maturity time still count (live finding, item 3)', () => {
  function live(): GuardInput {
    const own: PoolDeposit[] = [
      { address: 'P', door: 50_000_000n, time: T - 169, g: 0 },
      { address: 'P', door: 10_000_000n, time: T - 169, g: 0 },
    ];
    const older: PoolDeposit[] = Array.from({ length: 25 }, (_, k) => ({ address: `o${k}`, door: 100_000_000n, time: T - 50_000 + 13 * k, g: 0 }));
    return {
      kind: 'internal', amount: 50_000_000n, landingTime: T, g: 0, params: p,
      own: { addresses: ['P'], deposits: own, exits: [], inflows: [], payees: [] },
      pool: { deposits: [...older, ...own], exits: [] },
    };
  }
  it('a payment right after the payer own deposits, nobody able to pay it entered since: the timing check blocks', () => {
    const v = guardSend(live());
    const timing = v.reasons.find((r) => r.code === 'timing');
    expect(timing).toBeDefined();
    expect(timing!.crowd).toBe(1);
    expect(timing!.blocking).toBe(true);
    expect(v.verdict).not.toBe('send');
  });
  it('control: the same deposits made before the crowd entered do not block on timing', () => {
    const inp = live();
    for (const d of inp.own.deposits) d.time = T - 60_000;
    const v = guardSend(inp);
    expect(v.reasons.find((r) => r.code === 'timing')!.blocking).toBe(false);
  });
});

/** targeted mutant m03: what a deposit can fund is its minted value (door less the treasury fee), not the door */
describe('eligibility uses the minted value when a deposit fee is on (mutant m03)', () => {
  it('25 funders of one 0.05 SOL door (0.0495 minted at 100 bps) cannot fund 0.04895 + F: the crowd is the sender alone', () => {
    const pf = { ...p, depositFeeBps: 100n };
    const funders: PoolDeposit[] = Array.from({ length: 25 }, (_, k) => ({ address: `f${k}`, door: 50_000_000n, time: T - 50_000 + k, g: 0 }));
    const own: PoolDeposit[] = [{ address: 'S', door: 100_000_000n, time: T - 60_000, g: 0 }];
    const v = guardSend({ kind: 'internal', amount: 48_950_000n, landingTime: T, g: 0, params: pf,
      own: { addresses: ['S'], deposits: own, exits: [], inflows: [], payees: [] }, pool: { deposits: [...own, ...funders], exits: [] } });
    expect(v.reasons.find((r) => r.code === 'crowd')!.crowd).toBe(1);
    expect(v.verdict).toBe('hold');
  });
});
