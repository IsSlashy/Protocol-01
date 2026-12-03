/**
 * Review F7 (2026-11-30): a shared payment opens in the wallet of its pool. The envelope wallet's claim links carry
 * format 3 (sealed claims are envelope only), its Styx addresses and requests version 2, and its own share URLs say
 * ?pool=envelope; links of the previous wallet keep the old bytes and still open the previous wallet. Before this,
 * /claim, /pay and /app opened every link in the previous wallet, and the previous wallet's words option opened the
 * envelope one; with the new byte alone, /pay would show an envelope address or request as damaged, a short link's too.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import en from '@/i18n/en';
import { encodeRequest as classicRequest } from '../../../../packages/pool-core/src/notes';
import { encodeStatic as classicStatic } from '../../../../packages/pool-core/src/staticAddr';
import { encodeRequest, encodeStatic, REQUEST_VERSION } from '@protocol-01/pool-core/envelope';
import { claimLinkPool, fragmentPool, payTextPool } from '@/lib/pay-v2/linkPool';
import { KEPT_PAY } from '@/lib/pay-v2/keptFragment';
import { payLinkFromUrl, payShareUrl } from '@/envelope-runtime/lib/pay-v2/payLink';
import { readClaimLink } from '@/envelope-runtime/lib/pay-v2/claimLink';
import { readClaimLink as classicReadClaimLink } from '@/lib/pay-v2/claimLink';

vi.unmock('@solana/web3.js');

const wallets = vi.hoisted(() => ({
  selected: null as null | { adapter: { name: string; connected: boolean } },
  phantom: { name: 'Phantom', publicKey: {}, connect: async () => undefined },
}));
vi.mock('@solana/wallet-adapter-react', () => ({
  useConnection: () => ({ connection: { getSlot: async () => 1_000 } }),
  useWallet: () => ({
    wallet: wallets.selected,
    select: (name: string) => { wallets.selected = { adapter: { name, connected: true } }; },
    wallets: [{ adapter: wallets.phantom, readyState: 'Installed' }],
  }),
}));
vi.mock('@/components/WalletProvider', () => ({
  WalletProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@/app/_styx/StyxScene', () => ({ default: () => <div data-testid="scene" /> }));

/** A claim link of the given format in the core's layout: format | v | psi 64 | r 64 | oRef 32 | tExp | key 32 | cm 32 | rho 32. */
function claimLink(format: number, v = 1_000_650_000n, tExp = 1_000_000n) {
  const b = new Uint8Array(273);
  const dv = new DataView(b.buffer);
  b[0] = format;
  dv.setBigUint64(1, v, true);
  dv.setBigUint64(1 + 8 + 64 + 64 + 32, tExp, true);
  b.fill(7, 1 + 8 + 64 + 64 + 32 + 8, 1 + 8 + 64 + 64 + 32 + 8 + 32);
  return `styx-claim:${Buffer.from(b).toString('base64url')}`;
}
const ENVELOPE_CLAIM = claimLink(3);
const CLASSIC_CLAIM = claimLink(2);
const SEALED_CLAIM = 'styx-sealed-claim:AAAA';
const addr = { d: 0, o: new Uint8Array(32).fill(5), pk: new Uint8Array(1216).fill(9) };
const ENVELOPE_ADDRESS = encodeStatic(addr);
const CLASSIC_ADDRESS = classicStatic(addr);
const req = { o: new Uint8Array(32).fill(3), S: new Uint8Array(184), amount: 1_000_650_000n, expiry: 0n };
const ENVELOPE_REQUEST = encodeRequest({ ...req, version: REQUEST_VERSION });
const CLASSIC_REQUEST = classicRequest({ ...req, version: 1 });

afterEach(async () => {
  wallets.selected = null;
  window.history.replaceState(null, '', '/');
  (await import('@/app/enveloppes/WalletEntrance')).forgetHeldPayment();
});

