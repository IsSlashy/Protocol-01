/**
 * sdkv2-2026-10-17: a partner site's frame keeps a private balance of its own, made from the user's balance by
 * styx.cash/app (partnerBalanceWords). The user's 24 words bring it back on any device; it gives back nothing else.
 */
import { describe, expect, it } from 'vitest';
import { msFromWords, newMasterSecret, partnerBalanceWords, wordsOf } from '../src/keys.js';
import { platformCsprng } from '../src/rng.js';
import { toHex } from '../src/felt.js';

const windows = (b: Uint8Array) => new Set(Array.from({ length: b.length - 7 }, (_, i) => toHex(b.subarray(i, i + 8))));
const shareWindow = (a: Uint8Array, b: Uint8Array) => [...windows(a)].some((w) => windows(b).has(w));

describe('partner balances (SDK v2 frames)', () => {
  const main = wordsOf(newMasterSecret(platformCsprng));

  it('are 24 valid words, the same from the same words on any device, one per integrator', () => {
    const a = partnerBalanceWords(main, 'loofta');
    expect(a).toHaveLength(24);
    expect(() => msFromWords(a)).not.toThrow();
    expect(partnerBalanceWords([...main], 'loofta')).toEqual(a);
    expect(partnerBalanceWords(main, 'test')).not.toEqual(a);
    expect(partnerBalanceWords(wordsOf(newMasterSecret(platformCsprng)), 'loofta')).not.toEqual(a);
  });

  it('share nothing with the user own secret nor with each other', () => {
    const ms = msFromWords(main);
    const lo = msFromWords(partnerBalanceWords(main, 'loofta'));
    const te = msFromWords(partnerBalanceWords(main, 'test'));
    expect(shareWindow(ms, lo)).toBe(false);
    expect(shareWindow(ms, te)).toBe(false);
    expect(shareWindow(lo, te)).toBe(false);
    // a partner balance's own words are no route back: deriving again from them gives yet another balance
    expect(partnerBalanceWords(partnerBalanceWords(main, 'loofta'), 'loofta')).not.toEqual(main);
  });

  it('take integrator ids only, never a loader folder or a loose spelling', () => {
    for (const id of ['', 'a', 'Loofta', 'v2', 'v10', 'pair', '1abc', 'loofta/x', 'a'.repeat(33)]) {
      expect(() => partnerBalanceWords(main, id), id).toThrow(/integrator id/);
    }
    expect(() => partnerBalanceWords(main, 'v2shop')).not.toThrow();
  });
});
