import { describe, it, expect, afterEach, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import SecurityPage from '@/app/security/page';
import { SECURITY_CONTACT } from '@/app/security/contact';

/**
 * /security names the security lead and the contact address (founder 2026-10-09). Both are checked from outside the
 * site, so this suite holds three things in both languages: the lead is named in full, the page and
 * public/.well-known/security.txt give the same mailbox, and the page claims nothing the project has not done.
 */

const locale = vi.hoisted(() => ({ current: 'en' as 'en' | 'fr' }));

// Same widened mock as PrivacyPage.test.tsx: the shared one resolves English only.
vi.mock('@/i18n', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const catalogues: Record<string, unknown> = {
    en: (await import('@/i18n/en')).default,
    fr: (await import('@/i18n/fr')).default,
  };
  const lookup = (path: string): string => {
    let current: unknown = catalogues[locale.current];
    for (const part of path.split('.')) {
      if (current == null || typeof current !== 'object') return path;
      current = (current as Record<string, unknown>)[part];
    }
    return typeof current === 'string' ? current : path;
  };
  return {
    ...actual,
    useT: () => lookup,
    useLocale: () => ({ locale: locale.current, setLocale: vi.fn(), t: lookup }),
  };
});

const securityTxt = readFileSync(join(__dirname, '../../public/.well-known/security.txt'), 'utf8');

afterEach(() => {
  cleanup();
  locale.current = 'en';
});

describe.each(['en', 'fr'] as const)('/security (%s)', (lang) => {
  const renderPage = () => {
    locale.current = lang;
    return render(<SecurityPage />);
  };

  it('names the security lead in full', () => {
    renderPage();
    expect(screen.getByTestId('security-lead').textContent).toContain('Amir Ramy Chatbi');
  });

  it('gives the mailbox security.txt gives', () => {
    renderPage();
    const link = screen.getByTestId('security-contact');
    expect(link.getAttribute('href')).toBe(`mailto:${SECURITY_CONTACT}`);
    expect(securityTxt).toContain(`Contact: mailto:${SECURITY_CONTACT}\n`);
  });

  it('renders every key, and claims no audit, mainnet or bounty it does not have', () => {
    const { container } = renderPage();
    const text = container.textContent ?? '';
    expect(text).not.toMatch(/securityPage\./);
    expect(text).not.toMatch(/zero-knowledge|untraceable|trustless|128 bits|intraçable/i);
    expect(text).toMatch(lang === 'en' ? /not been externally audited/ : /pas fait l’objet d’un audit externe/);
    expect(text).toMatch(lang === 'en' ? /no paid bug-bounty/ : /pas de programme de bug bounty/);
    expect(text).toMatch(lang === 'en' ? /no mainnet deployment/ : /aucun déploiement sur le mainnet/);
  });
});

describe('security.txt', () => {
  it('points back to /security and has not expired', () => {
    expect(securityTxt).toContain('Policy: https://styx.cash/security\n');
    const expires = /^Expires: (.+)$/m.exec(securityTxt)?.[1];
    expect(expires, 'security.txt needs an Expires line (RFC 9116)').toBeTruthy();
    // RFC 9116: renew the file before this date, at most a year ahead.
    expect(Date.parse(expires!)).toBeGreaterThan(Date.now());
  });
});
