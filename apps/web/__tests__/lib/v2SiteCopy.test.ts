import { describe, expect, it } from 'vitest';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import { GUARD_THRESHOLD, HOLD_COUNT_MAX } from '@protocol-01/pool-core';

/**
 * The site's words around v2 (docs essentials, 2026-10-07): honest status, the wallet as it behaves now (founder point
 * 82: sends leave at once, a notice in quiet periods; own withdrawals keep their guard), the private route as it runs
 * on styx.cash (point 74), the code private since 2026-10-02, and the org's wording rules.
 *
 * D56 (founder 2026-11-19): the lines the hold on money just added makes false are rewritten as DRAFTS for counsel
 * (today3, today4, limit 4 and its rows): money just added is held, the user's own withdrawal included (D50); money
 * past its hold leaves at once. The pins below follow them.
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
        expect(s).toMatch(/2026-10-07/);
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

  it('part 5 (2026-11-27): the sentences the review found still false are gone, and the site says the whole balance, the one exemption, the limit of parts and that a large payment has no limit', () => {
    const { docs } = en.v2site;
    const frDocs = fr.v2site.docs;
    // C1: no sentence says that a send funded by a deposit leaves after that deposit, or "as soon as" its checkpoint
    expect(docs.today8).not.toMatch(/leaves after that one deposit/);
    expect(docs.today8).toMatch(/A send that begins by adding money is held like any payment from money just added/);
    expect(frDocs.today8).not.toMatch(/part après ce dépôt/);
    for (const d of [en, fr]) for (const s of [d.v2.schedule.waitingDeposit, d.v2.schedule.waitingDepositIn]) expect(s).not.toMatch(/leaves as soon as|départ dès que/);
    expect(en.v2.schedule.waitingDeposit).toMatch(/That money is then held, like any money just added/);
    expect(fr.v2.schedule.waitingDeposit).toMatch(/Cet argent est ensuite retenu/);
    expect(en.hold.add.lead).not.toMatch(/for a while leaves at once/);
    expect(en.hold.add.lead).toMatch(/The hold of a large payment can last much longer/);
    // C3: the whole balance, older money included
    for (const s of [docs.today3, en.v2.page.limit4Body]) expect(s).toMatch(/your whole balance is held again, older money included/);
    for (const s of [frDocs.today3, fr.v2.page.limit4Body]) expect(s).toMatch(/tout votre solde est de nouveau retenu, argent plus ancien compris/);
    // C4: a count of wallets is not a count of people
    expect(frDocs.today4).not.toMatch(/peu de gens/);
    // D59: no limit to the wait of a large payment; review F1: what is added up, and what is not
    expect(en.v2.page.limit4Body).toMatch(/That wait has no limit/);
    expect(en.v2.page.limit4Body).toMatch(/counts the amount together with what this balance already sent to that address/);
    expect(en.v2.page.limit4Body).toMatch(/a payment made in parts is counted part by part/);
    expect(fr.v2.page.limit4Body).toMatch(/Cette attente n’a pas de limite/);
    expect(fr.v2.page.limit4Body).toMatch(/compté fois par fois/);
    // D60: the one exemption, as built: the wallet the deposit was made from, never "a wallet that funded"
    for (const s of [docs.today4, en.v2.page.limit4Body]) expect(s).toMatch(/a withdrawal to the very wallet a deposit was made from is (not held|the one exception to the hold)/i);
    expect(docs.today4).toMatch(/A deposit made through a one-time address was made by that address, not by your wallet/);
    expect(frDocs.today4).toMatch(/Une exception : un retrait vers le portefeuille même depuis lequel un dépôt a été fait n’est pas retenu/);
    // the partner frame's withdrawal line: the 12 minutes are for money the balance received; money added to it is held
    expect(en.v2.embed.withdrawLineTitle).toMatch(/Money added to this balance itself is held first/);
    expect(fr.v2.embed.withdrawLineTitle).toMatch(/L’argent ajouté à ce solde lui-même est d’abord retenu/);
  });

  it('point 82 with the hold (D56 draft, 2026-11-19): the docs say money past its hold leaves at once, money just added is held, and never claim protection against timing', () => {
    // what leaves at once is said with its condition; the bare "Sends leave at once" is gone (the hold makes it false)
    expect(en.v2site.docs.today3).toMatch(/A payment from money that is past its hold leaves at once/);
    expect(en.v2site.docs.today3).not.toMatch(/^Sends leave at once/);
    expect(en.v2site.docs.today3).toMatch(/A payment from money you just added is held until a secret number of other wallets \(at most 40\) have added money and a secret length of time has passed/);
    expect(en.v2site.docs.today3).toMatch(/days or weeks/);
    // D63, D64 (founder 2026-11-28): a held payment is queued and a payment to someone else is never sent sooner
    expect(en.v2site.docs.today3).toMatch(/One click queues a payment from it: Styx sends it by itself when the hold ends, while Styx is open on this device/);
    expect(en.v2site.docs.today3).toMatch(/A payment to someone else is never sent before its hold ends/);
    expect(fr.v2site.docs.today3).toMatch(/Un paiement vers quelqu’un d’autre ne part jamais avant la fin de son attente/);
    expect(en.v2site.docs.today3).toMatch(/could pair your payment with your deposit/);
    expect(fr.v2site.docs.today3).toMatch(/dont l’attente est terminée part tout de suite/);
    expect(fr.v2site.docs.today3).toMatch(/est retenu jusqu’à ce qu’un nombre secret d’autres wallets \(40 au plus\)/);
    for (const s of all) expect(s).not.toMatch(/protect(s|ed|ion)? (you )?against timing|hides? the timing/i);
    // D50: the own withdrawal of money just added is held like a payment; past its hold it keeps its protection
    expect(en.v2site.docs.today4).toMatch(/are held like payments while the money was just added/);
    expect(en.v2site.docs.today4).toMatch(/anyone who reads the chain may then match the withdrawal to your deposit/);
    expect(en.v2site.docs.today4).toMatch(/Once the money is past its hold, withdrawals to your own wallets keep their protection/);
    expect(fr.v2site.docs.today4).toMatch(/sont retenus comme les paiements tant que l’argent vient d’être ajouté/);
    // a count of wallets is never called people in the two rewritten paragraphs
    for (const d of [en.v2site.docs, fr.v2site.docs]) for (const s of [d.today3, d.today4]) expect(s).not.toMatch(/people|personnes/);
    // no promise, no figure of odds, no date for the end of a hold
    for (const d of [en.v2site.docs, fr.v2site.docs]) for (const s of [d.today3, d.today4]) expect(s).not.toMatch(/cannot be (linked|matched)|guarantee|garanti|perfect|parfait|audited|audité|\d ?%/i);
  });

  it('part 6 (D63, D64, D65; 2026-11-28): no sentence of the docs or of the app\'s limits offers to send a payment to someone else at once; only the user\'s own money is taken back, after a confirmation; a request paid with money added after it is said plainly', () => {
    const d = en.v2site.docs;
    const f = fr.v2site.docs;
    for (const s of [d.today3, d.today4, d.today8, en.v2.page.limit4Body, en.v2.page.limit4Row1Value]) expect(s).not.toMatch(/You can always send at once|at once if you confirm|sent at once|send at once/);
    for (const s of [f.today3, f.today4, f.today8, fr.v2.page.limit4Body, fr.v2.page.limit4Row1Value]) expect(s).not.toMatch(/envoyer tout de suite|tout de suite si vous le confirmez|envoyé tout de suite/);
    expect(d.today4).toMatch(/Only a withdrawal to the wallet you connected, or to a wallet you deposited from, can be taken back before its hold ends/);
    expect(d.today4).toMatch(/A withdrawal to a wallet you withdrew to before, or to a wallet that funded your deposits, waits for its hold like a payment/);
    expect(f.today4).toMatch(/Seul un retrait vers le portefeuille connecté, ou vers un portefeuille depuis lequel vous avez déposé, peut être repris avant la fin de son attente/);
    expect(d.today8).toMatch(/it is queued and leaves once the hold ends\. A request cannot be paid that way/);
    expect(f.today8).toMatch(/il est mis en file d’attente et part à la fin de l’attente\. Une demande ne peut pas être payée ainsi/);
    expect(en.v2.page.limit4Body).toMatch(/A payment to someone else is never sent before its hold ends; only your own money can leave sooner, after a confirmation/);
    expect(fr.v2.page.limit4Body).toMatch(/Un paiement vers quelqu’un d’autre ne part jamais avant la fin de son attente ; seul votre propre argent peut partir plus tôt, après une confirmation/);
    // D63: the queue leaves only while the app is open, with an estimate made of public traffic
    for (const s of [d.today3, en.v2.page.limit4Body]) expect(s).toMatch(/while Styx is open on this device, and shows a rough estimate of when, made from public traffic only/);
    for (const s of [f.today3, fr.v2.page.limit4Body]) expect(s).toMatch(/tant que Styx est ouvert sur cet appareil, et montre une estimation grossière du moment, faite à partir du seul trafic public/);
    // D65 (open, the interim): the plain statement, no promise of a later way
    expect(en.v2.page.limit4Body).toMatch(/so the app does not queue such a payment: to pay a request privately, the money must already be in your balance before the request/);
    expect(fr.v2.page.limit4Body).toMatch(/pour payer une demande en privé, l’argent doit déjà être dans votre solde avant la demande/);
  });

  it('the figures of the rewritten lines are the core\'s: at most 40 other wallets, 20 for the notice', () => {
    expect(HOLD_COUNT_MAX).toBe(40);
    expect(GUARD_THRESHOLD).toBe(20);
    for (const s of [en.v2site.docs.today3, en.v2.page.limit4Body, en.v2.page.limit4Row2Value]) expect(s).toContain(`at most ${HOLD_COUNT_MAX}`);
    for (const s of [fr.v2site.docs.today3, fr.v2.page.limit4Body, fr.v2.page.limit4Row2Value]) expect(s).toContain(`${HOLD_COUNT_MAX} au plus`);
    expect(en.v2site.docs.today3).toContain(`Below ${GUARD_THRESHOLD},`);
    expect(en.v2.page.limit4Row3Key).toContain(`fewer than ${GUARD_THRESHOLD} wallets`);
    expect(fr.v2.page.limit4Row3Key).toContain(`moins de ${GUARD_THRESHOLD} wallets`);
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

describe('the app and home v2 words after point 82 and the launch (2026-10-07)', () => {
  it('limit 4 with the hold (D56 draft, 2026-11-19): money just added is held, money past its hold leaves at once; the crowd notice still never holds a send', () => {
    for (const d of [en.v2.page, fr.v2.page]) {
      // the crowd notice of point 82 is still a notice: nothing says the guard holds a send for a small crowd
      expect(d.limit4Body).not.toMatch(/holds the send|retient l’envoi|never sends such a payment silently/);
      expect(d.limit4Row3Value).not.toMatch(/held|retenu/);
    }
    expect(en.v2.page.limit4Body).toMatch(/^Money you just added is held: a payment or a withdrawal from it waits until/);
    expect(en.v2.page.limit4Body).not.toMatch(/unless you confirm/);
    expect(en.v2.page.limit4Body).toMatch(/One click queues such a payment/);
    expect(en.v2.page.limit4Body).toMatch(/Money past its hold leaves at once/);
    expect(en.v2.page.limit4Body).not.toMatch(/(^|\. )Sends leave at once/);
    expect(fr.v2.page.limit4Body).toMatch(/^L’argent que vous venez d’ajouter est retenu/);
    expect(fr.v2.page.limit4Body).toMatch(/L’argent dont l’attente est terminée part tout de suite/);
    // what a withdrawal taken back sooner gives up is said (D64: only the user's own money leaves sooner)
    expect(en.v2.page.limit4Body).toMatch(/a withdrawal taken back sooner has no hold against that/);
    // D53's wording and D57's limit are stated: the count is of wallets able to pay; a request issued again is a new one
    expect(en.v2.page.limit4Body).toMatch(/The hold counts only the wallets that could pay the amount, so a large payment can stay held much longer than a small one/);
    expect(en.v2.page.limit4Body).toMatch(/a receiver, or a partner site, that sends its request again in another form starts a new one/);
    expect(fr.v2.page.limit4Body).toMatch(/un destinataire, ou un site partenaire, qui renvoie sa demande sous une autre forme en commence une nouvelle/);
    // the three rows are about the hold first, then the notice
    expect(en.v2.page.limit4Row1Value).toBe('held; queued, it leaves when the hold ends');
    expect(fr.v2.page.limit4Row1Value).toBe('retenu ; mis en file d’attente, il part à la fin de l’attente');
    expect(en.v2.page.limit4Row3Value).toBe('a one-line notice, the send leaves at once');
    for (const d of [en.v2.page, fr.v2.page]) expect(`${d.limit4Body} ${d.limit4Row1Key} ${d.limit4Row1Value} ${d.limit4Row2Key} ${d.limit4Row2Value} ${d.limit4Row3Key}`).not.toMatch(/people|personnes|cannot be (linked|matched)|guarantee|garanti|perfect|parfait|audited|audité|[–—]/i);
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

  it('wallet-2026-11-04: the docs say what words mode and the one-time address do (plan review W2, W3)', () => {
    const d = en.v2site.docs;
    const f = fr.v2site.docs;
    // W2: nothing needs a wallet extension any more, Tor Browser included; the labels are the app's own
    expect(d.tor4).not.toMatch(/You need a Solana wallet extension|cannot be used in Tor Browser/);
    expect(f.tor4).not.toMatch(/Il vous faut une extension|ne peut pas servir/);
    for (const label of [en.v2.words.useWithout, en.v2.words.open, en.v2.words.newBalance]) expect(d.today10).toContain(label);
    for (const label of [fr.v2.words.useWithout, fr.v2.words.open, fr.v2.words.newBalance]) expect(f.today10).toContain(label);
    expect(d.tor4).toContain(en.v2.words.open);
    expect(f.tor4).toContain(fr.v2.words.open);
    expect(d.tor8).toContain(en.v2.words.close);
    expect(f.tor8).toContain(fr.v2.words.close);
    // W3: the deposit by default, its exact extra (pool-core oneTimeFunding: 5,000 + 310 + 469 lamports), the public
    // transfer, the fallback by its label, the spacing that also covers one-time addresses
    expect(d.today9).toMatch(/one-time address, not from your wallet/);
    expect(d.today9).toMatch(/0\.000005779 SOL/);
    expect(f.today9).toMatch(/0,000005779 SOL/);
    expect(d.today9).toMatch(/public, like any transfer/);
    expect(d.today9).toContain(en.v2.fund.useWallet);
    expect(f.today9).toContain(fr.v2.fund.useWallet);
    expect(d.today9).toContain(en.v2.fund.finish);
    expect(f.today9).toContain(fr.v2.fund.finish);
    expect(d.today8).toMatch(/one-time addresses are spaced the same way/);
    // founder 2026-11-04 (Q7, document only): a funded address that never deposited is known only on its device
    expect(d.today9).toMatch(/Finish a deposit before you restore your balance on another device/);
    expect(d.today9).toMatch(/known only on the device that made it/);
    expect(f.today9).toMatch(/Terminez un dépôt avant de restaurer votre solde sur un autre appareil/);
    expect(f.today9).toMatch(/connue que de l’appareil qui l’a créée/);
    expect(d.depositNote).toMatch(/one-time address whose funding transfer is public too/);
    // the /pay page and its note in /app no longer say a wallet is the only way
    for (const k of ['next', 'appFixed', 'appOpen', 'appAddress'] as const) {
      expect(en.v2.payPage[k]).toMatch(/without one/);
      expect(fr.v2.payPage[k]).toMatch(/sans wallet/);
    }
  });
});
