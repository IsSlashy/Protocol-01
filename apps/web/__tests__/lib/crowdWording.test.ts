import { describe, expect, it } from 'vitest';
import en from '@/i18n/en';
import fr from '@/i18n/fr';

/**
 * privacy-2026-11 fix 6 (plan review P9): the guard now counts wallets, those first funded by one address counting as
 * one (pool-core crowdGroups). Every line that states a crowd figure says what it counts, in English and French; none
 * calls the figure people, since one person can hold many wallets.
 */
const QUALIFIER = { en: /first funded by one address count(?:ing)? as one/, fr: /financés au départ par une même adresse compt(?:ent|ant) pour un/ };
const lines = (d: typeof fr) => ({
  smallCrowd: d.v2.send.smallCrowd,
  smallAmountCrowd: d.v2.send.smallAmountCrowd,
  ownCapCrowd: d.v2.send.ownCapCrowd,
  requestTime: d.v2.links.requestTime,
  limit4Body: d.v2.page.limit4Body,
});

describe('privacy-2026-11 fix 6: the crowd lines say what they count', () => {
  for (const [lang, d] of [['en', en], ['fr', fr]] as const)
    for (const [k, s] of Object.entries(lines(d)))
      it(`${lang} ${k}: names the unit and the grouping, no dash`, () => {
        expect(s).toMatch(QUALIFIER[lang]);
        expect(s).not.toMatch(/[–—]/);
      });

  it('the figures are wallets, never people', () => {
    expect(en.v2.send.enteredMany.replace('{n}', '4')).toBe('4 wallets entered');
    expect(en.v2.links.depositedMany.replace('{n}', '4')).toBe('4 other wallets able to pay it deposited');
    expect(fr.v2.send.enteredMany.replace('{n}', '4')).toBe('4 wallets sont entrés');
    expect(fr.v2.links.depositedMany.replace('{n}', '4')).toBe('4 autres wallets capables de la payer ont déposé');
    for (const d of [en, fr]) for (const s of [d.v2.send.smallCrowd, d.v2.send.smallAmountCrowd, d.v2.send.enteredOne, d.v2.send.enteredMany, d.v2.links.depositedOne, d.v2.links.depositedMany]) expect(s).not.toMatch(/people|person|personnes?\b|monde/);
  });
});
