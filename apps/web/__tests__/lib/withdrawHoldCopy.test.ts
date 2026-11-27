import { describe, expect, it } from 'vitest';
import { OWN_EXIT_CAP_MAX_SECONDS, OWN_EXIT_CAP_MIN_SECONDS } from '@protocol-01/pool-core';
import en from '@/i18n/en';
import fr from '@/i18n/fr';

/**
 * framedesign-2026-10-20 (founder go): the withdrawal to the user's own wallet is held for other withdrawals until a
 * limit pool-core draws between OWN_EXIT_CAP_MIN_SECONDS and OWN_EXIT_CAP_MAX_SECONDS after the click. The copy said
 * "up to about 10 minutes" while lisavideo's devnet take f2 measured 11 min 56 s. Every sentence that states the
 * bound, in the frame and in /app, EN and FR, says the constant's maximum.
 *
 * D50 (founder 2026-11-19): that bound is the exit guard's, for money past its hold. A withdrawal of money just added
 * is under the hold and no sentence promises it minutes: the sentences below that speak of money just added say it
 * is held, and the hold's own words about the own withdrawal (hold.add.ownExit) name no minutes at all.
 */
const MAX = OWN_EXIT_CAP_MAX_SECONDS / 60;
const sentences: [string, string][] = [
  ['en v2.send.ownCapExits', en.v2.send.ownCapExits],
  ['en v2.send.ownCapCrowd', en.v2.send.ownCapCrowd],
  ['en v2.page.limit4Body', en.v2.page.limit4Body],
  ['en v2.embed.withdrawLine', en.v2.embed.withdrawLine],
  ['en v2.embed.withdrawLineTitle', en.v2.embed.withdrawLineTitle],
  ['en v2site.docs.today4', en.v2site.docs.today4],
  ['fr v2.send.ownCapExits', fr.v2.send.ownCapExits],
  ['fr v2.send.ownCapCrowd', fr.v2.send.ownCapCrowd],
  ['fr v2.page.limit4Body', fr.v2.page.limit4Body],
  ['fr v2.embed.withdrawLine', fr.v2.embed.withdrawLine],
  ['fr v2.embed.withdrawLineTitle', fr.v2.embed.withdrawLineTitle],
  ['fr v2site.docs.today4', fr.v2site.docs.today4],
];

describe('D50: no sentence says a withdrawal of money just added leaves within minutes', () => {
  for (const [lang, d] of [['en', en], ['fr', fr]] as const) {
    it(`${lang}: the hold's words about the own withdrawal name no minutes; the site says that such a withdrawal is held, and keeps the minutes for money past its hold`, () => {
      expect(d.hold.add.ownExit).not.toMatch(/minutes|\d/);
      expect(d.hold.add.ownExit).toMatch(lang === 'en' ? /held the same way/ : /retenu de la même façon/);
      // D60: the minutes come back for one withdrawal only, the one to the wallet the deposit was made from
      expect(d.hold.add.ownExitBack).toMatch(lang === 'en' ? /that same wallet without the hold/ : /ce même wallet sans attente/);
      expect(d.hold.add.ownExitBack).toContain('{minutes} minutes');
      expect(d.hold.own.exempt).toContain('{minutes} minutes');
      // the site: held first, then the 12 minutes, said of money past its hold only
      const site = d.v2site.docs.today4;
      const heldAt = site.search(lang === 'en' ? /are held like payments while the money was just added/ : /sont retenus comme les paiements tant que l’argent vient d’être ajouté/);
      const pastAt = site.search(lang === 'en' ? /Once the money is past its hold/ : /Une fois l’attente terminée/);
      const minutesAt = site.indexOf('12 minutes');
      expect(heldAt).toBeGreaterThanOrEqual(0);
      expect(pastAt).toBeGreaterThan(heldAt);
      expect(minutesAt).toBeGreaterThan(pastAt);
      const limit = d.v2.page.limit4Body;
      expect(limit.indexOf('12 minutes')).toBeGreaterThan(limit.search(lang === 'en' ? /from money past its hold keep their protection/ : /dont l’attente est terminée gardent leur protection/));
    });
  }
});

describe('the withdrawal hold, said as the bound pool-core draws', () => {
  it('the bound is a whole number of minutes, above the least', () => {
    expect(Number.isInteger(MAX)).toBe(true);
    expect(OWN_EXIT_CAP_MIN_SECONDS).toBeLessThan(OWN_EXIT_CAP_MAX_SECONDS);
  });
  for (const [key, s] of sentences)
    it(`${key} states ${MAX} minutes, never "about 10"`, () => {
      expect(s).toContain(`${MAX} minutes`);
      expect(s).not.toMatch(/about 10 minutes|10 minutes environ|dizaine de minutes/);
    });
});