describe('the pool a link names', () => {
  it('reads it from the first byte, here in the browser', () => {
    expect(claimLinkPool(ENVELOPE_CLAIM)).toBe('envelope');
    expect(claimLinkPool(SEALED_CLAIM)).toBe('envelope');
    expect(claimLinkPool(CLASSIC_CLAIM)).toBe('classic');
    expect(claimLinkPool(`  ${ENVELOPE_CLAIM} `)).toBe('envelope');
    expect(claimLinkPool('hello')).toBeNull();
    expect(payTextPool(ENVELOPE_ADDRESS)).toBe('envelope');
    expect(payTextPool(ENVELOPE_REQUEST)).toBe('envelope');
    expect(payTextPool(CLASSIC_ADDRESS)).toBe('classic');
    expect(payTextPool(CLASSIC_REQUEST)).toBe('classic');
    expect(payTextPool('')).toBeNull();
  });

  it('reads every payment fragment, percent-encoded or not; a partner intent is classic', () => {
    expect(fragmentPool(`#claim=${ENVELOPE_CLAIM}`)).toBe('envelope');
    expect(fragmentPool(`#claim=${encodeURIComponent(ENVELOPE_CLAIM)}`)).toBe('envelope');
    expect(fragmentPool(`#claim=${encodeURIComponent(SEALED_CLAIM)}`)).toBe('envelope');
    expect(fragmentPool(`#claim=${CLASSIC_CLAIM}`)).toBe('classic');
    expect(fragmentPool(`#${ENVELOPE_CLAIM}`)).toBe('envelope');
    expect(fragmentPool(`#address=${ENVELOPE_ADDRESS}`)).toBe('envelope');
    expect(fragmentPool(`#request=${ENVELOPE_REQUEST}`)).toBe('envelope');
    expect(fragmentPool(`#address=${CLASSIC_ADDRESS}`)).toBe('classic');
    expect(fragmentPool(`#request=${CLASSIC_REQUEST}`)).toBe('classic');
    expect(fragmentPool('#intent=abc')).toBe('classic');
    expect(fragmentPool('#main')).toBeNull();
    expect(fragmentPool('')).toBeNull();
  });

  it('the envelope wallet reads both claim formats, the previous one format 2 only', () => {
    expect(readClaimLink(ENVELOPE_CLAIM)?.amount).toBe(1_000_650_000n);
    expect(readClaimLink(CLASSIC_CLAIM)?.amount).toBe(1_000_650_000n);
    expect(classicReadClaimLink(CLASSIC_CLAIM)?.amount).toBe(1_000_650_000n);
    expect(classicReadClaimLink(ENVELOPE_CLAIM)).toBeNull();
  });

  it('the envelope wallet shares its addresses and requests on its own entrance, and reads that link back', () => {
    const url = payShareUrl('address', ENVELOPE_ADDRESS, 'https://styx.example');
    expect(url).toBe(`https://styx.example/app?pool=envelope#address=${ENVELOPE_ADDRESS}`);
    expect(payLinkFromUrl(url)).toMatchObject({ kind: 'address', text: ENVELOPE_ADDRESS });
    expect(payLinkFromUrl(`https://styx.example/app?wallet=styx#address=${ENVELOPE_ADDRESS}`)).toMatchObject({ kind: 'address' });
    expect(payLinkFromUrl(`https://styx.example/pay#request=${ENVELOPE_REQUEST}`)).toMatchObject({ kind: 'request' });
    expect(payLinkFromUrl(`https://styx.example/app#address=${ENVELOPE_ADDRESS}`)).toBeNull();
    expect(payLinkFromUrl(`https://styx.example/app?wallet=classic#address=${ENVELOPE_ADDRESS}`)).toBeNull();
  });
});

