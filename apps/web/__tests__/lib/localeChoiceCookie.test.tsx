/**
 * [2026-10-09] The EN / FR switcher's choice reaches the server-rendered shells of /app, /claim and /pay: setLocale()
 * writes a `p01-web-locale` cookie next to localStorage, and getServerLocale() reads it before the country cookie.
 * Before this, a visitor from France who pressed EN kept a French title above English panels.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const jar = new Map<string, string>();
let accept = '';
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (jar.has(n) ? { name: n, value: jar.get(n) } : undefined) }),
  headers: async () => ({ get: (n: string) => (n === 'accept-language' ? accept : null) }),
}));

import { getServerLocale } from '@/i18n/server';

describe('getServerLocale', () => {
  beforeEach(() => {
    jar.clear();
    accept = '';
  });

  it('an explicit EN choice wins over a French country', async () => {
    jar.set('styx-country', 'FR');
    jar.set('p01-web-locale', 'en');
    expect(await getServerLocale()).toBe('en');
  });

  it('an explicit FR choice wins over an English country', async () => {
    jar.set('styx-country', 'US');
    jar.set('p01-web-locale', 'fr');
    expect(await getServerLocale()).toBe('fr');
  });

  it('without a choice the country decides, then the browser language', async () => {
    jar.set('styx-country', 'FR');
    expect(await getServerLocale()).toBe('fr');
    jar.clear();
    accept = 'fr-FR,fr;q=0.9';
    expect(await getServerLocale()).toBe('fr');
  });

  it('a value that is not a locale is ignored', async () => {
    jar.set('styx-country', 'FR');
    jar.set('p01-web-locale', 'de');
    expect(await getServerLocale()).toBe('fr');
  });
});

describe('setLocale', () => {
  it('writes the choice in a cookie the server can read', async () => {
    // __tests__/setup.tsx replaces useLocale with a stub; this test needs the real provider.
    const { I18nProvider, useLocale } = await vi.importActual<typeof import('@/i18n')>('@/i18n');
    function Switch() {
      const { locale, setLocale } = useLocale();
      return (
        <button type="button" onClick={() => setLocale(locale === 'en' ? 'fr' : 'en')}>
          {locale}
        </button>
      );
    }
    document.cookie = 'p01-web-locale=; path=/; max-age=0';
    localStorage.removeItem('p01-web-locale');
    render(
      <I18nProvider>
        <Switch />
      </I18nProvider>,
    );
    expect(screen.getByRole('button').textContent).toBe('en');
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByRole('button').textContent).toBe('fr');
    expect(document.cookie).toContain('p01-web-locale=fr');
    expect(localStorage.getItem('p01-web-locale')).toBe('fr');
  });
});
