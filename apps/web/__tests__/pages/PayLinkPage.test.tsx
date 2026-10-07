import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import { encodeRequest } from '../../../../packages/pool-core/src/notes';
import { encodeStatic } from '../../../../packages/pool-core/src/staticAddr';

/**
 * /pay (founder 2026-10-07 16:10): a payment request or a Styx address opened from a chat as a clickable link. The
 * payment lives only in the fragment and the page reads it there, in the browser; it shows the amount (or "you
 * choose"), never who is asking, and one "Connect wallet to pay" into /app, where Send opens filled in.
 */

vi.mock('@/app/_styx/StyxScene', () => ({ default: () => <div data-testid="scene" /> }));
vi.mock('@/i18n/server', async () => {
  const dict = (await import('@/i18n/en')).default as Record<string, unknown>;
  const lookup = (key: string): string => {
    let current: unknown = dict;
    for (const part of key.split('.')) current = (current as Record<string, unknown> | undefined)?.[part];
    return typeof current === 'string' ? current : key;
  };
  return { getServerT: async () => lookup, getServerLocale: async () => 'en' };
});
// Next's permanentRedirect throws to stop the render; so does this one
const nav = vi.hoisted(() => ({
  permanentRedirect: vi.fn(() => {
    throw new Error('NEXT_REDIRECT');
  }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), prefetch: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/pay',
  useSearchParams: () => new URLSearchParams(),
  permanentRedirect: nav.permanentRedirect,
  notFound: vi.fn(),
}));

const request = (amount: bigint, expiry = 0n) =>
  encodeRequest({ version: 1, o: new Uint8Array(32).fill(3), S: new Uint8Array(184), amount, expiry });
const FIXED = request(5_000_000n);
const OPEN = request(0n);
const STATIC = encodeStatic({ d: 0, o: new Uint8Array(32).fill(5), pk: new Uint8Array(1216).fill(9) });
const root = path.resolve(__dirname, '../../app/pay');
const p = en.v2.payPage;

async function renderLanding(hash: string, forward = vi.fn()) {
  window.history.replaceState(null, '', `/pay${hash}`);
  const { default: PayLanding } = await import('@/app/pay/PayLanding');
  const view = render(<PayLanding forward={forward} />);
  return { ...view, forward };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  nav.permanentRedirect.mockClear();
  window.history.replaceState(null, '', '/');
});

describe('/pay metadata: generic, the same for every link', () => {
  it('names no amount and nothing of a payment, and stays out of search', async () => {
    const { generateMetadata } = await import('@/app/pay/page');
    const meta = await generateMetadata();
    expect(meta.title).toBe(p.metaTitle);
    expect(meta.description).toBe(p.metaDescription);
    expect(meta.openGraph).toMatchObject({ url: 'https://styx.cash/pay', title: p.metaTitle });
    expect(meta.robots).toMatchObject({ index: false });
    expect(JSON.stringify(meta)).not.toMatch(/request=|address=|\d+([.,]\d+)?\s*SOL/);
    expect(fr.v2.payPage.metaTitle).toBe('Un lien de paiement Styx');
  });

  it('the route reads no path segment or query, only the fragment in the browser', () => {
    const page = readFileSync(path.join(root, 'page.tsx'), 'utf8');
    const landing = readFileSync(path.join(root, 'PayLanding.tsx'), 'utf8');
    for (const src of [page, landing]) expect(src).not.toMatch(/searchParams|useSearchParams|useParams|params\s*[:}]|fetch\(|sendBeacon/);
    expect(landing).toMatch(/window\.location\.hash/);
    expect(landing).toMatch(/readPayFragment/);
  });
});

