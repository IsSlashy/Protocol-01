import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import en from '@/i18n/en';
import fr from '@/i18n/fr';

/**
 * /app with the v2 switch (founder 2026-10-04): ON, the app alone, with its header, the devnet line and the sheet's
 * badges ("not audited" among them); OFF, today's page with its trust point, facts, prose, limits and close.
 */

vi.mock('@/components/pay/PayApp', () => ({ default: () => <div data-testid="pay-app-stub">pay app</div> }));
vi.mock('@/components/WalletProvider', () => ({
  WalletProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/i18n/server', async () => {
  const dict = (await import('@/i18n/en')).default as Record<string, unknown>;
  const lookup = (path: string): string => {
    let current: unknown = dict;
    for (const part of path.split('.')) {
      if (current == null || typeof current !== 'object') return path;
      current = (current as Record<string, unknown>)[part];
    }
    return typeof current === 'string' ? current : path;
  };
  return { getServerT: async () => lookup, getServerLocale: async () => 'en' };
});

async function renderPage(wallet?: string) {
  const { default: PayPage } = await import('@/app/(pay)/app/page');
  return render(await PayPage({ searchParams: Promise.resolve({ wallet }) }));
}

afterEach(() => vi.unstubAllEnvs());

describe('/app with the v2 switch', () => {
  it('opens on the fixed amounts and links to the classic balances', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    const page = await renderPage();
    expect(page.getByRole('heading', { level: 1, name: en.v2site.hero.beta })).toBeInTheDocument();
    expect(page.getAllByRole('radio')).toHaveLength(9);
    fireEvent.click(page.getByRole('radio', { name: '3 SOL' }));
    expect(page.getByText('3.030650469 SOL')).toBeInTheDocument();
    expect(page.queryByTestId('pay-app-stub')).toBeNull();
    expect(page.getByRole('button', { name: en.v2site.envelopes.phantom })).toBeEnabled();
    expect(page.getByRole('link', { name: en.v2site.envelopes.styxWallet })).toHaveAttribute('href', '/app?wallet=styx');
  });

  it('classic: the app alone, with its header, devnet status and badges', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    const { container, getByTestId } = await renderPage('classic');
    const text = container.textContent!;
    const pp = en.pay.page;
    expect(getByTestId('pay-app-stub')).toBeInTheDocument();
    for (const kept of [pp.devnetTag, pp.chipDevnet, pp.chipNotAudited, pp.chipNoMainnet]) expect(text).toContain(kept);
    // the devnet line with the launch date (docs essentials, 2026-10-07)
    expect(text).toContain(en.v2site.app.devnetBody);
    expect(text).not.toContain(pp.devnetBody);
    // The title names the two tabs and no shield (founder 2026-10-04; subscriptions parked, point 95).
    expect(container.querySelector('h1')!.textContent).toBe('Send and receive.');
    expect(fr.v2.page.h1).toBe('Envoyer et recevoir.');
    expect(text).not.toContain(pp.h1);
    // The four lower sections and the trust point are not rendered.
    for (const gone of [pp.trustTag, en.v2.page.trustTag, pp.factsLabel, pp.factProofLabel, pp.howTitle, pp.ctaLimits, pp.limitsTitle, en.v2.page.limitsTitle, en.v2.page.limit1Title, pp.closeTitle]) {
      expect(text).not.toContain(gone);
    }
    for (const id of ['how', 'limits']) expect(container.querySelector(`#${id}`)).toBeNull();
    for (const cls of ['.styx-app-facts', '.styx-app-limits', '.styx-app-close', '.styx-app-limit']) expect(container.querySelector(cls)).toBeNull();
    expect(container.querySelector('[data-testid="v2-older-pools"]')).toBeNull();
    expect(text).not.toMatch(/\bv[12]\b/i);
    expect(text).not.toMatch(/(pay|v2)\.page\./);
  });

  it('ON: the words of the in-app IP line and the settings stay honest (they live in the app now)', () => {
    expect(en.v2.send.routePlain).toMatch(/relayer sees your IP when it relays/);
    // point 86: the reads and deposits go through our website; Helius sees only our servers
    expect(en.v2.send.routePlain).toMatch(/Reads and deposits go through our website, which sees your IP and their content\. Helius sees only our servers/);
    expect(fr.v2.send.routePlain).toMatch(/Lectures et dépôts passent par notre site, qui voit votre IP et leur contenu\. Helius ne voit que nos serveurs/);
    // WP10e point 64: no privacy setting; the 5-minute rule is the same for everyone and still not a measurement
    expect(en.v2.topup.doneBody).toMatch(/the same for everyone, not a measurement/);
    expect(fr.v2.topup.doneBody).toMatch(/la même pour tous, pas une mesure/);
    for (const dict of [en, fr]) for (const s of [dict.v2.topup.doneBody, dict.v2.page.limit4Row2Key]) expect(s).not.toMatch(/setting|réglage/i);
    for (const s of Object.values(en.v2.page)) expect(s).not.toMatch(/\bv[12]\b|unlinkab|untraceab|impossible|anonym/i);
  });

  it('OFF: today\'s page, with its trust point, facts, prose, limits and close', async () => {
    const { container } = await renderPage();
    const text = container.textContent!;
    const pp = en.pay.page;
    expect(container.querySelector('h1')!.textContent).toBe(pp.h1);
    for (const kept of [pp.trustTag, pp.devnetBody, pp.chipNotAudited, pp.factProofLabel, pp.howTitle, pp.limitsTitle, pp.limit2Title, pp.closeTitle]) {
      expect(text).toContain(kept);
    }
    expect(text).toContain('8901821612542787864');
    expect(text).not.toContain(en.v2.page.limit1Title);
    expect(container.querySelector('#how')).not.toBeNull();
    expect(container.querySelector('#limits')).not.toBeNull();
  });
});
