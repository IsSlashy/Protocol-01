import { describe, expect, it } from 'vitest';
import { DEFAULT_POOL_PARAMS, mintedValue, oneDoorReach, planPaymentTopUp } from '@protocol-01/pool-core';
import { fundingPlan } from '@/lib/embed/funding';
import type { StyxWalletView } from '@/lib/pay-v2/core';

/**
 * sdkux-2026-10-17: what the light tab does for the amount the user chose (lib/embed/funding.ts), on the core's own
 * one-door planner and a pool with the launch deposit fee (100 bps): nothing deposited when the user's balance covers
 * it; else ONE door, its treasury fee and what stays in the user's balance said exactly; else the limit of one door.
 */

const SOL = 1_000_000_000n;
const P = { ...DEFAULT_POOL_PARAMS, depositFeeBps: 100n };
const view = (o: { ready?: bigint[]; maturing?: bigint[] }) => {
  const notes = [...(o.ready ?? []), ...(o.maturing ?? [])];
  return {
    poolParams: () => P,
    balance: () => ({
      v2: { ready: (o.ready ?? []).reduce((a, b) => a + b, 0n), maturing: (o.maturing ?? []).map((v, i) => ({ id: `m${i}`, v, secondsLeft: 60, crowd: 0 })), lamports: 0n },
    }),
    planPaymentTopUp: (x: { amountLamports: bigint; oneDoor?: boolean }) => planPaymentTopUp({ ...x, params: P, notes }),
    oneDoorReach: () => oneDoorReach({ params: P, notes }),
  } as unknown as StyxWalletView;
};

describe('the funding tab plan', () => {
  it('covered by the user balance, arriving funds included: nothing deposited, what it keeps', () => {
    expect(fundingPlan(view({ ready: [SOL / 2n] }), SOL / 5n)).toEqual({ kind: 'from-balance', amount: SOL / 5n, keeps: SOL / 2n - SOL / 5n - P.F });
    expect(fundingPlan(view({ maturing: [SOL / 2n] }), SOL / 5n).kind).toBe('from-balance');
  });

  it('one door: the core one-door choice, its treasury fee, and what stays in the user balance after the payment', () => {
    // the devnet run's case: 0.004 SOL into the partner balance from an empty balance
    const door = planPaymentTopUp({ amountLamports: 4_000_000n, params: P, notes: [], oneDoor: true })![0];
    expect(door).toBe(10_000_000n);
    expect(fundingPlan(view({}), 4_000_000n)).toEqual({ kind: 'door', amount: 4_000_000n, door, fee: 100_000n, keeps: mintedValue(door, 100n) - 4_000_000n - P.F });
    // next to a held note too small to pay it alone: the note stays counted in what is kept
    const plan = fundingPlan(view({ ready: [3_000_000n] }), 20_000_000n);
    expect(plan.kind).toBe('door');
    if (plan.kind === 'door') expect(plan.keeps).toBe(3_000_000n + mintedValue(plan.door, 100n) - 20_000_000n - P.F);
  });

  it('beyond one door: the largest door and the most one door adds now, nothing planned', () => {
    expect(fundingPlan(view({}), 7n * SOL)).toEqual({ kind: 'over-door', amount: 7n * SOL, reach: mintedValue(5n * SOL, 100n) - P.F, max: 5n * SOL });
    expect(fundingPlan(view({ ready: [2n * SOL] }), 7n * SOL)).toEqual({ kind: 'over-door', amount: 7n * SOL, reach: mintedValue(5n * SOL, 100n) + 2n * SOL - P.F, max: 5n * SOL });
  });

  it('never two doors, even from a planner that offers them: the tab says the one-door limit instead', () => {
    const twoDoors = { ...view({}), planPaymentTopUp: () => [5n * SOL, 5n * SOL] } as unknown as StyxWalletView;
    expect(fundingPlan(twoDoors, 7n * SOL).kind).toBe('over-door');
  });
});
