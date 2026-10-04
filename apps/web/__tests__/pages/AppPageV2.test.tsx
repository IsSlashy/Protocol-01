import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import en from '@/i18n/en';
import fr from '@/i18n/fr';

/**
 * /app's trust point and limits with the v2 switch (founder 2026-10-04, point 7 (2)): ON, the free-amount send's
 * honest set and the older-note trust point without the label "v1"; OFF, today's text.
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

async function renderPage() {
  const { default: PayPage } = await import('@/app/(pay)/app/page');
  return render(await PayPage());
}

afterEach(() => vi.unstubAllEnvs());

describe('/app with the v2 switch', () => {
  it('ON: the five limits of the free-amount send, every key resolved, and the older-note trust point', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    const { container } = await renderPage();
    const text = container.textContent!;
    const p = en.v2.page;
    for (const n of [1, 2, 3, 4, 5] as const) {
      expect(text).toContain(p[`limit${n}Title`]);
      expect(text).toContain(p[`limit${n}Body`]);
      for (const r of [1, 2, 3] as const) expect(text).toContain(p[`limit${n}Row${r}Value`]);
    }
    expect(text).toContain(p.trustTag);
    expect(text).toContain(p.trustBody);
    expect(text).not.toContain(en.pay.page.trustTag);
    expect(text).not.toContain(en.pay.page.limit2Title);
    expect(text).not.toMatch(/v2\.page\./);
    for (const s of Object.values(p)) expect(s).not.toMatch(/\bv[12]\b|unlinkab|untraceab|impossible|anonym/i);
  });

  it('ON: no two rows of one limit share a React key (gate r1 mustFix)', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ pools: [] }))));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await renderPage();
    const dup = err.mock.calls.filter((c) => c.some((x) => /same key/i.test(String(x))));
    err.mockRestore();
    vi.unstubAllGlobals();
    expect(dup).toEqual([]);
  });

  it('ON: settings are labelled as settings, the IP lines name the private route, its fallback and Helius, the older pools have their own crowd', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ pools: [] }))));
    const { container } = await renderPage();
    vi.unstubAllGlobals();
    const p = en.v2.page;
    expect(p.limit4Row2Key).toMatch(/setting/i);
    expect(fr.v2.page.limit4Row2Key).toMatch(/réglage/i);
    expect(en.v2.topup.doneBody).toMatch(/setting/i);
    expect(fr.v2.topup.doneBody).toMatch(/réglage/i);
    expect(p.limit5Body).toMatch(/private route/i);
    expect(p.limit5Body).toMatch(/Helius/);
    expect(p.limit5Body).toMatch(/no private route/i);
    expect(fr.v2.page.limit5Body).toMatch(/Helius/);
    expect(container.querySelector('[data-testid="v2-older-pools"]')).not.toBeNull();
  });

  it('OFF: today\'s trust point and limits', async () => {
    const { container } = await renderPage();
    const text = container.textContent!;
    expect(text).toContain(en.pay.page.trustTag);
    expect(text).toContain(en.pay.page.limit2Title);
    expect(text).toContain('8901821612542787864');
    expect(text).not.toContain(en.v2.page.limit1Title);
  });
});
