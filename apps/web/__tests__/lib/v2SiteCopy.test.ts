import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import en from '@/i18n/en';
import fr from '@/i18n/fr';

/**
 * The site's words around v2 (docs essentials, 2026-10-07): honest status, the wallet as it behaves now (founder point
 * 82: sends leave at once, a notice in quiet periods; own withdrawals keep their guard), the private route as it runs
 * on styx.cash (point 74), the code private since 2026-10-02, and the org's wording rules.
 */

function strings(o: unknown): string[] {
  if (typeof o === 'string') return [o];
  if (o && typeof o === 'object') return Object.values(o).flatMap(strings);
  return [];
}

describe('v2site: the status, the figures and the wording rules', () => {
  const all = [...strings(en.v2site), ...strings(fr.v2site)];

  it('no dash punctuation, no emoji, no banned property word', () => {
    for (const s of all) {
      expect(s).not.toMatch(/[–—]/);
      expect(s).not.toMatch(/\p{Extended_Pictographic}/u);
      expect(s).not.toMatch(/zero.knowledge|untraceab|unlinkab|trustless|impossible|128.bit|\bfirst\b|everlasting/i);
      expect(s).not.toMatch(/open.source|source.available|github/i);
    }
  });

  it('says devnet, the launch date and no external audit wherever it gives the status', () => {
    for (const d of [en.v2site, fr.v2site]) {
      for (const s of [d.status.body, d.footer.caveat, d.home.devnetShort, d.app.devnetBody, d.docs.statusBody]) {
        expect(s).toMatch(/devnet/i);
        if (s === d.footer.caveat) expect(s).not.toMatch(/beta|bêta/i);
        else expect(s).toMatch(/2026-10-07/);
        expect(s).toMatch(/externally audited|audit externe/i);
      }
    }
  });

  it('the home and the app lines never say v1 or v2 (founder 2026-10-04)', () => {
    for (const d of [en.v2site, fr.v2site]) {
      for (const s of [d.hero.desc3, d.home.devnetShort, d.app.devnetBody, d.footer.caveat, d.footer.changelog]) expect(s).not.toMatch(/\bv[12]\b/i);
    }
  });

  it('the speed figures are the measured ones, with their dates, and no "about 7 s"', () => {
    const n = en.v2site.docs.speedNote;
    for (const m of ['10 private sends', '10.16 s', '2026-10-15', 'W146', '30 payments', '20.0 s', '33.0 s', '2026-10-06', '32.5 s', '23.3 s', '24.4 s', '134 s', '2026-10-07']) expect(n).toContain(m);
    expect(en.v2site.docs.speedValue).toBe('9.01 s');
    expect(fr.v2site.docs.speedValue).toBe('9,01 s');
    expect(fr.v2site.docs.speedNote).toContain('2026-10-15');
    for (const s of all) expect(s).not.toMatch(/about 7 s|environ 7 s/);
  });

  it('point 82: the docs say sends leave at once and never claim protection against timing', () => {
    expect(en.v2site.docs.today3).toMatch(/Sends leave at once/);
    expect(en.v2site.docs.today3).toMatch(/could pair your payment with your deposit/);
    expect(fr.v2site.docs.today3).toMatch(/partent tout de suite/);
    for (const s of all) expect(s).not.toMatch(/protect(s|ed|ion)? (you )?against timing|hides? the timing/i);
    expect(en.v2site.docs.today4).toMatch(/own wallets keep their protection/);
  });

  it('points 83 and 84 as they ship on master: own withdrawals wait at most 12 minutes, deposits go one at a time', () => {
    expect(en.v2site.docs.today4).toMatch(/at most 12 minutes after your click, then sends anyway/);
    expect(en.v2site.docs.today4).not.toMatch(/spreads the withdrawal/);
    expect(fr.v2site.docs.today4).toMatch(/12 minutes au plus/);
    expect(en.v2site.docs.today8).toMatch(/1 to 6 hours apart/);
    expect(fr.v2site.docs.today8).toMatch(/1 à 6 heures/);
    for (const d of [en.v2.page, fr.v2.page]) expect(d.limit4Body).not.toMatch(/spreads them over time|les étale dans le temps/);
  });

  it('post-quantum is scoped to the records of a payment to a Styx address; the own records are computational', () => {
    for (const s of all.filter((x) => /post.?quanti/i.test(x))) expect(s).toMatch(/Styx address|adresse Styx/);
    expect(en.v2site.docs.built4).toMatch(/computational, not unconditional/);
  });
});