describe('/app: a payment link stays on the envelope entrance or opens the previous wallet', () => {
  async function mount(url: string) {
    window.history.replaceState(null, '', url);
    const go = vi.fn();
    const { default: ClassicPaymentLink } = await import('@/app/(pay)/app/ClassicPaymentLink');
    render(<ClassicPaymentLink go={go} />);
    return go;
  }

  it('an envelope link (its byte, or ?pool=envelope) stays here', async () => {
    for (const url of [`/app#claim=${encodeURIComponent(ENVELOPE_CLAIM)}`, `/app#claim=${encodeURIComponent(SEALED_CLAIM)}`,
      `/app#address=${ENVELOPE_ADDRESS}`, `/app#request=${ENVELOPE_REQUEST}`,
      `/app?pool=envelope#address=${CLASSIC_ADDRESS}`, `/app?pool=envelope#claim=${encodeURIComponent(CLASSIC_CLAIM)}`]) {
      const go = await mount(url);
      expect(go, url).not.toHaveBeenCalled();
    }
  });

  it('a link of the previous wallet opens it, as before', async () => {
    for (const hash of [`#claim=${encodeURIComponent(CLASSIC_CLAIM)}`, `#address=${CLASSIC_ADDRESS}`, `#request=${CLASSIC_REQUEST}`, '#intent=abc']) {
      const go = await mount(`/app?pool=other${hash}`);
      expect(go).toHaveBeenCalledTimes(1);
      const target = new URL(go.mock.calls[0][0]);
      expect(target.pathname + target.search).toBe('/app?wallet=classic');
      expect(target.hash).toBe(hash);
    }
  });

  it('a link pasted later into the same tab is read again', async () => {
    const go = await mount('/app');
    expect(go).not.toHaveBeenCalled();
    window.location.hash = `#claim=${encodeURIComponent(ENVELOPE_CLAIM)}`;
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(go).not.toHaveBeenCalled();
    window.location.hash = `#claim=${encodeURIComponent(CLASSIC_CLAIM)}`;
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(go).toHaveBeenCalledWith(expect.stringContaining('/app?wallet=classic#claim='));
  });
});

describe('the entrance carries a payment into the envelope wallet the user picks', () => {
  async function mount(url: string) {
    window.history.replaceState(null, '', url);
    const go = vi.fn();
    const { WalletChoices } = await import('@/app/enveloppes/WalletEntrance');
    render(<WalletChoices go={go} />);
    return go;
  }

  it('Phantom: the payment follows in the fragment', async () => {
    const hash = `#claim=${encodeURIComponent(ENVELOPE_CLAIM)}`;
    const go = await mount(`/app?pool=envelope${hash}`);
    fireEvent.click(screen.getByRole('button', { name: en.v2site.envelopes.phantom }));
    await waitFor(() => expect(go).toHaveBeenCalledWith(`/app?wallet=phantom${hash}`));
  });

  it('Phantom with no payment, or a fragment that is not one: /app?wallet=phantom alone', async () => {
    for (const url of ['/app', '/app#main']) {
      const go = await mount(url);
      fireEvent.click(screen.getAllByRole('button', { name: en.v2site.envelopes.phantom }).at(-1)!);
      await waitFor(() => expect(go).toHaveBeenCalledWith('/app?wallet=phantom'));
      wallets.selected = null;
    }
  });

  it('the words: the payment follows in the fragment', async () => {
    const hash = `#address=${ENVELOPE_ADDRESS}`;
    await mount(`/app?pool=envelope${hash}`);
    const words = screen.getByRole('link', { name: en.v2site.envelopes.styxWallet }) as HTMLAnchorElement;
    words.addEventListener('click', (event) => event.preventDefault());
    words.click();
    expect(words.search).toBe('?wallet=styx');
    expect(words.hash).toBe(hash);
  });

  it('the words with a payment: the click never reaches a window listener (Lenis anchors would throw on it)', async () => {
    const hash = `#address=${ENVELOPE_ADDRESS}`;
    await mount(`/app?pool=envelope${hash}`);
    const words = screen.getByRole('link', { name: en.v2site.envelopes.styxWallet }) as HTMLAnchorElement;
    const onWindow = vi.fn();
    window.addEventListener('click', onWindow);
    words.addEventListener('click', (event) => event.preventDefault());
    try {
      words.click();
      expect(words.hash).toBe(hash);
      expect(onWindow).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('click', onWindow);
    }
  });

  it('the words with no payment: the click is left alone', async () => {
    await mount('/app');
    const words = screen.getAllByRole('link', { name: en.v2site.envelopes.styxWallet }).at(-1) as HTMLAnchorElement;
    const onWindow = vi.fn();
    window.addEventListener('click', onWindow);
    words.addEventListener('click', (event) => event.preventDefault());
    try {
      words.click();
      expect(words.hash).toBe('');
      expect(onWindow).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('click', onWindow);
    }
  });
});

