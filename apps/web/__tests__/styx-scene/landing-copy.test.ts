import { describe, expect, it } from 'vitest';
import en from '@/i18n/en';
import fr from '@/i18n/fr';

/**
 * The landing's words after the redesign of 2026-09-29, held to what the
 * claims survey of that redesign asked (D:\Protocol-01-HQ\frontends\redesign,
 * claims.md A to E): Spizz's front end promised that "no one can link the
 * two"; this page says what a chain reader sees, what this deployment knows,
 * and that timing can still pair a spend with its payment on a quiet pool.
 */

type Dict = typeof en;
const locales: [string, Dict][] = [
  ['en', en],
  ['fr', fr as unknown as Dict],
];

/** Every string the landing and its chrome show that this redesign wrote. */
function landingStrings(d: Dict): string[] {
  return [
    ...Object.values(d.landing),
    d.hero.desc3,
    d.homeSimple.sdkLine,
    d.footer.brandLine,
    d.footer.caveat,
    d.footer.extensionPaused,
  ];
}

describe('the landing says what the deployment knows', () => {
  it('has the same keys in both locales', () => {
    expect(Object.keys(fr.landing).sort()).toEqual(Object.keys(en.landing).sort());
  });

  // The landing's exchange admission (landing.exchange) and the line under the
  // pool (landing.poolIssuer) were removed on 2026-10-02 in the
  // spizz/landing-tweaks PR, and their two checks with them; /app still says
  // the older note is this deployment's (pay.page.trustBody). Up for review.

  it('keys the stealth addresses from the Ed25519 wallet wherever it names ML-KEM', () => {
    for (const [name, d] of locales) {
      for (const s of landingStrings(d)) {
        if (/ML-KEM/.test(s)) expect(s, `${name}: ${s}`).toMatch(/Ed25519/);
      }
    }
  });

  it('makes none of the forbidden claims and prints no leaf number', () => {
    for (const [name, d] of locales) {
      for (const s of landingStrings(d)) {
        expect(s, `${name}: ${s}`).not.toMatch(
          /zero[\s-]?knowledge|untraceable|intra[cç]able|trustless|\bfirst\b|128[\s-]?bits?|open[\s-]?source|no one can link|nobody can link|personne ne peut|without leaving a trail/i,
        );
        expect(s, `${name}: ${s}`).not.toMatch(/post[\s-]?quant/i);
        expect(s, `${name}: ${s}`).not.toMatch(/\b(leaf|feuille)\s*\d/i);
      }
    }
  });

  // Founder 2026-10-20: the footer and the hero agree on test SOL (Spizz's cleanup had dropped it from the
  // footers), with the switch on or off; and the v1 points no longer say "built to be verified, not believed"
  // beside a private code base.
  it('the hero and the footer both say test SOL, v1 and v2', () => {
    expect(en.footer.caveat).toMatch(/test SOL/);
    expect(fr.footer.caveat).toMatch(/SOL de test/);
    expect(en.v2site.footer.caveat).toMatch(/Test SOL/);
    expect(fr.v2site.footer.caveat).toMatch(/SOL de test/);
    expect(en.v2.hero.desc4).toMatch(/test SOL/);
    expect(fr.v2.hero.desc4).toMatch(/SOL de test/);
  });

  it('does not ask to be verified next to a private code base', () => {
    for (const [name, d] of locales) {
      expect(d.landing.how3, name).not.toMatch(/verified, not believed|vérifié, pas cru/i);
      expect(d.landing.how3, name).toMatch(/2026-10-02/);
    }
  });

  it('says devnet means test SOL, and that no external audit exists', () => {
    expect(en.hero.desc3).toMatch(/test SOL only/);
    expect(en.footer.caveat).toMatch(/no real funds/);
    expect(en.footer.caveat).toMatch(/Not externally audited/);
    expect(fr.hero.desc3).toMatch(/SOL de test/);
    expect(fr.footer.caveat).toMatch(/Pas d’audit externe/);
  });

  it('no longer tells a developer the published SDKs can shield', () => {
    expect(en.homeSimple.sdkLine).toMatch(/pool calls are not in the published SDKs yet/i);
    // And the merchant buttons are said to need the paused extension (review, 2026-09-30).
    expect(en.homeSimple.sdkLine).toMatch(/wallet extension, which is paused/);
    expect(fr.homeSimple.sdkLine).toMatch(/extension de portefeuille, qui est en pause/);
    expect(fr.homeSimple.sdkLine).toMatch(/ne sont pas encore dans les SDK publiés/);
  });
});