/**
 * Fixed envelopes and v2 parked (founder D72 and D73, 2026-11-30; privacy audit F8 and deploy audit of 2026-11-30):
 * the envelope lines say what V1 keeps (no payer wallet address in a payment) next to what it does not hide yet (a
 * payment right after adding money can be matched to its deposit by its timing, with the simulation figure and date);
 * the bench times say they are bench times; v2 is parked in the words only and its app stays open.
 */
describe('fixed envelopes and v2 parked (D72, D73, 2026-11-30)', () => {
  it('the envelope test lines pair the kept property with the timing residual, figure and date', () => {
    expect(en.v2site.hero.limits).toMatch(/no address of the wallet that paid/);
    expect(en.v2site.hero.limits).toMatch(/99\.89 %/);
    expect(en.v2site.hero.limits).toMatch(/simulation of 2026-11-27/);
    expect(en.v2site.hero.limits).toMatch(/matched to its deposit/);
    expect(fr.v2site.hero.limits).toMatch(/99,89 %/);
    expect(fr.v2site.hero.limits).toMatch(/simulation du 2026-11-27/);
    for (const d of [en.v2site, fr.v2site]) {
      for (const s of [d.hero.desc3, d.hero.limits, d.envelopes.how3]) expect(s).toMatch(/140 s/);
      for (const s of [d.hero.desc3, d.hero.limits, d.envelopes.how3]) expect(s).not.toMatch(/sender Phantom address|Phantom address for the sender|adresse Phantom de l’expéditeur/);
    }
  });

  it('the /enveloppes times say they come from one bench run, with its date', () => {
    expect(en.v2site.hero.details).toMatch(/29 November 2026/);
    expect(en.v2site.hero.details).toMatch(/single instrumented run/);
    expect(en.v2site.hero.details).toMatch(/test key, not a Phantom session/);
    expect(fr.v2site.hero.details).toMatch(/29 novembre 2026/);
    expect(fr.v2site.hero.details).toMatch(/banc d’essai/);
    for (const k of ['second', 'third'] as const) {
      expect(en.v2site.hero[k]).toMatch(/\(bench clock\)$/);
      expect(fr.v2site.hero[k]).toMatch(/\(horloge du banc\)$/);
    }
  });

  it('the status lines say v2 is parked and that its app stays open', () => {
    for (const s of [en.v2site.status.body, en.v2site.docs.statusBody, en.v2site.roadmap.v2Desc, en.v2site.app.devnetBody]) {
      expect(s).toMatch(/parked since 2026-11-30/i);
      expect(s).toMatch(/stays open/);
    }
    for (const s of [fr.v2site.status.body, fr.v2site.docs.statusBody, fr.v2site.roadmap.v2Desc, fr.v2site.app.devnetBody]) {
      expect(s).toMatch(/mise? de côté depuis le 2026-11-30/i);
      expect(s).toMatch(/reste ouvert/);
    }
    for (const d of [en.v2site, fr.v2site]) expect(d.roadmap.v2Desc).not.toMatch(/^(Live|En ligne)/);
    expect(en.v2site.roadmap.mainnetDesc).not.toMatch(/Mainnet is for v2 only/);
  });

  it('the roadmap says mainnet is for V1 fixed envelopes, with no date and no promise of timing (D78, 2026-11-30)', () => {
    expect(en.v2site.roadmap.mainnetDesc).toMatch(/^Mainnet is for V1 fixed envelopes \(founder decision D78, 2026-11-30\)\. No date is set, and these pages make no promise about when\./);
    expect(fr.v2site.roadmap.mainnetDesc).toMatch(/^Le mainnet est pour les enveloppes fixes V1 \(décision du fondateur D78, 2026-11-30\)\. Aucune date n’est fixée, et ces pages ne promettent rien sur le moment\./);
    // The original v1 pool: parked, on devnet as a fallback (founder decision, 2026-10-06); nothing sourced says more.
    expect(en.v2site.roadmap.mainnetDesc).toMatch(/ The original v1 pool stays on devnet as a fallback \(founder decision, 2026-10-06\)\.$/);
    expect(fr.v2site.roadmap.mainnetDesc).toMatch(/ Le pool v1 d’origine reste sur le devnet en solution de repli \(décision du fondateur, 2026-10-06\)\.$/);
    expect(en.v2site.status.body).toMatch(/The original v1 pool stays on devnet as a fallback \(founder decision, 2026-10-06\)\./);
    expect(fr.v2site.status.body).toMatch(/Le pool v1 d’origine reste sur le devnet en solution de repli \(décision du fondateur, 2026-10-06\)\./);
    for (const s of [en.v2site.roadmap.mainnetDesc, en.v2site.status.body, fr.v2site.roadmap.mainnetDesc, fr.v2site.status.body]) {
      expect(s).not.toMatch(/never goes to mainnet|will not go to mainnet|n’ira (jamais|pas) sur le mainnet/);
    }
    // The external review: not done, no date, and no longer tied to a mainnet deployment (2026-11-30).
    expect(en.roadmap.items.securityAudit.desc).toMatch(/\(79 confirmed findings, 1 critical\)\. Not done yet, and no date is set\.$/);
    expect(fr.roadmap.items.securityAudit.desc).toMatch(/\(79 constats confirmés, 1 critique\)\. Pas encore fait, et aucune date n’est fixée\.$/);
    for (const d of [en, fr]) expect(d.roadmap.items.securityAudit.desc).not.toMatch(/mainnet/);
    for (const d of [en.v2site, fr.v2site]) {
      expect(d.roadmap.mainnetDesc).not.toMatch(/\b20\d\d-\d\d-\d\d\b(?!\))|\b(Q[1-4]|quarter|trimestre|weeks?|semaines?|months?|mois)\b/i);
    }
  });

  it('the private-route lines say one operator runs both halves (/docs, and the send screens since D77, 2026-11-30)', () => {
    expect(en.v2site.docs.tor1).toMatch(/Styx runs both this site and the worker/);
    expect(fr.v2site.docs.tor1).toMatch(/Styx exploite ce site et le worker/);
    for (const k of ['routePrivate', 'routePrivateSiteReads'] as const) {
      expect(en.v2.send[k], k).toMatch(/Styx runs both\./);
      expect(fr.v2.send[k], k).toMatch(/Styx exploite les deux\./);
    }
  });

  it('names the original v1 pool wherever a visitor reads about v1 and mainnet, since V1 now names the envelopes (D78)', () => {
    const lines = [
      en.waitlist.cardStatusNote, en.waitlist.admissionBody, en.contentStatus.body, en.v2site.explorer.v1.lede,
      fr.waitlist.cardStatusNote, fr.waitlist.admissionBody, fr.contentStatus.body, fr.v2site.explorer.v1.lede,
    ];
    for (const s of lines) {
      expect(s).toMatch(/[Tt]he original v1 pool stays (deployed )?on devnet as a fallback|[Ll]e pool v1 d’origine reste (déployé )?sur le devnet en (solution de repli|secours)/);
      expect(s).not.toMatch(/v1 will not go to mainnet|v1 never goes to mainnet|n’ira (pas|jamais) sur (le )?mainnet/);
    }
    const pitch = readFileSync(path.resolve(__dirname, '../../app/demo/pitch/page.tsx'), 'utf8');
    expect(pitch).not.toMatch(/v1 will not go to mainnet/);
    expect(pitch).toMatch(/the original v1 pool stays on devnet as a fallback/);
  });

  it('the envelope screens no longer describe a privacy check that holds every send', () => {
    for (const s of [en.v2.topup.envelopeReady, en.v2.topup.netReady, en.v2.topup.netReadyCarries]) {
      expect(s).not.toMatch(/separate privacy check applies|also requires a privacy check/);
      expect(s).toMatch(/Low traffic does not hold a payment inside the pool/);
    }
    for (const s of [fr.v2.topup.envelopeReady, fr.v2.topup.netReady, fr.v2.topup.netReadyCarries]) {
      expect(s).not.toMatch(/distinct s’applique|sont soumis au contrôle/);
      expect(s).toMatch(/Un faible trafic ne retient pas/);
    }
    expect(en.v2.topup.publicLine).not.toMatch(/built not to show/);
    expect(fr.v2.topup.publicLine).not.toMatch(/faite pour ne pas montrer/);
  });
});