describe('/pay: the link read from the fragment', () => {
  it('a request with an amount: the amount, never who asks, one "Connect wallet to pay" into /app with the payment in the fragment', async () => {
    const { container } = await renderLanding(`#request=${FIXED}`);
    expect((await screen.findByTestId('pay-amount')).textContent).toBe(p.amount.replace('{amount}', '0.005'));
    expect(screen.getByText(`Styx · ${p.overlineRequest}`)).toBeInTheDocument();
    expect(screen.getByTestId('pay-nobody').textContent).toBe(p.nobodyRequest);
    const go = screen.getByRole('link', { name: p.button });
    expect(go.getAttribute('href')).toBe(`/app#request=${FIXED}`);
    expect(screen.getByText(p.next)).toBeInTheDocument();
    expect(screen.getByText(p.devnet)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: p.discoverLink }).getAttribute('href')).toBe('/');
    // nothing of the payload is printed on the page
    expect(container.textContent).not.toContain(FIXED.slice(0, 24));
    expect(container.textContent).not.toMatch(/\bv[12]\b/i);
  });

  it('an open request: "you choose the amount"', async () => {
    await renderLanding(`#request=${OPEN}`);
    expect((await screen.findByTestId('pay-amount')).textContent).toBe(p.choose);
    expect(screen.getByText(p.chooseLine)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: p.button }).getAttribute('href')).toBe(`/app#request=${OPEN}`);
  });

  it('a Styx address: "you choose the amount", and it names no one either', async () => {
    await renderLanding(`#address=${STATIC}`);
    expect((await screen.findByTestId('pay-amount')).textContent).toBe(p.choose);
    expect(screen.getByText(`Styx · ${p.overlineAddress}`)).toBeInTheDocument();
    expect(screen.getByTestId('pay-nobody').textContent).toBe(p.nobodyAddress);
    expect(screen.getByRole('link', { name: p.button }).getAttribute('href')).toBe(`/app#address=${STATIC}`);
  });

  it('a damaged link: says it does not open, and offers no payment', async () => {
    const bad = Buffer.from(new Uint8Array(233)).toString('base64url');
    await renderLanding(`#request=${bad}`);
    expect(await screen.findByText(p.invalidTitle)).toBeInTheDocument();
    expect(screen.getByText(p.invalidBody)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: p.button })).toBeNull();
  });

  it('an expired request: says so, and offers no payment', async () => {
    await renderLanding(`#request=${request(5_000_000n, 1_000n)}`);
    expect(await screen.findByText(p.expiredTitle)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: p.button })).toBeNull();
  });

  it('a plain /pay (the old address of the app, still in bookmarks) goes on to /app', async () => {
    const { forward } = await renderLanding('');
    await act(async () => {});
    expect(forward).toHaveBeenCalledWith('/app');
    const again = await renderLanding('#app');
    await act(async () => {});
    expect(again.forward).toHaveBeenCalledWith('/app#app');
  });
});

describe('/pay sends the fragment nowhere', () => {
  it('rendered whole, the page makes no request that carries the payment', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    const fetchSpy = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetchSpy);
    const beacon = vi.fn(() => true);
    Object.defineProperty(navigator, 'sendBeacon', { value: beacon, configurable: true });
    const xhrOpen = vi.spyOn(XMLHttpRequest.prototype, 'open');
    const xhrSend = vi.spyOn(XMLHttpRequest.prototype, 'send');
    window.history.replaceState(null, '', `/pay#request=${FIXED}`);
    const { default: PayPage } = await import('@/app/pay/page');
    const { container } = render(<PayPage />);
    expect(await screen.findByTestId('pay-amount')).toBeInTheDocument();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    const sent = JSON.stringify([fetchSpy.mock.calls, beacon.mock.calls, xhrOpen.mock.calls, xhrSend.mock.calls]);
    for (const piece of [FIXED, FIXED.slice(0, 40), FIXED.slice(-40), 'request=']) expect(sent).not.toContain(piece);
    // no resource the page loads names it; the one anchor that does is the navigation to /app, and a browser never
    // sends a fragment in a request line or a Referer
    for (const el of container.querySelectorAll('[src], link[href], script')) {
      expect(el.outerHTML).not.toContain(FIXED.slice(0, 40));
    }
    const anchors = [...container.querySelectorAll('a')].filter((a) => (a.getAttribute('href') ?? '').includes(FIXED));
    expect(anchors.map((a) => a.getAttribute('href'))).toEqual([`/app#request=${FIXED}`]);
  });
});

describe('/pay with the v2 switch off, and the old /pay redirect', () => {
  it('OFF: the page sends /pay to /app, as the redirect always did', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '');
    const { default: PayPage } = await import('@/app/pay/page');
    try {
      render(<PayPage />);
    } catch {
      // the redirect stops the render
    }
    expect(nav.permanentRedirect).toHaveBeenCalledWith('/app');
  });

  it('next.config keeps the /pay -> /app redirect only while the switch is off', async () => {
    const { default: config } = await import('../../next.config.mjs');
    const redirects = config.redirects!;
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '');
    expect(await redirects()).toEqual([{ source: '/pay', destination: '/app', permanent: true }]);
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    expect(await redirects()).toEqual([]);
  });
});

describe('the words', () => {
  it('one line per element, both locales, the same keys, never v1 or v2', () => {
    expect(Object.keys(fr.v2.payPage)).toEqual(Object.keys(en.v2.payPage));
    for (const dict of [en, fr]) {
      for (const [k, s] of Object.entries(dict.v2.payPage)) {
        expect(s.length, k).toBeLessThanOrEqual(160);
        expect(s, k).not.toMatch(/\n|\bv[12]\b|unlinkab|untraceab|impossible|anonym/i);
        expect(s, k).not.toMatch(/[–—]/);
      }
    }
    expect(fr.v2.payPage.button).toBe('Connecter mon wallet pour payer');
  });
});
