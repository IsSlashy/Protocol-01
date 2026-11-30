// Ported on 2026-11-30 from the trial branch codex/devnet-enveloppes-20261129 (3f9db78c, packages/pool-core/test/claimLifetime.test.ts):
// imports point at the envelope runtime, or at the shared ../../src modules it imports itself.
/**
 * sdkv2-2026-10-17: a link payment lives 7 days past its maturity, then only the payer takes it back. t_exp is rounded
 * up to the hour grid, so the link tells its holder the hour it was made, not the checkpoint its payer planned at.
 */
import { describe, expect, it } from 'vitest';
import { CLAIM_EXPIRY_GRID_SLOTS, CLAIM_LIFETIME_SLOTS, claimExpiry } from '../src/claim';
import { DEFAULT_POOL_PARAMS as P } from '../src/constants';

const W = BigInt(P.windowSlots);
const SLOT_MS = 400n;

describe('claim lifetime (founder pick 2026-10-17: 7 days)', () => {
  it('is 7 days of 400 ms slots past the claim maturity, at most one hour more', () => {
    expect((CLAIM_LIFETIME_SLOTS * SLOT_MS) / 1000n).toBe(7n * 86_400n);
    expect((CLAIM_EXPIRY_GRID_SLOTS * SLOT_MS) / 1000n).toBe(3_600n);
    for (const cp of [0n, 1n, 750n, 8_999n, 9_000n, 123_456_789n, 380_000_123n]) {
      const t = claimExpiry(cp, W);
      expect(t - cp - W).toBeGreaterThanOrEqual(CLAIM_LIFETIME_SLOTS);
      expect(t - cp - W).toBeLessThan(CLAIM_LIFETIME_SLOTS + CLAIM_EXPIRY_GRID_SLOTS);
      expect(t % CLAIM_EXPIRY_GRID_SLOTS).toBe(0n);
    }
  });

  it('gives the same t_exp to every link planned within one hour of the grid, so it names no checkpoint', () => {
    const base = CLAIM_EXPIRY_GRID_SLOTS * 33_334n - W - CLAIM_LIFETIME_SLOTS; // cp + W + lifetime lands on a grid line
    const hour = new Set<bigint>();
    for (let cp = base + 1n; cp <= base + CLAIM_EXPIRY_GRID_SLOTS; cp += 750n) hour.add(claimExpiry(cp, W));
    expect(hour.size).toBe(1);
    expect(claimExpiry(base + CLAIM_EXPIRY_GRID_SLOTS + 1n, W)).toBe([...hour][0] + CLAIM_EXPIRY_GRID_SLOTS);
  });

  it('stays inside the circuit range for the claim (t_exp - t_hi - 1) and the take-back (t_lo - t_exp)', () => {
    // the claim branch's q < 2^40 (v2/vjs native.rs in_range); a claim at the creation's own window is the largest q
    const cp = 1n << 33n;
    const t = claimExpiry(cp, W);
    expect(t - (cp + W) - 1n).toBeLessThan(1n << 40n);
    expect(t - (cp + W) - 1n).toBeGreaterThanOrEqual(0n);
  });

  it('keeps an explicit test lifetime as given, unrounded', () => {
    expect(claimExpiry(10_000n, W, 1)).toBe(10_000n + W + 1n);
  });
});
