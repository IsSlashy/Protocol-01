import { describe, expect, it } from 'vitest';
import { DEFAULT_POOL_PARAMS, mintedValue, oneDoorReach, planPaymentTopUp, twoDoorReach, type PoolParams, type StyxWallet } from '@protocol-01/pool-core';
import type { RawStore } from '@/lib/v2/live/idbStore';
import { liveWallet } from './adapter';
import { fundingPlan } from '@/lib/embed/funding';

/** privacy-2026-11 fix 2: the zero rng draws the first top-up the core offers, the smallest door (the plan of before) */
const first = { fill: (o: Uint8Array) => void o.fill(0) };

/**
 * verify8 L1 (2026-10-18): the screens' pool parameters dropped the treasury fee of a deposit, so the funding tab said
 * more stays in the user's balance than does (devnet: "0.01935 stays", 0.01885 did) and /app's deposit-fee notices
 * never showed. The view now carries depositFeeBps from the core's parameters (the chain's config); every screen that
 * reads it then counts a door's minted value, door - fee.
 */

const SOL = 1_000_000_000n;
const FEE: PoolParams = { ...DEFAULT_POOL_PARAMS, depositFeeBps: 100n };

function rawStore(): RawStore {
  const m = new Map<string, unknown>();
  return {
    getAny: async (k) => m.get(k),
    putAny: async (k, v) => void m.set(k, v),
    get: async (k) => (m.get(k) instanceof Uint8Array ? (m.get(k) as Uint8Array) : undefined),
    put: async (k, v) => void m.set(k, v.slice()),
    delete: async (k) => void m.delete(k),
    keys: async () => [...m.keys()],
  };
}

/** the adapter over a stand-in core: its parameters are the chain's, with the launch deposit fee */
async function view(o: { params: PoolParams; notes?: bigint[] }) {
  const notes = o.notes ?? [];
  const core = {
    on: () => () => {},
    sync: async () => {},
    poolParams: () => o.params,
    balance: () => ({ v2: { ready: notes.reduce((a, b) => a + b, 0n), maturing: [], lamports: 0n }, v1: { lamports: 0n } }),
    planPaymentTopUp: (x: { amountLamports: bigint; oneDoor?: boolean }) => planPaymentTopUp({ ...x, params: o.params, notes, rng: first }),
    oneDoorReach: () => oneDoorReach({ params: o.params, notes }),
    twoDoorReach: () => twoDoorReach({ params: o.params, notes }),
  } as unknown as StyxWallet;
  const live = await liveWallet({ core, chainParams: o.params, medium: {} as never, store: rawStore(), plug: { core, on: () => () => {}, sync: async () => {}, syncState: () => ({}) } as never });
  return live.view();
}

describe('verify8 L1: the screens see the deposit fee', () => {
  it('poolParams() carries depositFeeBps from the core, and none when the pool has none', async () => {
    expect((await view({ params: FEE })).poolParams().depositFeeBps).toBe(100n);
    expect((await view({ params: DEFAULT_POOL_PARAMS })).poolParams().depositFeeBps ?? 0n).toBe(0n);
  });

  it('the funding tab says what really stays: the door minted after its 1 % fee, less the payment and F', async () => {
    const v = await view({ params: FEE });
    const plan = fundingPlan(v, 4_000_000n);
    expect(plan).toMatchObject({ kind: 'door', door: 10_000_000n, fee: 100_000n });
    // devnet r3's line said 0.00535 SOL; 0.00525 SOL stayed
    if (plan.kind === 'door') expect(plan.keeps).toBe(mintedValue(10_000_000n, 100n) - 4_000_000n - FEE.F);
    if (plan.kind === 'door') expect(plan.keeps).toBe(5_250_000n);
  });

  it('a door whose minted value after the fee no longer covers the payment is not the one picked, and what stays is never negative', async () => {
    const v = await view({ params: FEE });
    // 0.00927 + F = 0.00992 SOL: under a 0.01 door, above what it mints after the fee (0.0099)
    const plan = fundingPlan(v, 9_270_000n);
    expect(plan.kind).toBe('door');
    if (plan.kind === 'door') {
      expect(plan.door).not.toBe(10_000_000n);
      expect(mintedValue(plan.door, 100n)).toBeGreaterThanOrEqual(9_270_000n + FEE.F);
      expect(plan.keeps >= 0n).toBe(true);
    }
    // next to a held 0.3 SOL note, 1.2955 SOL: a 1 SOL door covers it at face value with a usable change, not after its
    // fee (0.99 + 0.3 < 1.2955 + F): another door is picked
    const withNote = fundingPlan(await view({ params: FEE, notes: [300_000_000n] }), 1_295_500_000n);
    expect(withNote.kind).toBe('door');
    if (withNote.kind === 'door') {
      expect(withNote.door).not.toBe(SOL);
      expect(mintedValue(withNote.door, 100n) + 300_000_000n).toBeGreaterThanOrEqual(1_295_500_000n + FEE.F);
      expect(withNote.keeps >= 0n).toBe(true);
    }
    // framedesign-2026-10-20: beyond one door, two doors minted after their fees; beyond two, the most they add
    const minted5 = mintedValue(5n * SOL, 100n);
    expect(fundingPlan(v, 7n * SOL)).toEqual({ kind: 'doors', amount: 7n * SOL, doors: [5n * SOL, 5n * SOL], fee: 10n * SOL - 2n * minted5, keeps: 2n * minted5 - 7n * SOL - FEE.F });
    expect(fundingPlan(v, 9_990_000_000n)).toEqual({ kind: 'too-large', amount: 9_990_000_000n, reach: 2n * minted5 - FEE.F });
  });
});