describe('D83: the entrance takes an envelope payment off the address bar at once and keeps it in page memory', () => {
  async function mountEntrance(url: string) {
    window.history.replaceState(null, '', url);
    const { default: WalletEntrance } = await import('@/app/enveloppes/WalletEntrance');
    render(<WalletEntrance />);
  }
  const ENVELOPE_LINKS = () => [
    `/app?pool=envelope#claim=${encodeURIComponent(ENVELOPE_CLAIM)}`, `/app#claim=${encodeURIComponent(ENVELOPE_CLAIM)}`,
    `/app#address=${ENVELOPE_ADDRESS}`, `/app?pool=envelope#request=${ENVELOPE_REQUEST}`, `/enveloppes#claim=${encodeURIComponent(SEALED_CLAIM)}`,
    `/app?pool=envelope#address=${CLASSIC_ADDRESS}`,
  ];

  it('an envelope payment leaves the URL on load; the path and query stay; history gets no new entry', async () => {
    for (const url of ENVELOPE_LINKS()) {
      const before = window.history.length;
      await mountEntrance(url);
      await waitFor(() => expect(window.location.hash, url).toBe(''));
      const u = new URL(url, 'http://localhost');
      expect(window.location.pathname + window.location.search).toBe(u.pathname + u.search);
      expect(window.history.length).toBe(before);
      cleanup();
      (await import('@/app/enveloppes/WalletEntrance')).forgetHeldPayment();
    }
  });

  it('the held payment still goes to the wallet picked: the words link and Phantom', async () => {
    const hash = `#address=${ENVELOPE_ADDRESS}`;
    await mountEntrance(`/app?pool=envelope${hash}`);
    await waitFor(() => expect(window.location.hash).toBe(''));
    const words = screen.getByRole('link', { name: en.v2site.envelopes.styxWallet }) as HTMLAnchorElement;
    words.addEventListener('click', (event) => event.preventDefault());
    words.click();
    expect(words.search).toBe('?wallet=styx');
    expect(words.hash).toBe(hash);
    cleanup();
    const go = vi.fn();
    const { WalletChoices } = await import('@/app/enveloppes/WalletEntrance');
    render(<WalletChoices go={go} />);
    fireEvent.click(screen.getByRole('button', { name: en.v2site.envelopes.phantom }));
    await waitFor(() => expect(go).toHaveBeenCalledWith(`/app?wallet=phantom${hash}`));
  });

  it('a payment of the previous wallet is left in the URL for ClassicPaymentLink, and nothing is held', async () => {
    for (const hash of [`#claim=${encodeURIComponent(CLASSIC_CLAIM)}`, `#address=${CLASSIC_ADDRESS}`, '#intent=abc', '#main']) {
      await mountEntrance(`/app?pool=other${hash}`);
      await new Promise((r) => setTimeout(r, 0));
      expect(window.location.hash).toBe(hash);
      const words = screen.getByRole('link', { name: en.v2site.envelopes.styxWallet }) as HTMLAnchorElement;
      words.addEventListener('click', (event) => event.preventDefault());
      words.click();
      expect(words.hash).toBe(hash === '#main' ? '' : hash);
      cleanup();
    }
  });

  it('an envelope payment pasted later into the same tab leaves the URL too', async () => {
    await mountEntrance('/app');
    const hash = `#claim=${encodeURIComponent(ENVELOPE_CLAIM)}`;
    window.location.hash = hash;
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await waitFor(() => expect(window.location.hash).toBe(''));
    const words = screen.getByRole('link', { name: en.v2site.envelopes.styxWallet }) as HTMLAnchorElement;
    words.addEventListener('click', (event) => event.preventDefault());
    words.click();
    expect(words.hash).toBe(hash);
  });

  it('the Phantom wallet page (WalletChoices alone) does not touch the URL: AppV2 clears it after the wallet opens', async () => {
    const hash = `#claim=${encodeURIComponent(ENVELOPE_CLAIM)}`;
    window.history.replaceState(null, '', `/app?wallet=phantom${hash}`);
    const { WalletChoices } = await import('@/app/enveloppes/WalletEntrance');
    render(<WalletChoices go={vi.fn()} />);
    await new Promise((r) => setTimeout(r, 0));
    expect(window.location.hash).toBe(hash);
  });
});

