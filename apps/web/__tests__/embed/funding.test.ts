import { describe, expect, it } from 'vitest';
import { DEFAULT_POOL_PARAMS, mintedValue, oneDoorReach, planPaymentTopUp, twoDoorReach } from '@protocol-01/pool-core';
import { fundingPlan } from '@/lib/embed/funding';
import type { StyxWalletView } from '@/lib/pay-v2/core';

/** privacy-2026-11 fix 2: the zero rng draws the first top-up the core offers, the smallest door (the plan of before) */
const first = { fill: (o: Uint8Array) => void o.fill(0) };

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
    planPaymentTopUp: (x: { amountLamports: bigint; oneDoor?: boolean }) => planPaymentTopUp({ ...x, params: P, notes, rng: first }),
    oneDoorReach: () => oneDoorReach({ params: P, notes }),
    twoDoorReach: () => twoDoorReach({ params: P, notes }),
  } as unknown as StyxWalletView;
};

describe('the funding tab plan', () => {
  it('covered by the user balance, arriving funds included: nothing deposited, what it keeps', () => {
    expect(fundingPlan(view({ ready: [SOL / 2n] }), SOL / 5n)).toEqual({ kind: 'from-balance', amount: SOL / 5n, keeps: SOL / 2n - SOL / 5n - P.F });
    expect(fundingPlan(view({ maturing: [SOL / 2n] }), SOL / 5n).kind).toBe('from-balance');
  });

  it('one door: the core one-door choice, its treasury fee, and what stays in the user balance after the payment', () => {
    // the devnet run's case: 0.004 SOL into the partner balance from an empty balance
    const door = planPaymentTopUp({ amountLamports: 4_000_000n, params: P, notes: [], oneDoor: true, rng: first })![0];
    expect(door).toBe(10_000_000n);
    expect(fundingPlan(view({}), 4_000_000n)).toEqual({ kind: 'door', amount: 4_000_000n, door, fee: 100_000n, keeps: mintedValue(door, 100n) - 4_000_000n - P.F });
    // next to a held note too small to pay it alone: the note stays counted in what is kept
    const plan = fundingPlan(view({ ready: [3_000_000n] }), 20_000_000n);
    expect(plan.kind).toBe('door');
    if (plan.kind === 'door') expect(plan.keeps).toBe(3_000_000n + mintedValue(plan.door, 100n) - 20_000_000n - P.F);
  });

  it('framedesign-2026-10-20: beyond one door, two doors one after the other: largest first, the fewest, their fees, what stays', () => {
    const minted5 = mintedValue(5n * SOL, 100n);
    expect(fundingPlan(view({}), 7n * SOL)).toEqual({ kind: 'doors', amount: 7n * SOL, doors: [5n * SOL, 5n * SOL], fee: 10n * SOL - 2n * minted5, keeps: 2n * minted5 - 7n * SOL - P.F });
    // just above one door: the largest door, then the smallest that covers the rest
    const a = minted5 - P.F + 1n;
    const plan = fundingPlan(view({}), a);
    expect(plan.kind).toBe('doors');
    if (plan.kind === 'doors') {
      expect(plan.doors[0]).toBe(5n * SOL);
      expect(plan.doors[1] < plan.doors[0]).toBe(true);
      expect(plan.doors).toEqual([...planPaymentTopUp({ amountLamports: a, params: P, notes: [], rng: first })!].sort((x, y) => (x < y ? 1 : -1)));
      expect(plan.fee).toBe(plan.doors[0] + plan.doors[1] - mintedValue(plan.doors[0], 100n) - mintedValue(plan.doors[1], 100n));
    }
    // a held note still counted in what stays
    const held = fundingPlan(view({ ready: [2n * SOL] }), 7n * SOL);
    expect(held.kind).toBe('doors');
    if (held.kind === 'doors') expect(held.keeps).toBe(2n * SOL + held.doors.reduce((s, d) => s + mintedValue(d, 100n), 0n) - 7n * SOL - P.F);
  });

  it('framedesign-2026-10-20: beyond two doors (the founder 10 SOL case): too large, with the most that can be added now', () => {
    const reach = 2n * mintedValue(5n * SOL, 100n) - P.F;
    expect(fundingPlan(view({}), 9_990_000_000n)).toEqual({ kind: 'too-large', amount: 9_990_000_000n, reach });
    expect(fundingPlan(view({}), reach).kind).toBe('doors');
    expect(fundingPlan(view({}), reach + 1n).kind).toBe('too-large');
  });

  it('two doors are said largest first, whatever order the planner gives', () => {
    // a planner that answers two doors even when asked for one: never taken as its first door alone (U22)
    const unsorted = { ...view({}), planPaymentTopUp: () => [2n * SOL, 5n * SOL] } as unknown as StyxWalletView;
    const plan = fundingPlan(unsorted, 6n * SOL);
    expect(plan.kind === 'doors' && plan.doors).toEqual([5n * SOL, 2n * SOL]);
  });

  it('never three doors, even from a planner that offers them: one payment spends at most two notes', () => {
    const three = { ...view({}), planPaymentTopUp: (x: { oneDoor?: boolean }) => (x.oneDoor ? null : [5n * SOL, 2n * SOL, SOL]) } as unknown as StyxWalletView;
    expect(fundingPlan(three, 7n * SOL).kind).toBe('too-large');
  });
});
