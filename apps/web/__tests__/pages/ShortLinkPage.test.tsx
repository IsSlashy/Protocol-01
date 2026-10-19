import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import { encodeRequest } from '../../../../packages/pool-core/src/notes';
import { encodeStatic } from '../../../../packages/pool-core/src/staticAddr';
import { base64url } from '../../../../packages/pool-core/src/notes';
import { platformCsprng } from '../../../../packages/pool-core/src/rng';
import { sealShortLink, shortLinkPayload, shortLinkSecrets, shortLinkWalletKey, type ShortLinkKind } from '../../../../packages/pool-core/src/shortLink';
import type { LinkReader } from '../../../../packages/pool-core/src/transport/shortLink';
import { KEPT_CLAIM, KEPT_PAY, keptInEntry } from '@/lib/pay-v2/keptFragment';

/**
 * /r (founder 2026-10-16): a short link opened from a chat, https://styx.cash/r#<secret>. The secret lives only in the
 * fragment; the page reads the sealed blob by its id through the sealed read route, opens it in the browser, puts the
 * long link in the tab's place with no load, and shows the /pay or /claim landing of that link. A link that is gone,
 * a route that does not answer and a damaged fragment each get a plain state.
 */

vi.unmock('@solana/web3.js');
vi.mock('@solana/wallet-adapter-react', () => ({
  useConnection: () => ({ connection: { getSlot: async () => 1_000 } }),
}));
vi.mock('@/components/WalletProvider', () => ({ WalletProvider: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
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
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), prefetch: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/r',
  useSearchParams: () => new URLSearchParams(),
  notFound: vi.fn(),
}));

const WALLET = shortLinkWalletKey(new Uint8Array(32).fill(8));
const FIXED = encodeRequest({ version: 1, o: new Uint8Array(32).fill(3), S: new Uint8Array(184), amount: 5_000_000n, expiry: 0n });
const STATIC = encodeStatic({ d: 0, o: new Uint8Array(32).fill(5), pk: new Uint8Array(1216).fill(9) });
const CLAIM = (() => {
  const b = new Uint8Array(273);
  const dv = new DataView(b.buffer);
  b[0] = 2;
  dv.setBigUint64(1, 7_000_000n, true);
  dv.setBigUint64(1 + 8 + 64 + 64 + 32, 99_999n, true);
  return `styx-claim:${Buffer.from(b).toString('base64url')}`;
})();
const sh = en.v2.short;
const root = path.resolve(__dirname, '../../app/r');

/** a worker that holds the given links; records the ids asked (never more than the secret's id reaches it) */
function store(entries: [ShortLinkKind, string][]) {
  const blobs = new Map<string, Uint8Array>();
  const secrets = entries.map(([k, t]) => {
    const { s, r } = shortLinkSecrets(WALLET, shortLinkPayload(k, t));
    blobs.set(base64url(s), sealShortLink(s, shortLinkPayload(k, t), platformCsprng, r));
    return s;
  });
  const read: LinkReader = async (s) => blobs.get(base64url(s)) ?? new Uint8Array(2_089);
  return { secrets, read };
}

async function open(hash: string, read: LinkReader) {
  window.history.replaceState(null, '', `/r${hash}`);
  const { default: ShortLinkLanding } = await import('@/app/r/ShortLinkLanding');
  const view = render(<ShortLinkLanding read={read} />);
  await act(async () => {});
  await act(async () => {});
  return view;
}

afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('/r routes to the flow of the long link it holds', () => {
  it('a request: the /pay landing with its amount, and the long link in the tab in place of the short one', async () => {
    const w = store([['request', FIXED]]);
    await open(`#${base64url(w.secrets[0])}`, w.read);
    expect(screen.getByTestId('pay-amount').textContent).toBe(en.v2.payPage.amount.replace('{amount}', '0.005'));
    expect(window.location.pathname).toBe('/pay');
    // I4 2026-10-19: the long link takes the short one's place in the tab's history entry, never in its address
    expect(window.location.hash).toBe('');
    expect(keptInEntry(KEPT_PAY)).toBe(`#request=${FIXED}`);
  });

  it('a Styx address: the /pay landing of an address', async () => {
    const w = store([['address', STATIC]]);
    await open(`#${base64url(w.secrets[0])}`, w.read);
    expect(screen.getByTestId('pay-nobody').textContent).toBe(en.v2.payPage.nobodyAddress);
    expect(window.location.hash).toBe('');
    expect(keptInEntry(KEPT_PAY)).toBe(`#address=${STATIC}`);
  });

  it('a claim link: the /claim landing, with its bearer line', async () => {
    const w = store([['claim', CLAIM]]);
    await open(`#${base64url(w.secrets[0])}`, w.read);
    expect(screen.getByTestId('claim-amount').textContent).toBe(en.v2.claimPage.amount.replace('{amount}', '0.007'));
    expect(screen.getByTestId('claim-bearer').textContent).toBe(en.v2.claimPage.wallet);
    expect(window.location.pathname).toBe('/claim');
    expect(window.location.hash).toBe('');
    expect(keptInEntry(KEPT_CLAIM)).toBe(`#${CLAIM}`);
  });

  it('I4 2026-10-19: the long link never enters an address of the tab (a replaced address is a history record too), and a reload shows its landing again', async () => {
    const urls: string[] = [];
    const replace = window.history.replaceState.bind(window.history);
    vi.spyOn(window.history, 'replaceState').mockImplementation((data, unused, url) => { urls.push(String(url)); replace(data, unused, url); });
    vi.spyOn(window.history, 'pushState').mockImplementation(() => { throw new Error('no new entry'); });
    for (const [kind, text, tid] of [['claim', CLAIM, 'claim-amount'], ['request', FIXED, 'pay-amount']] as const) {
      urls.length = 0;
      const w = store([[kind, text]]);
      const view = await open(`#${base64url(w.secrets[0])}`, w.read);
      expect(screen.getByTestId(tid)).toBeInTheDocument();
      expect(urls.slice(1).length).toBeGreaterThan(0); // the first is the test's own /r address
      for (const u of urls.slice(1)) expect(u).not.toContain(text.slice(-40));
      view.unmount();
      // a reload of the same entry: the landing alone, from the entry's state
      const { default: Landing } = await import(kind === 'claim' ? '@/app/claim/ClaimLanding' : '@/app/pay/PayLanding');
      const again = render(<Landing />);
      expect(await screen.findByTestId(tid)).toBeInTheDocument();
      again.unmount();
    }
  });

  it('gone (missing, expired, or not this link\'s blob): a plain state, nothing routed', async () => {
    const w = store([['request', FIXED]]);
    const other = shortLinkSecrets(WALLET, 'request=other').s;
    await open(`#${base64url(other)}`, w.read);
    expect(screen.getByText(sh.goneTitle)).toBeInTheDocument();
    expect(window.location.pathname).toBe('/r');
  });

  it('a route that does not answer sealed says so', async () => {
    await open(`#${base64url(new Uint8Array(32).fill(1))}`, async () => null);
    expect(screen.getByText(sh.unreachableTitle)).toBeInTheDocument();
  });

  it('a damaged fragment reads nothing', async () => {
    const read = vi.fn(async () => null);
    await open('#tooShort', read);
    expect(screen.getByText(sh.invalidTitle)).toBeInTheDocument();
    expect(read).not.toHaveBeenCalled();
    expect(fr.v2.short.invalidTitle).toBe('Ce lien ne s’ouvre pas');
  });
});

describe('/r: generic metadata, nothing but the fragment, the sealed read route only', () => {
  it('names nothing of a payment, stays out of search', async () => {
    const { generateMetadata } = await import('@/app/r/page');
    const meta = await generateMetadata();
    expect(meta.title).toBe(sh.metaTitle);
    expect(meta.openGraph).toMatchObject({ url: 'https://styx.cash/r' });
    expect(meta.robots).toMatchObject({ index: false });
  });

  it('the route reads no path segment or query; the page sends nothing but the sealed read of the id', () => {
    const page = readFileSync(path.join(root, 'page.tsx'), 'utf8');
    const landing = readFileSync(path.join(root, 'ShortLinkLanding.tsx'), 'utf8');
    const reader = readFileSync(path.resolve(__dirname, '../../lib/net/shortLinkRead.ts'), 'utf8');
    for (const src of [page, landing, reader]) expect(src).not.toMatch(/searchParams|useSearchParams|useParams|params\s*[:}]|fetch\(|sendBeacon/);
    expect(landing).toMatch(/window\.location\.hash/);
    expect(landing).toMatch(/history\.replaceState/);
    expect(reader).toMatch(/pageReadRoute\(await torBaseOnce\(\)\)/);
    expect(reader).toMatch(/route\.link\(s\)/);
  });
});
