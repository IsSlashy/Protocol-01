import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Part 5 of the hold lane (2026-11-27), copy review C2: the hold on money just added is built on a branch and NOT
 * released. Part 4 had written it into the standing sections of the docs as what v2 does. No test pinned the docs:
 * this one does, for the status only. The hold's statements live under "Not released yet" in the changelog; the
 * standing sections say what is released and point to it; the hackathon sheet says so too. When the hold ships, that
 * heading takes its date and this test changes with it, in the same commit.
 */
const doc = (name: string) => readFileSync(path.resolve(__dirname, '../../../../docs', name), 'utf8');
const section = (text: string, heading: string) => {
  const at = text.indexOf(`## ${heading}`);
  expect(at, heading).toBeGreaterThanOrEqual(0);
  const end = text.indexOf('\n## ', at + 3);
  return text.slice(at, end < 0 ? undefined : end);
};

describe('the docs say the hold is not released yet', () => {
  const changelog = doc('CHANGELOG-v2.md');
  const entry = section(changelog, 'Not released yet: the hold on money just added');

  it('the changelog has the entry, as drafts, with what it rests on and no claim of a launch or of use', () => {
    expect(entry).toMatch(/not on devnet, not read by counsel/);
    expect(entry).toMatch(/Every sentence here is a draft/);
    for (const part of [/Money you just added is held/, /your whole balance is held again, older money included/, /One confirmation sends one withdrawal or move/, /with no limit to the wait/, /a payment made in parts is counted part by part/, /A withdrawal to the very wallet a deposit was made from is not held/, /A wallet that funded your deposit wallet, the wallet you connected and an address you paid before are held like any payee/]) expect(entry).toMatch(part);
    // the figures are simulations, said so, with their date and their log
    expect(entry).toMatch(/in simulation only/);
    expect(entry).toMatch(/2026-11-19, internal log p4\/fg-adversary\.json/);
    expect(entry).toMatch(/Nothing was measured on a live pool/);
    expect(entry).not.toMatch(/[–—]|\p{Extended_Pictographic}/u);
    expect(entry).not.toMatch(/perfect|audited|untraceable|unlinkable|anonymous|guarantee|launched|live on mainnet|users? (use|rely)|\bpeople\b/i);
  });

  it('part 6 (D63, D64, D65; 2026-11-28): the entry says the queue, the take-back of own money only, the public estimate and the interim answer for a request, and no longer that any payment can be sent at once', () => {
    expect(entry).toMatch(/\*\*A payment from money under its hold is queued with one click\.\*\*/);
    expect(entry).toMatch(/A payment to someone else \(an address, a request, a link\) is never sent before its hold ends: no screen offers it, and the core refuses it/);
    expect(entry).toMatch(/\*\*Only your own money can leave sooner, after a confirmation\.\*\*/);
    expect(entry).toMatch(/\*\*An arrival estimate, from public traffic only\.\*\*/);
    expect(entry).toMatch(/never your deposit, its time, the count since it or the hold's secrets/);
    expect(entry).toMatch(/It is an estimate, not a promise/);
    expect(entry).toMatch(/This is an interim answer to an open question/);
    expect(entry).not.toMatch(/You can always send at once|at once after the confirmation|or at once if you confirm|A payment sent at once/);
    // the white paper and the claims say the same, still under "not released yet"
    const wp = doc('WHITEPAPER-v2.md');
    expect(wp).not.toMatch(/unless you confirm that you want it sent at once/);
    expect(wp).toMatch(/a payment to someone else is never sent sooner, and only your own withdrawal or move can be/);
    const claims = doc('CLAIMS-v2.md');
    expect(claims).not.toMatch(/or leaves at once after a confirmation|for a withdrawal sent at once after the confirmation|only as a send the user confirms/);
  });

  it('the standing sections say what is released today, and point to the entry', () => {
    const adds = section(changelog, 'What v2 adds over v1');
    expect(adds).toMatch(/\*\*Sends leave at once\.\*\* No send waits for a crowd\./);
    expect(adds).toMatch(/The hold on money just added, not released yet \(see above\), changes this for money just added/);
    expect(adds).not.toMatch(/is held until a secret number/);
    const limits = section(changelog, 'Known limits');
    expect(limits).toMatch(/Timing\. Sends leave at once\./);
    expect(limits).toMatch(/not released yet, see above/);
    // copy review C4: the crowd is counted in wallets
    for (const s of [adds, limits]) expect(s).not.toMatch(/few people deposited|Below 20 people/);
  });

  it('the hackathon sheet and the claims say it too', () => {
    expect(doc('HACKATHON.md')).toMatch(/a hold on money just added is built against this and is not released yet/);
    const claims = doc('CLAIMS-v2.md');
    for (const w of ['W14', 'W75', 'W76', 'W78']) {
      const row = claims.split('\n').find((l) => l.startsWith(`| ${w} |`));
      expect(row, w).toBeDefined();
      expect(row!, w).toMatch(/not released yet/i);
    }
    expect(doc('WHITEPAPER-v2.md')).toMatch(/this hold is built and not released yet; today every send leaves at once/);
  });
});