describe('the app and home v2 words after point 82 and the launch (2026-10-07)', () => {
  it('limit 4 no longer says the send is held', () => {
    for (const d of [en.v2.page, fr.v2.page]) {
      expect(d.limit4Body).not.toMatch(/holds the send|retient l’envoi|never sends such a payment silently/);
      expect(d.limit4Row3Value).not.toMatch(/held|retenu/);
    }
    expect(en.v2.page.limit4Body).toMatch(/Sends leave at once/);
  });

  it('limit 5 describes both routes as they run: the private route for everyone, Tor optional (2026-10-15)', () => {
    expect(en.v2.page.limit5Body).not.toMatch(/\.onion address of our relayer|no Tor address/);
    expect(en.v2.page.limit5Body).toMatch(/In Tor Browser, an optional second route/);
    expect(en.v2.page.limit5Body).toMatch(/Styx runs both/);
    expect(fr.v2.page.limit5Body).not.toMatch(/pas encore d’adresse Tor/);
    expect(fr.v2.page.limit5Body).toMatch(/une seconde route, facultative/);
  });

  it('the /docs Tor Browser section says the figures come from a Firefox with Tor Browser’s user agent', () => {
    expect(en.v2site.docs.tor5).toMatch(/not in Tor Browser itself/);
    expect(fr.v2site.docs.tor5).toMatch(/pas avec Tor Browser lui-même/);
    for (const d of [en.v2site.docs, fr.v2site.docs]) expect(d.tor1).toMatch(/Tor/);
  });

  it('the /docs Tor Browser section gives the storage test as measured and what the app does with nothing stored (2026-10-18)', () => {
    for (const d of [en.v2site.docs, fr.v2site.docs]) {
      for (const k of ['tor6', 'tor7', 'tor8'] as const) expect(d[k]).not.toMatch(/PENDING|prévue|planned/);
      expect(d.tor7).toMatch(/Tor Browser 15\.0\.25/);
      expect(d.tor7).toMatch(/2026-10-17/);
      expect(d.tor8).toMatch(/24/);
    }
    expect(en.v2site.docs.tor7).toMatch(/on Linux in a test container, not on Windows/);
    expect(fr.v2site.docs.tor7).toMatch(/sous Linux dans un conteneur de test, pas sous Windows/);
    expect(en.v2site.docs.tor6).toMatch(/not yet been measured on the real Tor network/);
    expect(en.v2site.docs.tor8).toMatch(/new, empty private balance/);
  });

  it('the v1 landing no longer offers the commands to rebuild the prover: the code is private since 2026-10-02', () => {
    expect(en.landing.how3).not.toMatch(/rebuild the prover/);
    expect(en.landing.how3).toMatch(/private since 2026-10-02/);
    expect(fr.landing.how3).toMatch(/privé depuis le 2026-10-02/);
  });
});
