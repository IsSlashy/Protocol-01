import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import en from '@/i18n/en';
import fr from '@/i18n/fr';

/**
 * /app, the frame around the tool (the redesign of 2026-09-30).
 *
 * What is pinned here is what the page must say and where, not how it looks:
 *
 *  - the v1 trust point is on the page BEFORE the app, rendered by the server.
 *    The default Shield click can hand the buyer an older note from this
 *    deployment's stock, and until this pass only the result card said so,
 *    after the fact. Every mistake this page's header records was a sentence a
 *    reader met before acting; this one must be met before acting too.
 *  - "Before you sign" holds five limits, the fifth that trust point, each with
 *    its keyed rows, and its title says five.
 *  - the crossing degrades to paper: in a DOM with no 2D canvas and no WebGL2
 *    (this one), the veil never marks itself drawn, so the zone keeps its paper
 *    ground and every word stays readable; the window's scene is the landing's
 *    (the ferryman), with its poster in the HTML, and there is no river fixed
 *    under the whole page any more (review of 2026-09-30).
 */

vi.mock('@/components/pay/PayApp', () => ({
  default: () => <div data-testid="pay-app-stub">pay app</div>,
}));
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

async function renderPage() {
  const { default: PayPage } = await import('@/app/(pay)/app/page');
  const element = await PayPage();
  return render(element);
}

describe('/app, the frame around the tool', () => {
  beforeEach(async () => {
    await renderPage();
  });

  it('mounts the app in #app, under the page heading', () => {
    const app = document.getElementById('app');
    expect(app).not.toBeNull();
    expect(within(app!).getByTestId('pay-app-stub')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: en.pay.page.h1 })).toBeInTheDocument();
  });

  it('states the v1 trust point before the app, as it states devnet', () => {
    const trust = screen.getByText(en.pay.page.trustBody);
    const devnet = screen.getByText(en.pay.page.devnetBody);
    const app = screen.getByTestId('pay-app-stub');
    expect(trust.closest('p')?.textContent).toContain(en.pay.page.trustTag);
    // Both admissions come first in the document, before the tool.
    expect(devnet.compareDocumentPosition(app) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(trust.compareDocumentPosition(app) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // And it says the three things the landing's trust point says.
    expect(en.pay.page.trustBody).toMatch(/derived that note/);
    expect(en.pay.page.trustBody).toMatch(/knows which one it handed you/);
    expect(en.pay.page.trustBody).toMatch(/can spend it until you do/);
  });

  it('lists five limits before you sign, the fifth the note this deployment hands you', () => {
    const limits = document.getElementById('limits');
    expect(limits).not.toBeNull();
    expect(within(limits!).getByRole('heading', { level: 2, name: en.pay.page.limitsTitle })).toBeInTheDocument();
    expect(en.pay.page.limitsTitle).toMatch(/^Five /);
    const titles = within(limits!)
      .getAllByRole('heading', { level: 3 })
      .map((h) => h.textContent);
    expect(titles).toEqual([
      en.pay.page.limit1Title,
      en.pay.page.limit2Title,
      en.pay.page.limit3Title,
      en.pay.page.limit4Title,
      en.pay.page.limit5Title,
    ]);
    const fifth = within(limits!).getByText(en.pay.page.limit5Body);
    expect(fifth.closest('li')?.textContent).toContain(en.pay.page.limit5Row3Value);
    // The devnet pair of limit 2 is still printed as data.
    expect(within(limits!).getByText('8901821612542787864')).toBeInTheDocument();
  });

  it('keeps the crossing on paper where no veil can be drawn', () => {
    const zone = document.querySelector('.styx-app-zone');
    expect(zone).not.toBeNull();
    expect(zone!.getAttribute('data-veil')).toBe('paper');
    // The window holds the ferryman's scene, its poster in the HTML so the first
    // paint never waits on a script, decorative, and on the light window budget.
    const scene = document.querySelector('.styx-app-window .styx-scene');
    expect(scene).not.toBeNull();
    expect(scene!.getAttribute('data-kind')).toBe('window');
    expect(scene!.querySelector('img')?.getAttribute('src')).toBe('/styx/ferryman-poster.jpg');
    expect(document.querySelector('.styx-app-window')?.getAttribute('aria-hidden')).toBe('true');
    expect(document.querySelector('.styx-app-veil')?.getAttribute('aria-hidden')).toBe('true');
    // No ground fixed under the page: the calm river was retired from /app.
    expect(document.querySelector('.styx-calm')).toBeNull();
  });
});

describe('/app copy added by the redesign, in both locales', () => {
  it('carries every new sentence in French too', () => {
    const keys = [
      'trustTag',
      'trustBody',
      'limit5Title',
      'limit5Body',
      'limit5Row1Key',
      'limit5Row1Value',
      'limit5Row2Key',
      'limit5Row2Value',
      'limit5Row3Key',
      'limit5Row3Value',
    ] as const;
    for (const key of keys) {
      expect(en.pay.page[key], `en.pay.page.${key}`).toBeTruthy();
      expect(fr.pay.page[key], `fr.pay.page.${key}`).toBeTruthy();
    }
    expect(fr.pay.page.limitsTitle).toMatch(/^Cinq /);
    expect(fr.pay.page.trustBody).toMatch(/peut la dépenser tant que vous ne l’avez pas fait/);
    expect(fr.pay.flow.keepOpen).toBeTruthy();
  });
});
