/**
 * W-7 (audit 2026-12-04, founder 2026-12-07): no deposit before the 24 words are noted.
 * Run: cd apps/web && pnpm exec vitest run --config vitest.pool.config.mts lib/pay-v2/wordsFirst.test.ts
 */
import { describe, expect, it } from 'vitest';
import { askPersistentStorage, assertWordsFirst, needsWordsFirst, WORDS_FIRST_CODE } from './wordsFirst';

const pb = (wordsNoted: unknown, cannotOpen = false) => ({ cannotOpen, backup: () => ({ wordsNoted: wordsNoted as boolean, urgent: false }) });

describe('the words before the first deposit', () => {
  it('a balance whose words are not noted must wait; one whose words are noted does not', () => {
    expect(needsWordsFirst(pb(false))).toBe(true);
    expect(needsWordsFirst(pb(true))).toBe(false);
  });

  it('no private balance view (the earlier setup, words typed back at creation) is not held', () => {
    expect(needsWordsFirst(null)).toBe(false);
    expect(needsWordsFirst(undefined)).toBe(false);
    expect(() => assertWordsFirst(null)).not.toThrow();
  });

  it('anything but a plain true holds the deposit: a balance that cannot open, a throwing read, a truthy non-boolean', () => {
    expect(needsWordsFirst(pb(true, true))).toBe(true);
    expect(needsWordsFirst({ backup: () => { throw new Error('locked'); } })).toBe(true);
    expect(needsWordsFirst(pb(1))).toBe(true);
    expect(needsWordsFirst(pb('1'))).toBe(true);
    expect(needsWordsFirst(pb(undefined))).toBe(true);
  });

  it('the refusal carries the code the screens translate, and passes once the words are noted', () => {
    let noted = false;
    const b = { backup: () => ({ wordsNoted: noted }) };
    let code: unknown = null;
    try { assertWordsFirst(b); } catch (e) { code = (e as { code?: string }).code; }
    expect(code).toBe(WORDS_FIRST_CODE);
    expect(code).toBe('words-first');
    noted = true;
    expect(() => assertWordsFirst(b)).not.toThrow();
  });

  it('persistent storage: unsupported without the API, granted when already persisted with no second ask, else the browser answer', async () => {
    expect(await askPersistentStorage(undefined)).toBe('unsupported');
    expect(await askPersistentStorage({})).toBe('unsupported');
    expect(await askPersistentStorage({ storage: {} })).toBe('unsupported');
    let asked = 0;
    expect(await askPersistentStorage({ storage: { persisted: async () => true, persist: async () => { asked++; return false; } } })).toBe('granted');
    expect(asked).toBe(0);
    expect(await askPersistentStorage({ storage: { persisted: async () => false, persist: async () => { asked++; return true; } } })).toBe('granted');
    expect(asked).toBe(1);
    expect(await askPersistentStorage({ storage: { persist: async () => false } })).toBe('refused');
    expect(await askPersistentStorage({ storage: { persist: async () => { throw new Error('x'); } } })).toBe('refused');
    expect(await askPersistentStorage({ storage: { persisted: async () => { throw new Error('x'); }, persist: async () => true } })).toBe('refused');
  });
});
