import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import en from '@/i18n/en';
import fr from '@/i18n/fr';

// founder 2026-10-17: with the switch on, the connect card's fold says what v2 costs, not the v1 fees and P01 key.
describe('the connect fold, v2 wording', () => {
  it('gives the v2 fees with their source date and drops the v1 terms', () => {
    for (const d of [en.v2.connect.detail, fr.v2.connect.detail]) {
      expect(d).toMatch(/0[.,]00065 SOL/);
      expect(d).toMatch(/1 ?%/);
      expect(d).toMatch(/2026-10-04/);
      expect(d).not.toMatch(/0[.,]3 ?%|operator|opérateur|P01|subscription|abonnement|denomination|dénomination/i);
      expect(d).not.toMatch(/—|–/);
    }
  });
  it('is what PayApp shows when the switch is on', () => {
    const src = readFileSync(join(__dirname, '../../../components/pay/PayApp.tsx'), 'utf8');
    expect(src).toContain('t(isStyxV2() ? "v2.connect.detailSummary" : "pay.connect.detailSummary")');
    expect(src).toContain('t(isStyxV2() ? "v2.connect.detail" : "pay.connect.detail")');
  });
});
