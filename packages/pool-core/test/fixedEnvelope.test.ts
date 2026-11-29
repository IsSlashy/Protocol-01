import { describe, expect, it } from 'vitest';
import { launchParams } from '../src/chain/admin';
import { DEFAULT_POOL_PARAMS, F, LAMPORTS_PER_SOL } from '../src/constants';
import { ENVELOPE_DENOMINATIONS_SOL, ENVELOPE_FUNDING_DOORS, ENVELOPE_NOTE_CAP, depositFaceForValue, depositNoteValue, envelopeClaimAmount, envelopeDepositQuote, isEnvelopeClaimAmount, isEnvelopeDenominationSol, isFixedEnvelopePool, isNetEnvelopePool } from '../src/fixedEnvelope';

describe('fixed envelope era', () => {
  const profile = { ...DEFAULT_POOL_PARAMS, claimsOn: true, C_note: ENVELOPE_NOTE_CAP, doors: ENVELOPE_FUNDING_DOORS };
  it('quotes the first send separately from the treasury levy for exactly the nine public doors', () => {
    const p = { ...profile, depositFeeBps: 100n };
    expect(envelopeDepositQuote(LAMPORTS_PER_SOL, p)).toEqual({
      face: 1_000_000_000n, noteValue: 1_000_650_000n, fee: 10_000_000n, total: 1_010_650_469n,
    });
    for (const face of ENVELOPE_FUNDING_DOORS) {
      const quote = envelopeDepositQuote(face, p);
      expect(quote.noteValue - F).toBe(face);
      expect(depositFaceForValue(quote.noteValue, p)).toBe(face);
      expect(depositFaceForValue(face - face * 125n / 10_000n, p)).toBe(face);
    }
    expect(envelopeDepositQuote(100n * LAMPORTS_PER_SOL, p).noteValue).toBe(p.C_note);
    const six = { ...p, doors: p.doors.filter(d => d === LAMPORTS_PER_SOL || d >= 5n * LAMPORTS_PER_SOL) };
    expect(isNetEnvelopePool(six)).toBe(false);
    expect(depositNoteValue(LAMPORTS_PER_SOL, six)).toBe(990_000_000n);
    for (const bad of [six, { ...p, C_note: p.C_note - 1n }, { ...p, depositFeeBps: 501n }, { ...p, depositFeeBps: undefined }]) {
      expect(() => envelopeDepositQuote(LAMPORTS_PER_SOL, bad)).toThrow();
    }
    expect(() => envelopeDepositQuote(15n * LAMPORTS_PER_SOL, p)).toThrow();
    expect(envelopeDepositQuote(LAMPORTS_PER_SOL, { ...p, depositFeeBps: 0n }).fee).toBe(0n);
  });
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
  it('recognizes both exact native SOL envelope tables, preserving the six-door configuration', () => {
    const legacyDoors = [1n, 5n, 10n, 20n, 50n, 100n].map(sol => sol * LAMPORTS_PER_SOL);
    expect(isFixedEnvelopePool(profile)).toBe(true);
    expect(isFixedEnvelopePool({ ...profile, doors: legacyDoors })).toBe(true);
    for (const changed of [DEFAULT_POOL_PARAMS, { ...profile, claimsOn: false }, { ...profile, a: 1n },
      { ...profile, F: F + 1n }, { ...profile, doors: [...profile.doors].reverse() },
      { ...profile, doors: legacyDoors.slice(0, -1) }, { ...profile, doors: [...legacyDoors, 2n * LAMPORTS_PER_SOL] },
      { ...profile, doors: profile.doors.map(door => door === 3n * LAMPORTS_PER_SOL ? 4n * LAMPORTS_PER_SOL : door) }]) {
      expect(isFixedEnvelopePool(changed)).toBe(false);
    }
  });
  it('initializes new envelope pools with nine ordered doors in the ten wire slots', () => {
    const expected = [1n, 2n, 3n, 4n, 5n, 10n, 20n, 50n, 100n].map(sol => sol * LAMPORTS_PER_SOL);
    expect(ENVELOPE_FUNDING_DOORS).toEqual(expected);
    const params = launchParams({ fixedEnvelopes: true });
    expect(params).toHaveLength(32);
    expect(params[2]).toBe(ENVELOPE_NOTE_CAP);
    expect(params[13]).toBeGreaterThanOrEqual(params[2]);
    expect(params.slice(20)).toEqual([1n, 9n, ...expected, 0n]);
    expect(launchParams()[2]).toBe(DEFAULT_POOL_PARAMS.C_note);
    expect(() => launchParams({ fixedEnvelopes: true, claims: 0n })).toThrow();
  });
});
