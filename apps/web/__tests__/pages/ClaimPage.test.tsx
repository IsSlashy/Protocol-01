import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import { claimLinkFromFragment, claimShareMessage, claimShareUrl } from '@/lib/pay-v2/claimLink';

/**
 * /claim (founder 2026-10-04): a link payment opened from a chat app. The preview is generic, the payment lives only
 * in the URL's fragment, and the page reads it there.
 */

// WP10e point 63: a bearer link (format 2) carries its one-time key; the page shows no wallet.
vi.unmock('@solana/web3.js');

let slot = 1_000;
vi.mock('@solana/wallet-adapter-react', () => ({
  useConnection: () => ({ connection: { getSlot: async () => slot } }),
}));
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

const PAYEE = '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU';
const root = path.resolve(__dirname, '../../app/claim');

/** A link in the core's layout: 1 | v | psi 64 | r 64 | oRef 32 | tExp | pkB 32 | cm 32 | rho 32. */
async function makeLink(v: bigint, tExp: bigint) {
  const b = new Uint8Array(273);
  const dv = new DataView(b.buffer);
  b[0] = 2;
  dv.setBigUint64(1, v, true);
  dv.setBigUint64(1 + 8 + 64 + 64 + 32, tExp, true);
  b.fill(7, 1 + 8 + 64 + 64 + 32 + 8, 1 + 8 + 64 + 64 + 32 + 8 + 32);
  return `styx-claim:${Buffer.from(b).toString('base64url')}`;
}

async function renderLanding(hash: string) {
  window.history.replaceState(null, '', `/claim${hash}`);
  const { default: ClaimLanding } = await import('@/app/claim/ClaimLanding');
  return render(<ClaimLanding />);
}

afterEach(() => {
  slot = 1_000;
  window.history.replaceState(null, '', '/');
});

const c = en.v2.claimPage;

describe('/claim metadata: generic, the same for every link', () => {
  it('names no amount, no address and nothing from a payment, and asks for the large card', async () => {
    const { generateMetadata } = await import('@/app/claim/page');
    const meta = await generateMetadata();
    const all = JSON.stringify(meta);
    expect(meta.title).toBe('Someone sent you SOL on Styx');
    expect(meta.description).toBe('Open the link to claim them. A private payment on Solana.');
    expect(meta.openGraph).toMatchObject({ url: 'https://styx.cash/claim', title: meta.title });
    expect(meta.twitter).toMatchObject({ card: 'summary_large_image' });
    expect(all).not.toMatch(/styx-claim|\d+([.,]\d+)?\s*SOL|[1-9A-HJ-NP-Za-km-z]{32,44}/);
    expect(meta.robots).toMatchObject({ index: false });
    expect(fr.v2.claimPage.metaTitle).toBe('Quelqu’un vous a envoyé des SOL sur Styx');
    expect(fr.v2.claimPage.metaDescription).toBe('Ouvrez le lien pour les réclamer. Paiement privé sur Solana.');
  });

  it('the route reads no path segment or query, only the fragment in the browser; the card is static', () => {
    const page = readFileSync(path.join(root, 'page.tsx'), 'utf8');
    const landing = readFileSync(path.join(root, 'ClaimLanding.tsx'), 'utf8');
    const card = readFileSync(path.join(root, '_og', 'card.tsx'), 'utf8');
    for (const src of [page, landing, card]) expect(src).not.toMatch(/searchParams|useSearchParams|useParams|params\s*[:}]/);
    expect(landing).toMatch(/window\.location\.hash/);
    expect(card).not.toMatch(/claimLink|location|headers\(|cookies\(/);
    for (const f of ['opengraph-image.tsx', 'twitter-image.tsx']) {
      expect(readFileSync(path.join(root, f), 'utf8')).toMatch(/renderClaimCard\(\)/);
    }
  });
});

describe('/claim page: the link read from the fragment', () => {
  it('a valid link: the amount for you, the bearer line (like cash, the sender sees when), the time left, one Claim button, one line to discover Styx', async () => {
    const link = await makeLink(500_000_000n, 1_000n + 9_000n);
    const { container } = await renderLanding(`#${link}`);
    expect((await screen.findByTestId('claim-amount')).textContent).toBe(c.amount.replace('{amount}', '0.5'));
    expect(screen.getByTestId('claim-bearer').textContent).toBe(c.wallet);
    expect(c.wallet).toMatch(/like cash/i);
    expect(c.wallet).toMatch(/sender can see when/);
    expect(await screen.findByText(c.timeLeft.replace('{wait}', '60 min'))).toBeInTheDocument();
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(screen.getByRole('button', { name: c.button })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: c.discoverLink }).getAttribute('href')).toBe('/');
    expect(container.textContent).not.toMatch(/\bv[12]\b/i);
  });

  it('also opens a percent-encoded fragment or one written claim=...', async () => {
    const link = await makeLink(250_000_000n, 99_999n);
    expect(claimLinkFromFragment(`#${encodeURIComponent(link)}`)).toBe(link);
    expect(claimLinkFromFragment(`#claim=${link}`)).toBe(link);
    expect(claimLinkFromFragment('#')).toBeNull();
  });

  it('no fragment: a plain empty state with a way home', async () => {
    await renderLanding('');
    expect(await screen.findByText(c.emptyTitle)).toBeInTheDocument();
    expect(screen.getByText(c.emptyBody)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('a damaged link: says it does not open', async () => {
    await renderLanding('#styx-claim:abc');
    expect(await screen.findByText(c.invalidTitle)).toBeInTheDocument();
  });

  it('an expired link: says so, and that the sender can take the SOL back', async () => {
    slot = 20_000;
    const link = await makeLink(500_000_000n, 9_000n);
    await renderLanding(`#${link}`);
    expect(await screen.findByText(c.expiredTitle)).toBeInTheDocument();
    expect(screen.getByText(c.expiredBody)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: c.button })).toBeNull();
  });
});

