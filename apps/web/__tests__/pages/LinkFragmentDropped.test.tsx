import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import en from '@/i18n/en';
import { encodeRequest } from '../../../../packages/pool-core/src/notes';

/**
 * I4 (plan review 2026-10-19): /claim and /pay read the payment from the fragment and left it in the address bar, so a
 * bearer claim secret or a request stayed in what the tab shows, copies, restores and syncs as its current address.
 * Both pages now drop the fragment as soon as they read it, as /app does (AppV2: AppV2.test.tsx, ShareLinks.test.tsx);
 * the tab's own history entry keeps it (history.state), so a reload or Back shows the same page. Nothing goes to
 * localStorage or sessionStorage. The browser's history database already holds the URL it was opened with: dropping
 * the fragment does not take it out of there (measured, reports/smallfix.md).
 */

vi.unmock('@solana/web3.js');
vi.mock('@solana/wallet-adapter-react', () => ({
  useConnection: () => ({ connection: { getSlot: async () => 1_000 } }),
}));
vi.mock('@/app/_styx/StyxScene', () => ({ default: () => <div data-testid="scene" /> }));

const c = en.v2.claimPage;
const p = en.v2.payPage;

/** A link in the core's layout: 1 | v | psi 64 | r 64 | oRef 32 | tExp | pkB 32 | cm 32 | rho 32. */
function makeLink(v: bigint, tExp: bigint) {
  const b = new Uint8Array(273);
  const dv = new DataView(b.buffer);
  b[0] = 2;
  dv.setBigUint64(1, v, true);
  dv.setBigUint64(1 + 8 + 64 + 64 + 32, tExp, true);
  b.fill(7, 1 + 8 + 64 + 64 + 32 + 8, 1 + 8 + 64 + 64 + 32 + 8 + 32);
  return `styx-claim:${Buffer.from(b).toString('base64url')}`;
}
const request = (amount: bigint) => encodeRequest({ version: 1, o: new Uint8Array(32).fill(3), S: new Uint8Array(184).fill(1), amount, expiry: 0n });
const FIXED = request(5_000_000n);
const OPEN = request(0n);

/** no copy of the secret in the address, the storages or anything the page left behind outside the tab's entry */
function nowhereButTheEntry(secret: string) {
  const piece = secret.slice(-40);
  expect(window.location.hash).toBe('');
  expect(window.location.href).not.toContain(piece);
  for (const s of [localStorage, sessionStorage]) {
    for (let i = 0; i < s.length; i++) expect(`${s.key(i)}=${s.getItem(s.key(i)!)}`).not.toContain(piece);
  }
}

afterEach(() => {
  window.history.replaceState(null, '', '/');
  localStorage.clear();
  sessionStorage.clear();
});

