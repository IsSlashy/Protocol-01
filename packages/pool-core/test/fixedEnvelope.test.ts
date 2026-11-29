import { describe, expect, it } from 'vitest';
import { launchParams } from '../src/chain/admin';
import { DEFAULT_POOL_PARAMS, F, LAMPORTS_PER_SOL } from '../src/constants';
import { ENVELOPE_DENOMINATIONS_SOL, ENVELOPE_FUNDING_DOORS, ENVELOPE_NOTE_CAP, envelopeClaimAmount, isEnvelopeClaimAmount, isEnvelopeDenominationSol, isFixedEnvelopePool } from '../src/fixedEnvelope';

describe('fixed envelope era', () => {
  const profile = { ...DEFAULT_POOL_PARAMS, claimsOn: true, C_note: ENVELOPE_NOTE_CAP, doors: ENVELOPE_FUNDING_DOORS };
  it('quotes each face as integer lamports net of the claim fee', () => {
    const faces = [1, 2, 3, 4, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90, 95, 100];
    expect(ENVELOPE_DENOMINATIONS_SOL).toEqual(faces);
    for (const face of faces) {
      expect(envelopeClaimAmount(face, profile) - F).toBe(BigInt(face) * LAMPORTS_PER_SOL);
      expect(isEnvelopeClaimAmount(envelopeClaimAmount(face, profile), profile)).toBe(true);
    }
    for (const value of [0, 1.5, 6, 101, Infinity, NaN]) {
      expect(() => envelopeClaimAmount(value, profile)).toThrow();
    }
    expect(isEnvelopeDenominationSol('1')).toBe(false);
    expect(isEnvelopeClaimAmount(LAMPORTS_PER_SOL + F + 1n, profile)).toBe(false);
    expect(isEnvelopeClaimAmount(6n * LAMPORTS_PER_SOL + F, profile)).toBe(false);
    expect(() => envelopeClaimAmount(100, DEFAULT_POOL_PARAMS)).toThrow();
  });
  it('recognizes only the native SOL profile with claims enabled and all funding doors in order', () => {
    expect(isFixedEnvelopePool(profile)).toBe(true);
    for (const changed of [DEFAULT_POOL_PARAMS, { ...profile, claimsOn: false }, { ...profile, a: 1n },
      { ...profile, F: F + 1n }, { ...profile, doors: [...profile.doors].reverse() }]) {
      expect(isFixedEnvelopePool(changed)).toBe(false);
    }
    const params = launchParams({ fixedEnvelopes: true });
    expect(params[2]).toBe(ENVELOPE_NOTE_CAP);
    expect(params[13]).toBeGreaterThanOrEqual(params[2]);
    expect(params.slice(20)).toEqual([1n, 6n, ...ENVELOPE_FUNDING_DOORS, 0n, 0n, 0n, 0n]);
    expect(launchParams()[2]).toBe(DEFAULT_POOL_PARAMS.C_note);
    expect(() => launchParams({ fixedEnvelopes: true, claims: 0n })).toThrow();
  });
});
