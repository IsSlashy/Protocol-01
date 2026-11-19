import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { HOLD_FORCE_ACK } from '@protocol-01/pool-core';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import { holdEn, holdFr } from '@/i18n/hold';

/**
 * The words of the hold (i18n/hold.ts): drafts for counsel, held to the rules of that file's header. Every sentence a
 * user reads about the hold is in that one file, in English and in French.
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
    expect([...placeholders].sort()).toEqual(['{minutes}', '{n}', '{name}', '{of}'].sort());
    for (const d of [holdEn, holdFr]) {
      expect(d.line.held).toContain('{n}');
      expect(d.line.held).toContain('{of}');
      expect(d.add.how).toContain('{of}');
      expect(d.add.ownExit).toContain('{minutes}');
    }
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

  it('the forced send says first what the user gives up: the receiver may link the payment to the deposit by time and amount', () => {
    expect(holdEn.force.giveUp).toMatch(/the receiver may link it to your deposit by its time and its amount/);
    expect(holdEn.force.giveUp).toMatch(/may learn which wallet paid them/);
    expect(holdFr.force.giveUp).toMatch(/le destinataire peut le relier à votre dépôt par son heure et son montant/);
    // "may", never "will" and never "cannot": the copy states the risk, not an outcome
    for (const d of [holdEn, holdFr]) expect(`${d.force.giveUp} ${d.send.forcedReady}`).not.toMatch(/\bwill\b|\bva\b|certain/i);
    // the two buttons name what they do; neither is called a recommendation
    for (const d of [holdEn, holdFr]) expect(`${d.force.confirm} ${d.force.cancel} ${d.force.cancelAfterRequest}`).not.toMatch(/recommend|conseill|safe|sûr|anyway|quand même/i);
  });

  it('the confirmed sentence is pool-core\'s own, shown as it is; French readers get its meaning beside it', () => {
    expect(HOLD_FORCE_ACK).toBe('send now: this payment can be matched to the money I just added');
    expect(holdEn.force.sentenceGloss).toBe('');
    expect(holdFr.force.sentenceGloss).toMatch(/ce paiement peut être relié aux fonds que je viens d’ajouter/);
    for (const [k, v] of ALL) expect(v, k).not.toContain(HOLD_FORCE_ACK);
  });

  it('say before the deposit that the hold has no fixed end and can last days or weeks, and never name a date', () => {
    expect(holdEn.add.length).toMatch(/no fixed end/);
    expect(holdEn.add.length).toMatch(/days or weeks/);
    expect(holdFr.add.length).toMatch(/pas de fin fixe/);
    expect(holdEn.add.request).toMatch(/never ready for that request/);
    expect(holdEn.send.oneGoRequest).toMatch(/never ready for this request/);
  });

  it('the hold is spoken of in the screens only through this file (no sentence about it written in a component)', () => {
    const dir = path.resolve(__dirname, '../../components/pay/v2');
    for (const f of ['HoldLine.tsx', 'ForceSendDialog.tsx', 'AddMoney.tsx']) {
      const src = readFileSync(path.join(dir, f), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
      // JSX text: anything between > and < that holds a letter and is not an expression
      const text = [...src.matchAll(/>([^<>{}]*[A-Za-z][^<>{}]*)</g)].map((m) => m[1].trim()).filter(Boolean);
      expect(text, f).toEqual([]);
    }
    expect(readdirSync(dir)).toContain('HoldLine.tsx');
  });
});
