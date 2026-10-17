import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * sdkv2-2026-10-17: /app opens a partner balance from its words (PayV2Live partnerBalance.open). Its whole setup is
 * deps the page already built, so the shape is checked on the source: in memory only, never this balance's v1 notes,
 * from the words it is given, and never inside a partner frame.
 */
const SRC = readFileSync(path.resolve(__dirname, '../../lib/v2/live/PayV2Live.tsx'), 'utf8');
const block = SRC.slice(SRC.indexOf('partnerRef.current = async (words)'), SRC.indexOf('// plug and play: made or opened by pool-core'));

describe('the partner balance /app opens', () => {
  it('is restored from the words given, in a memory store, with no v1 notes, and only outside a frame', () => {
    expect(block.length).toBeGreaterThan(100);
    expect(SRC).toMatch(/if \(!frameStore\)\s*\n\s*partnerRef\.current = async \(words\)/);
    expect(block).toMatch(/const mem = memoryRawStore\(\);/);
    expect(block).toMatch(/restorePrivateBalance\(\{ deps: \{ \.\.\.deps, v1Notes: \(\) => \[\], mirror: watchedMirror \}, storage: mem,[^\n]*, words \}\)/);
    expect(block).not.toMatch(/idbStore\(balanceStoreName|EARLIER_STORE/);
    expect(SRC).toMatch(/partnerBalance: frameStore\s*\n?\s*\? null/);
  });
});
