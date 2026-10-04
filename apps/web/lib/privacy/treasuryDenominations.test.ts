import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseContributionRef, resolveContributionPool } from './paymentBinding';
import {
  inventoryDenominations,
  leavesSpecFor,
  mintedClaimDenomination,
  mintedDenominationSuffix,
  pickInventoryDenomination,
} from './treasuryDenominations';

afterEach(() => vi.unstubAllEnvs());

describe('the treasury serves the 0.1, 1 and 10 SOL pools, each with its own stock (founder 2026-10-04 point 3)', () => {
  it('reads one value as before and a list with the default first', () => {
    vi.stubEnv('P01_TREASURY_NOTE_DENOMINATION', '');
    expect(inventoryDenominations(0.1)).toEqual([0.1]);
    vi.stubEnv('P01_TREASURY_NOTE_DENOMINATION', '1');
    expect(inventoryDenominations(0.1)).toEqual([1]);
    vi.stubEnv('P01_TREASURY_NOTE_DENOMINATION', '1, 0.1,10,10,-3,x');
    expect(inventoryDenominations(0.1)).toEqual([1, 0.1, 10]);
  });

  it('accepts only a served denomination', () => {
    vi.stubEnv('P01_TREASURY_NOTE_DENOMINATION', '0.1,1,10');
    expect(pickInventoryDenomination(undefined, 1)).toBe(0.1);
    expect(pickInventoryDenomination(10, 1)).toBe(10);
    expect(pickInventoryDenomination('1', 1)).toBe(1);
    expect(pickInventoryDenomination(100, 1)).toBeNull();
    expect(pickInventoryDenomination('lots', 1)).toBeNull();
  });

  it('keeps leaf indices per pool: a plain list belongs to the default pool only', () => {
    vi.stubEnv('P01_TREASURY_NOTE_DENOMINATION', '1,0.1,10');
    vi.stubEnv('P01_TREASURY_NOTE_LEAVES', '83-200');
    expect(leavesSpecFor(1, 0.1)).toBe('83-200');
    expect(leavesSpecFor(0.1, 0.1)).toBe('');
    expect(leavesSpecFor(10, 0.1)).toBe('');
    vi.stubEnv('P01_TREASURY_NOTE_LEAVES', '0.1=1-5;1=83-200;10=0,2');
    expect(leavesSpecFor(0.1, 0.1)).toBe('1-5');
    expect(leavesSpecFor(1, 0.1)).toBe('83-200');
    expect(leavesSpecFor(10, 0.1)).toBe('0,2');
    expect(leavesSpecFor(100, 0.1)).toBe('');
  });

  it('lands a contribution in the pool it names, the default one when it names none, never a pool not served', () => {
    vi.stubEnv('P01_TREASURY_NOTE_DENOMINATION', '1,0.1,10');
    expect(resolveContributionPool('SOL', 10)?.denomination).toBe(10);
    expect(resolveContributionPool('SOL', 0.1)?.denomination).toBe(0.1);
    expect(resolveContributionPool('SOL')?.denomination).toBe(1);
    expect(resolveContributionPool('SOL', 100)).toBeUndefined();
    expect(parseContributionRef({ token: 'SOL', leafIndex: 4, denomination: 10 })).toEqual({ token: 'SOL', leafIndex: 4, denomination: 10 });
    expect(parseContributionRef({ token: 'SOL', leafIndex: 4 })).toEqual({ token: 'SOL', leafIndex: 4 });
    expect(parseContributionRef({ token: 'SOL', leafIndex: 4, denomination: 'x' })).toBeNull();
  });

  it('binds a minted claim to its denomination, the legacy shape meaning the default one', () => {
    vi.stubEnv('P01_TREASURY_NOTE_DENOMINATION', '1,0.1,10');
    expect(`payment:SIG${mintedDenominationSuffix(1, 0.1)}`).toBe('payment:SIG');
    expect(`payment:SIG${mintedDenominationSuffix(10, 0.1)}`).toBe('payment:SIG|d=10');
    expect(mintedClaimDenomination('payment:SIG', 0.1)).toBe(1);
    expect(mintedClaimDenomination('paid-ref', 0.1)).toBe(1);
    expect(mintedClaimDenomination('payment:SIG|d=10', 0.1)).toBe(10);
    expect(mintedClaimDenomination('payment:SIG|d=0.1', 0.1)).toBe(0.1);
  });
});