describe('privacy-2026-11 fix 10: what the claim keeps', () => {
  it('a link: says what reaches the private balance after the fee (launch values)', async () => {
    const link = await makeLink(500_000_000n, 1_000n + 9_000n);
    await renderLanding(`#${link}`);
    expect((await screen.findByTestId('claim-credit')).textContent).toBe(c.credit.replace('{fee}', '0.00065').replace('{credit}', '0.49935'));
    expect(screen.getByRole('button', { name: c.button })).toBeInTheDocument();
  });

  it('a link too small for its claim to keep anything: a state of its own, nothing claimed, no Claim button', async () => {
    const link = await makeLink(2_500_000n, 1_000n + 9_000n);
    await renderLanding(`#${link}`);
    expect(await screen.findByText(c.tooSmallTitle)).toBeInTheDocument();
    expect(screen.getByTestId('claim-tooSmall').textContent).toBe(
      c.tooSmallBody.replace('{amount}', '0.0025').replace('{fee}', '0.00065').replace('{min}', '0.00225'),
    );
    expect(c.tooSmallBody).toContain('Nothing was claimed.');
    expect(fr.v2.claimPage.tooSmallBody).toContain('Rien n’a été réclamé.');
    expect(screen.queryByRole('button', { name: c.button })).toBeNull();
    expect(screen.queryByTestId('claim-credit')).toBeNull();
  });

  it('at the floor (0.0029 SOL) the link can be claimed, and keeps the smallest note', async () => {
    const link = await makeLink(2_900_000n, 1_000n + 9_000n);
    await renderLanding(`#${link}`);
    expect((await screen.findByTestId('claim-credit')).textContent).toBe(c.credit.replace('{fee}', '0.00065').replace('{credit}', '0.00225'));
    expect(screen.getByRole('button', { name: c.button })).toBeInTheDocument();
  });
});

describe('the share message', () => {
  it('carries the /claim URL with the payment after the #, and no amount', async () => {
    const link = await makeLink(500_000_000n, 9_000n);
    const url = claimShareUrl(link, 'https://styx.cash');
    expect(url).toBe(`https://styx.cash/claim#${link}`);
    expect(new URL(url).pathname).toBe('/claim');
    expect(new URL(url).search).toBe('');
    for (const dict of [en, fr]) {
      const message = claimShareMessage(dict.v2.send.shareMessage, url);
      expect(message).toContain(url);
      expect(message.replace(url, '')).not.toMatch(/\d/);
    }
    expect(fr.v2.send.shareMessage).toBe('Je t’ai envoyé des SOL sur Styx. Ouvre ce lien pour les réclamer : {url}');
  });
});

describe('the words', () => {
  it('one line per element, both locales, never v1 or v2', () => {
    for (const dict of [en, fr]) {
      for (const [k, s] of Object.entries(dict.v2.claimPage)) {
        expect(s.length, k).toBeLessThanOrEqual(160);
        expect(s, k).not.toMatch(/\n|\bv[12]\b|unlinkab|untraceab|impossible|anonym/i);
      }
    }
  });
});
