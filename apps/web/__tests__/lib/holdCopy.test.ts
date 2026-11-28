import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { HOLD_FORCE_ACK } from '@protocol-01/pool-core';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import { holdEn, holdFr } from '@/i18n/hold';

/**
 * The words of the hold (i18n/hold.ts): drafts for counsel, held to the rules of that file's header. Every sentence a
 * user reads about the hold is in that one file, in English and in French. Part 6 (D63, D64, founder 2026-11-28): the
 * queue and its estimate ({days}, the one new figure), and the take-back of the user's own money; no sentence offers
 * to send a payment to someone else before its hold ends.
 */

function leaves(o: unknown, prefix = ''): [string, string][] {
  return Object.entries(o as Record<string, unknown>).flatMap(([k, v]) => (typeof v === 'string' ? [[`${prefix}${k}`, v] as [string, string]] : leaves(v, `${prefix}${k}.`)));
}
const EN = leaves(holdEn);
const FR = leaves(holdFr);
const ALL = [...EN.map(([k, v]) => [`en ${k}`, v] as const), ...FR.map(([k, v]) => [`fr ${k}`, v] as const)];

describe('the hold\'s words, one file, two languages', () => {
  it('are mounted as `hold` in both dictionaries, with the same keys', () => {
    expect(en.hold).toBe(holdEn);
    expect(fr.hold).toBe(holdFr);
    expect(FR.map(([k]) => k)).toEqual(EN.map(([k]) => k));
    expect(EN.length).toBeGreaterThan(40);
  });

  it('carry no figure of their own: every number on screen is a placeholder read from pool-core', () => {
    for (const [k, v] of ALL) expect(v.replace(/\{[a-z]+\}/g, ''), k).not.toMatch(/\d/);
    const placeholders = new Set(ALL.flatMap(([, v]) => v.match(/\{[a-z]+\}/g) ?? []));
    // {missing} and {deposit}: the amounts of the payment on screen (the one-go lines); {days}: the estimate (D63)
    expect([...placeholders].sort()).toEqual(['{days}', '{deposit}', '{minutes}', '{missing}', '{n}', '{name}', '{of}'].sort());
    // only the estimate carries {days}, and only the one-go line to an address carries {deposit}
    expect(ALL.filter(([, v]) => v.includes('{days}')).map(([k]) => k)).toEqual(['en queue.estimate', 'fr queue.estimate']);
    expect(ALL.filter(([, v]) => v.includes('{deposit}')).map(([k]) => k)).toEqual(['en send.shortHeld', 'fr send.shortHeld']);
    for (const d of [holdEn, holdFr]) {
      // D54: the line shown by default carries no figure and no placeholder; the count is its own sentence
      expect(d.line.held).not.toMatch(/\{|\d/);
      expect(d.line.count).toContain('{n}');
      expect(d.line.count).toContain('{of}');
      expect(d.add.how).toContain('{of}');
      // D50: no sentence promises minutes for money just added. {minutes} is the exit guard's limit: money past its
      // hold (own.*), and what a forced payout may still wait (force.exitWait)
      expect(d.add.ownExit).not.toMatch(/\{minutes\}|minutes/);
    }
    // D60: and the one withdrawal the hold does not hold, to the wallet that made the deposit (own.exempt, add.ownExitBack)
    expect(ALL.filter(([, v]) => v.includes('{minutes}')).map(([k]) => k).sort()).toEqual(
      ['en add.ownExitBack', 'en force.exitWait', 'en own.exempt', 'en own.held', 'en own.heldLinked', 'fr add.ownExitBack', 'fr force.exitWait', 'fr own.exempt', 'fr own.held', 'fr own.heldLinked'],
    );
    // only the count sentence carries {n}
    expect(ALL.filter(([, v]) => v.includes('{n}')).map(([k]) => k)).toEqual(['en line.count', 'fr line.count']);
  });

  it('D50: taking money back to the user\'s own wallet is said to be held the same way, before the deposit and in the dialog', () => {
    expect(holdEn.add.how).toMatch(/to pay someone or to go to another wallet of yours/);
    expect(holdFr.add.how).toMatch(/pour payer quelqu’un ou pour aller vers un autre de vos wallets/);
    expect(holdEn.add.ownExit).toMatch(/held the same way/);
    expect(holdEn.add.ownExit).toMatch(/anyone who reads the chain may then match the withdrawal to your deposit/);
    expect(holdFr.add.ownExit).toMatch(/retenu de la même façon/);
    expect(holdEn.force.giveUpOwn).toMatch(/anyone who reads the chain may link it to your deposit by its time and its amount/);
    expect(holdFr.force.giveUpOwn).toMatch(/quiconque lit la chaîne pourrait le relier à votre dépôt par son heure et son montant/);
    // the default line names both ways out of the balance
    expect(holdEn.line.held).toMatch(/payments and withdrawals wait/);
    expect(holdFr.line.held).toMatch(/les paiements et les retraits attendent/);
  });

  it('D53 (wording): the detail says the count depends on the amount, beside a payment and on the balance card', () => {
    expect(holdEn.line.amountPayment).toMatch(/the count is of wallets that could pay this amount/);
    expect(holdEn.line.amountPayment).toMatch(/a large payment can be held much longer than a small one/);
    expect(holdFr.line.amountPayment).toMatch(/le compte est celui des wallets qui pourraient payer ce montant/);
    expect(holdEn.line.amountBalance).toMatch(/only the wallets that could pay its amount count/);
    expect(holdFr.line.amountBalance).toMatch(/seuls comptent les wallets qui pourraient payer son montant/);
  });

  it('D60: the one exception is said as it is built: the very wallet the deposit was made from, the minutes of the exit guard, and not a deposit made through a one-time address', () => {
    expect(holdEn.add.ownExitBack).toMatch(/money deposited straight from a wallet can go back to that same wallet without the hold/);
    expect(holdEn.add.ownExitBack).toMatch(/waits \{minutes\} minutes at most/);
    expect(holdEn.add.ownExitBack).toMatch(/A deposit made through a one-time address is not in that case/);
    expect(holdFr.add.ownExitBack).toMatch(/peut revenir vers ce même wallet sans attente/);
    expect(holdFr.add.ownExitBack).toMatch(/Un dépôt fait par une adresse à usage unique n’est pas dans ce cas/);
    expect(holdEn.own.exempt).toMatch(/goes back to the wallet this money was added from/);
    expect(holdEn.own.exempt).toMatch(/is not held: it waits \{minutes\} minutes at most, then leaves/);
    expect(holdFr.own.exempt).toMatch(/n’est donc pas retenu\. Il attend \{minutes\} minutes au plus, puis part/);
    // it never says that a funder, the connected wallet or "your own wallet" in general is exempt
    for (const d of [holdEn, holdFr]) expect(`${d.add.ownExitBack} ${d.own.exempt}`).not.toMatch(/funded|financé|connected|connecté|your own wallet|votre propre wallet/i);
  });

  it('D59: old money has words of its own, on the line and in the dialog: the amount is what holds it, and sending now lets the amount narrow down who paid; never that it is without risk', () => {
    expect(holdEn.line.heldOld).toMatch(/past the time part of its hold/);
    expect(holdEn.line.heldOld).toMatch(/too few other wallets that could pay this amount have added money so far/);
    expect(holdFr.line.heldOld).toMatch(/trop peu d’autres wallets capables de payer ce montant ont ajouté de l’argent/);
    expect(holdEn.force.giveUpOwnOld).toMatch(/anyone who reads the chain sees an amount that few other wallets could have paid/);
    expect(holdFr.force.giveUpOwnOld).toMatch(/quiconque lit la chaîne voit un montant que peu d’autres wallets auraient pu payer/);
    for (const d of [holdEn, holdFr]) {
      // no figure, no count, no placeholder: D54 holds for old money as for any
      for (const v of [d.line.heldOld, d.force.giveUpOwnOld]) expect(v).not.toMatch(/\{|\d/);
      // and no word that says the send is without risk, or that the time made it so
      expect(`${d.line.heldOld} ${d.force.giveUpOwnOld}`).not.toMatch(/safe|sûr\b|no risk|sans risque|nothing to fear|only the amount|seul le montant/i);
    }
  });

  it('D54: the warning not to share is about the count, and sits with it', () => {
    expect(holdEn.line.share).toMatch(/Do not share this count, or a screenshot of it/);
    expect(holdFr.line.share).toMatch(/Ne partagez pas ce compte/);
  });

  it('carry no dash used as punctuation, no emoji, and none of the words Styx does not use', () => {
    for (const [k, v] of ALL) {
      expect(v, k).not.toMatch(/[–—]/);
      expect(v, k).not.toMatch(/\p{Extended_Pictographic}/u);
      expect(v, k).not.toMatch(/perfect|parfait|audited|audité|untraceable|intraçable|unlinkable|anonym|impossible|guarantee|garanti|\btor\b|\bv[12]\b|100 ?%/i);
      // no promise about the outcome of a wait, and no date or duration of the hold
      expect(v, k).not.toMatch(/cannot be (linked|matched|found)|ne peut pas être (relié|retrouvé)|safe|sûr\b|private again/i);
      expect(v, k).not.toMatch(/\b(hours?|heures?|minutes?) (left|restantes?)\b|countdown|compte à rebours/i);
    }
  });

  it('never call a count of wallets a count of people, except to say that it is not one', () => {
    for (const [k, v] of ALL) {
      if (k.endsWith('line.notPeople')) continue;
      expect(v, k).not.toMatch(/\{n\}[^.]*\b(people|persons?|users?|personnes|utilisateurs)\b/i);
      expect(v, k).not.toMatch(/\{of\}[^.]*\b(people|persons?|users?|personnes|utilisateurs)\b/i);
    }
    expect(holdEn.line.notPeople).toMatch(/not a number of people/);
    expect(holdFr.line.notPeople).toMatch(/pas un nombre de personnes/);
  });

  it('D64: the take-back says first what the user gives up (anyone who reads the chain may link the withdrawal to the deposit); no sentence offers to send a payment to someone else sooner', () => {
    expect(holdEn.force.giveUpOwn.indexOf('anyone who reads the chain may link it to your deposit')).toBeGreaterThan(0);
    // French says "pourrait" where English says "may" (copy review F3)
    expect(holdFr.force.giveUpOwn).toMatch(/quiconque lit la chaîne pourrait le relier à votre dépôt par son heure et son montant/);
    expect(holdEn.add.force).toMatch(/A payment to someone else is never sent before its hold ends/);
    expect(holdEn.own.takeBack).toBe('Take it back now');
    expect(holdFr.own.takeBack).toBe('Le reprendre maintenant');
    for (const [k, v] of ALL) expect(v, k).not.toMatch(/Send now|Envoyer maintenant|send it now|l’envoyer maintenant/);
    for (const [k, v] of FR) expect(v, k).not.toMatch(/destinataire peut (le )?relier|la retenue|\bfonds\b|depuis vous\b/);
    // "a short while ago" is false after a hold of weeks (copy review M3): no hold sentence dates the deposit
    for (const [k, v] of ALL) expect(v, k).not.toMatch(/short while ago|il y a peu/i);
    // the one who holds and picks the secrets is Styx, never "your wallet" (copy review M1)
    for (const [k, v] of ALL) expect(v, k).not.toMatch(/your wallet (holds|picks|also waits|chose)|votre wallet (retient|choisit|attend)/i);
    // "may", never "will" and never "cannot": the copy states the risk, not an outcome
    for (const d of [holdEn, holdFr]) expect(`${d.force.giveUpOwn} ${d.force.giveUpMove} ${d.send.forcedReadyOwn}`).not.toMatch(/\bwill\b|\bva\b|certain/i);
    // the buttons name what they do; none is called a recommendation
    for (const d of [holdEn, holdFr])
      expect(`${d.force.confirm} ${d.force.cancelOwn} ${d.force.confirmMove} ${d.force.cancelMove} ${d.own.takeBack} ${d.move.nowButton} ${d.queue.button} ${d.queue.buttonOwn}`).not.toMatch(/recommend|conseill|safe|sûr|anyway|quand même/i);
  });

  it('the confirmed sentence is pool-core\'s own, shown as it is; French readers get its meaning beside it', () => {
    // (part 5, D59: "the money I added", true of old money too)
    expect(HOLD_FORCE_ACK).toBe('send now: this payment can be matched to the money I added');
    // copy review C5: for a withdrawal and a move the gloss says what "this payment" is, in both languages
    expect(holdEn.force.sentenceGlossOwn).toMatch(/"this payment" is this withdrawal/);
    expect(holdEn.force.sentenceGlossMove).toMatch(/"this payment" is this move/);
    expect(holdFr.force.sentenceGlossOwn).toMatch(/ce retrait peut être relié à l’argent que j’ai ajouté/);
    expect(holdFr.force.sentenceGlossMove).toMatch(/ce déplacement peut être relié à l’argent que j’ai ajouté/);
    // French names the two balances of a move apart
    expect(holdFr.force.giveUpMove).toMatch(/l’autre solde/);
    expect(holdFr.force.giveUpMove).toMatch(/le solde ouvert ici/);
    expect(holdFr.force.cancelOwn).toBe('Garder le retrait retenu');
    expect(holdFr.force.cancelMove).toBe('Garder le déplacement retenu');
    for (const [k, v] of ALL) expect(v, k).not.toContain(HOLD_FORCE_ACK);
  });

  it('say before the deposit that the hold has no fixed end and can last days or weeks, and never name a date', () => {
    expect(holdEn.add.length).toMatch(/no fixed end/);
    expect(holdEn.add.length).toMatch(/days or weeks/);
    expect(holdFr.add.length).toMatch(/pas de fin fixe/);
    expect(holdEn.add.request).toMatch(/never ready for that request/);
    // part 6 (D47 x D64, reading (a)): the one-go request line says the request cannot be paid that way at all
    expect(holdEn.send.oneGoRequest).toMatch(/never be ready for it: this request cannot be paid that way/);
    expect(holdFr.send.oneGoRequest).toMatch(/il ne serait jamais prêt pour elle, et cette demande ne peut pas être payée ainsi/);
    // the request rule's limit is said (security review M1): only requests shown on this device
    expect(holdEn.add.request).toMatch(/only knows the requests shown to it on this device/);
    expect(holdFr.add.request).toMatch(/que les demandes qui lui ont été montrées sur cet appareil/);
    // the one-go request screen speaks with one voice (copy review H1): nothing in it says "leaves by itself"
    for (const d of [holdEn, holdFr]) expect(`${d.send.shortRequest} ${d.send.oneGoRequest}`).not.toMatch(/by itself|de lui-même|part seul|schedule|programm/i);
  });

  it('D63: the queue says it is queued, that it leaves by itself only while Styx is open, and gives an estimate as an estimate, made of public traffic only', () => {
    expect(holdEn.queue.line).toMatch(/^Queued\. Styx sends it by itself when the hold ends\.$/);
    expect(holdFr.queue.line).toMatch(/^En file d’attente\./);
    expect(holdEn.queue.open).toMatch(/only leave while Styx is open on this device/);
    expect(holdFr.queue.open).toMatch(/que si Styx est ouvert sur cet appareil/);
    expect(holdEn.queue.estimate).toBe('Estimated: within about {days} days.');
    expect(holdFr.queue.estimate).toMatch(/^Estimation : .*\{days\} jours environ\.$/);
    for (const d of [holdEn, holdFr]) expect(d.queue.noEstimate).not.toMatch(/\{|\d/);
    expect(holdEn.queue.how).toMatch(/in the past week/);
    expect(holdEn.queue.how).toMatch(/does not use your deposit or the hold's secrets/);
    expect(holdEn.queue.how).toMatch(/an estimate, not a promise/);
    expect(holdFr.queue.how).toMatch(/pas une promesse/);
    // the buttons queue; they never say "now"
    for (const d of [holdEn, holdFr]) expect(`${d.queue.button} ${d.queue.buttonOwn}`).not.toMatch(/now|maintenant/i);
  });

  it('the hold is spoken of in the screens only through this file (no sentence about it written in a component)', () => {
    const dir = path.resolve(__dirname, '../../components/pay/v2');
    for (const f of ['HoldLine.tsx', 'ForceSendDialog.tsx', 'AddMoney.tsx', 'HeldMove.tsx']) {
      const src = readFileSync(path.join(dir, f), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
      // JSX text: anything between > and < that holds a letter and is not an expression
      const text = [...src.matchAll(/>([^<>{}]*[A-Za-z][^<>{}]*)</g)].map((m) => m[1].trim()).filter(Boolean);
      expect(text, f).toEqual([]);
    }
    expect(readdirSync(dir)).toContain('HoldLine.tsx');
  });
});