describe('/claim drops the link from the address bar', () => {
  it('hands a sealed envelope to the wallet without opening it on the landing page', async () => {
    const sealed = 'styx-sealed-claim:p01enc1:local-ciphertext-fixture';
    window.history.replaceState(null, '', `/claim#${sealed}`);
    const { default: ClaimLanding } = await import('@/app/claim/ClaimLanding');
    const go = vi.fn();
    render(<ClaimLanding go={go} />);
    await screen.findByText(en.v2.claim.sealedTitle);
    nowhereButTheEntry(sealed);
    screen.getByRole('button', { name: c.button }).click();
    expect(go).toHaveBeenCalledWith(`/app#claim=${encodeURIComponent(sealed)}`);
    expect(screen.queryByTestId('claim-amount')).toBeNull();
  });
  it('after mount the address holds no fragment; the claim still shows, and Claim opens /app with the link', async () => {
    const link = makeLink(500_000_000n, 10_000n);
    window.history.replaceState(null, '', `/claim#${link}`);
    const { default: ClaimLanding } = await import('@/app/claim/ClaimLanding');
    const go = vi.fn();
    render(<ClaimLanding go={go} />);
    expect((await screen.findByTestId('claim-amount')).textContent).toBe(c.amount.replace('{amount}', '0.5'));
    expect(window.location.pathname).toBe('/claim');
    nowhereButTheEntry(link);
    screen.getByRole('button', { name: c.button }).click();
    expect(go).toHaveBeenCalledWith(`/app#claim=${encodeURIComponent(link)}`);
  });

  it('a reload of the same entry shows the claim again; a fresh /claim with no link shows the empty state', async () => {
    const link = makeLink(250_000_000n, 10_000n);
    window.history.replaceState(null, '', `/claim#${link}`);
    const { default: ClaimLanding } = await import('@/app/claim/ClaimLanding');
    const first = render(<ClaimLanding />);
    await screen.findByTestId('claim-amount');
    first.unmount();
    render(<ClaimLanding />);
    expect((await screen.findByTestId('claim-amount')).textContent).toBe(c.amount.replace('{amount}', '0.25'));
    nowhereButTheEntry(link);
  });

  it('another link pasted into the same tab is read, then dropped the same way', async () => {
    const a = makeLink(500_000_000n, 10_000n);
    const b = makeLink(700_000_000n, 10_000n);
    window.history.replaceState(null, '', `/claim#${a}`);
    const { default: ClaimLanding } = await import('@/app/claim/ClaimLanding');
    render(<ClaimLanding />);
    await screen.findByTestId('claim-amount');
    await act(async () => {
      window.history.pushState(null, '', `/claim#${b}`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect((await screen.findByTestId('claim-amount')).textContent).toBe(c.amount.replace('{amount}', '0.7'));
    nowhereButTheEntry(b);
  });

  it('a damaged link is dropped too, and says it does not open', async () => {
    window.history.replaceState(null, '', '/claim#styx-claim:abcdefghijklmnopqrstuvwxyz0123456789abcdefgh');
    const { default: ClaimLanding } = await import('@/app/claim/ClaimLanding');
    render(<ClaimLanding />);
    expect(await screen.findByText(c.invalidTitle)).toBeInTheDocument();
    expect(window.location.hash).toBe('');
  });
});

describe('/pay drops the payment from the address bar', () => {
  it('after mount the address holds no fragment; the payment still shows, and its button carries it to /app', async () => {
    window.history.replaceState(null, '', `/pay#request=${FIXED}`);
    const { default: PayLanding } = await import('@/app/pay/PayLanding');
    const forward = vi.fn();
    render(<PayLanding forward={forward} />);
    expect((await screen.findByTestId('pay-amount')).textContent).toBe(p.amount.replace('{amount}', '0.005'));
    expect(window.location.pathname).toBe('/pay');
    nowhereButTheEntry(FIXED);
    expect(screen.getByRole('link', { name: p.button }).getAttribute('href')).toBe(`/app#request=${FIXED}`);
    expect(forward).not.toHaveBeenCalled();
  });

  it('a reload of the same entry shows the payment again, and does not go on to /app', async () => {
    window.history.replaceState(null, '', `/pay#request=${OPEN}`);
    const { default: PayLanding } = await import('@/app/pay/PayLanding');
    const first = render(<PayLanding forward={vi.fn()} />);
    await screen.findByTestId('pay-amount');
    first.unmount();
    const forward = vi.fn();
    render(<PayLanding forward={forward} />);
    expect((await screen.findByTestId('pay-amount')).textContent).toBe(p.choose);
    await act(async () => {});
    expect(forward).not.toHaveBeenCalled();
    nowhereButTheEntry(OPEN);
  });

  it('another payment pasted into the same tab is read, then dropped the same way; a plain /pay still goes on to /app', async () => {
    window.history.replaceState(null, '', `/pay#request=${FIXED}`);
    const { default: PayLanding } = await import('@/app/pay/PayLanding');
    const view = render(<PayLanding forward={vi.fn()} />);
    await screen.findByTestId('pay-amount');
    await act(async () => {
      window.history.pushState(null, '', `/pay#request=${OPEN}`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect((await screen.findByTestId('pay-amount')).textContent).toBe(p.choose);
    nowhereButTheEntry(OPEN);
    view.unmount();
    window.history.replaceState(null, '', '/pay');
    const forward = vi.fn();
    render(<PayLanding forward={forward} />);
    await act(async () => {});
    expect(forward).toHaveBeenCalledWith('/app');
  });
});
