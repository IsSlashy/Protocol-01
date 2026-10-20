import { describe, expect, it } from 'vitest';
import en from '@/i18n/en';
import fr from '@/i18n/fr';

/**
 * The five lines that still read as v1 after the 2026-10-20 sync, rewritten by the founder's decision that day (EN and
 * FR together). Sources: README.md at 593ef8ed ("Status", "What Styx does", the v1 section for the audit),
 * docs/CHANGELOG-v2.md (2026-10-18, the partner frame), /sdk-demo's retired banner (2026-10-16).
 */
describe('the pages that read as v1 now say v2 (founder 2026-10-20)', () => {
  it('the roadmap names the audit as v1’s, and says no external one exists', () => {
    expect(en.roadmap.admissionBody).toBe(
      'Devnet only, test SOL, no real funds. Not externally audited. v1’s internal, AI-assisted audit reported 79 confirmed findings, 1 of them critical (README).',
    );
    expect(fr.roadmap.admissionBody).toMatch(/L’audit interne de la v1, assisté par IA, a relevé 79 constats confirmés, dont 1 critique/);
    for (const d of [en, fr]) expect(d.roadmap.admissionBody).not.toMatch(/only review so far|seul examen/);
  });

  it('the waitlist admission is the v2 status line and the quiet-pool limit', () => {
    expect(en.waitlist.admissionBody).toMatch(/^Styx v2 has run on Solana devnet since 2026-10-07\./);
    expect(fr.waitlist.admissionBody).toMatch(/^Styx v2 tourne sur le devnet Solana depuis le 2026-10-07\./);
    for (const d of [en, fr]) expect(d.waitlist.admissionBody).not.toMatch(/63-bit|63 bits|older-note|note ancienne|circuit 7/i);
  });

  it('careers describes v2, and keeps the limits as part of the pitch', () => {
    expect(en.careers.heroDesc).toMatch(/^Styx Protocol is a private payment pool on Solana: a private balance on your device pays any amount/);
    expect(fr.careers.heroDesc).toMatch(/^Styx Protocol est un pool de paiement privé sur Solana/);
    expect(en.careers.context.p1).toMatch(/Styx v2 has run on Solana devnet at styx\.cash since 2026-10-07/);
    expect(en.careers.context.p2).toMatch(/every deposit is public, with its size, its time and the wallet that paid it/);
    expect(en.careers.context.p2).toMatch(/on a quiet pool, timing and amount can still give a payment away/);
    expect(en.careers.context.p2).toMatch(/holds only while their logs are never joined/);
    for (const d of [en, fr]) {
      const all = `${d.careers.heroDesc} ${d.careers.context.p1} ${d.careers.context.p2}`;
      expect(all).not.toMatch(/privacy layer|couche de confidentialité|stealth address|adresses furtives|older-note|note ancienne|BENCHMARK-2026-09-13/i);
    }
  });

  it('the SDK page’s kicker says it is the retired v1 record', () => {
    expect(en.sdkDemo.heroKicker).toBe('v1 SDKs, retired 2026-10-16');
    expect(fr.sdkDemo.heroKicker).toBe('SDK v1, retirés le 2026-10-16');
  });

  it('the home’s docs door says Styx addresses, the v2 word', () => {
    expect(en.homeSimple.docsLine).toBe('How the pool, the proofs and Styx addresses work, and where each one stops.');
    expect(fr.homeSimple.docsLine).toBe('Comment fonctionnent le pool, les preuves et les adresses Styx, et où chacun s’arrête.');
  });
});