describe('/claim: the button opens the wallet of the link', () => {
  async function mount(link: string) {
    window.history.replaceState(null, '', `/claim#${link}`);
    const go = vi.fn();
    const { default: ClaimLanding } = await import('@/app/claim/ClaimLanding');
    render(<ClaimLanding go={go} />);
    return go;
  }

  it('an envelope link: its Claim button opens the envelope entrance, and nothing points to the previous wallet', async () => {
    const go = await mount(ENVELOPE_CLAIM);
    fireEvent.click(await screen.findByRole('button', { name: en.v2.claimPage.button }));
    expect(go).toHaveBeenCalledWith(`/app?pool=envelope#claim=${encodeURIComponent(ENVELOPE_CLAIM)}`);
    expect(screen.queryByTestId('claim-envelope-wallet')).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });

  it('a link of the previous wallet: its Claim button opens it, with the envelope wallet as a second choice', async () => {
    const go = await mount(CLASSIC_CLAIM);
    fireEvent.click(await screen.findByRole('button', { name: en.v2.claimPage.button }));
    expect(go).toHaveBeenCalledWith(`/app#claim=${encodeURIComponent(CLASSIC_CLAIM)}`);
    const second = screen.getByTestId('claim-envelope-wallet');
    expect(second).toHaveAttribute('href', `/app?pool=envelope#claim=${encodeURIComponent(CLASSIC_CLAIM)}`);
    expect(second).toHaveTextContent(en.v2.claimPage.envelopeWallet);
    fireEvent.click(second);
    expect(go).toHaveBeenLastCalledWith(`/app?pool=envelope#claim=${encodeURIComponent(CLASSIC_CLAIM)}`);
  });

  it('a sealed link goes straight to the envelope entrance and shows nothing here', async () => {
    const go = await mount(SEALED_CLAIM);
    await waitFor(() => expect(go).toHaveBeenCalledWith(`/app?pool=envelope#claim=${encodeURIComponent(SEALED_CLAIM)}`));
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText(en.v2.claimPage.invalidTitle)).toBeNull();
  });
});

describe('/pay: an envelope address or request is paid from the envelope entrance', () => {
  async function mount(hash: string, kept?: string) {
    window.history.replaceState(kept ? { [KEPT_PAY]: kept } : null, '', `/pay${hash}`);
    const forward = vi.fn();
    const { default: PayLanding } = await import('@/app/pay/PayLanding');
    render(<PayLanding forward={forward} />);
    return forward;
  }

  it('an envelope one: read with the envelope decoders, its button opens the envelope entrance', async () => {
    for (const [kind, text] of [['address', ENVELOPE_ADDRESS], ['request', ENVELOPE_REQUEST]] as const) {
      const forward = await mount(`#${kind}=${text}`);
      expect(forward).not.toHaveBeenCalled();
      expect(await screen.findByTestId('pay-connect')).toHaveAttribute('href', `/app?pool=envelope#${kind}=${text}`);
      cleanup();
    }
  });

  it('opened from a short link (/r keeps it in the tab entry, not in the address): the same, with nothing in the address', async () => {
    const forward = await mount('', `#address=${ENVELOPE_ADDRESS}`);
    expect(forward).not.toHaveBeenCalled();
    expect(await screen.findByTestId('pay-connect')).toHaveAttribute('href', `/app?pool=envelope#address=${ENVELOPE_ADDRESS}`);
    expect(window.location.hash).toBe('');
  });

  it("keeps the previous wallet's own page for one of its links", async () => {
    const forward = await mount(`#request=${CLASSIC_REQUEST}`);
    expect(forward).not.toHaveBeenCalled();
    expect(await screen.findByTestId('pay-connect')).toHaveAttribute('href', `/app#request=${CLASSIC_REQUEST}`);
  });
});
