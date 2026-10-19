import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import { base64url } from '../../../../packages/pool-core/src/notes';
import { platformCsprng, randomBytes } from '../../../../packages/pool-core/src/rng';
import { encodeClaimLink, newLinkKey } from '../../../../packages/pool-core/src/claim';
import { sealShortLink, shortLinkPayload, shortLinkSecrets, shortLinkWalletKey } from '../../../../packages/pool-core/src/shortLink';
import { lockClaimLink, newLockDraft, pickupIdOf, sealK2, XLOCK_BOX_BYTES, type LockDraft } from '../../../../packages/pool-core/src/xlock';
import type { LinkReader } from '../../../../packages/pool-core/src/transport/shortLink';
import type { XLockClient } from '../../../../packages/pool-core/src/transport/xlock';
import { KEPT_CLAIM, keptInEntry } from '@/lib/pay-v2/keptFragment';

/**
 * /r with a locked link (the X lock, founder 2026-10-17): the short link opens to "locked", never to an amount or a
 * claim landing; "Sign in with X" opens the popup with what the worker needs and the page's session public key only;
 * K2 comes back sealed to the page's session (the worker's pickup slot, or the popup's message), and then the claim
 * link it unlocks takes the tab's place and /claim's landing shows it, as for a free link.
 */

vi.unmock('@solana/web3.js');
vi.mock('@solana/wallet-adapter-react', () => ({
  useConnection: () => ({ connection: { getSlot: async () => 1_000 } }),
}));
vi.mock('@/components/WalletProvider', () => ({ WalletProvider: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('@/app/_styx/StyxScene', () => ({ default: () => <div data-testid="scene" /> }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), prefetch: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/r',
  useSearchParams: () => new URLSearchParams(),
  notFound: vi.fn(),
}));

const rb = (n: number) => randomBytes(platformCsprng, n);
const WALLET = shortLinkWalletKey(new Uint8Array(32).fill(8));
const xl = en.xlock;

function claimLink(): string {
  return encodeClaimLink({ v: 7_000_000n, psi: rb(64), r: rb(64), oRef: rb(32), tExp: 99_999n, key: newLinkKey(rb).key, cm: rb(32), rho: rb(32) });
}

/** a locked link in a short link the worker holds; the worker's K2 for it; its pickup slots */
function world() {
  const text = claimLink();
  const draft: LockDraft = newLockDraft('loofta', platformCsprng);
  const locked = lockClaimLink(text, draft);
  const { s, r } = shortLinkSecrets(WALLET, shortLinkPayload('claim', locked));
  const blob = sealShortLink(s, shortLinkPayload('claim', locked), platformCsprng, r);
  const read: LinkReader = async (x) => (base64url(x) === base64url(s) ? blob : new Uint8Array(2_089));
  const boxes = new Map<string, Uint8Array>();
  const asked: string[] = [];
  const client = async () => ({ pickup: async (id: string) => { asked.push(id); return boxes.get(id) ?? rb(XLOCK_BOX_BYTES); } }) as unknown as XLockClient;
  /** the worker, after the right X login: K2 sealed to the session the popup was given */
  const release = (popupUrl: string, k2 = draft.k2) => {
    const pub = Buffer.from(new URLSearchParams(new URL(popupUrl, 'http://x').hash.slice(1)).get('p')!, 'base64url');
    const box = sealK2(k2, new Uint8Array(pub), platformCsprng);
    boxes.set(pickupIdOf(new Uint8Array(pub)), box);
    return box;
  };
  return { text, draft, locked, s, read, client, release, asked };
}

async function open(w: ReturnType<typeof world>, popup: Window | null = window) {
  window.history.replaceState(null, '', `/r#${base64url(w.s)}`);
  const opened: string[] = [];
  const openPopup = vi.fn((u: string) => { opened.push(u); return popup; });
  const { default: ShortLinkLanding } = await import('@/app/r/ShortLinkLanding');
  const view = render(<ShortLinkLanding read={w.read} xlock={w.client} openPopup={openPopup} />);
  await act(async () => {});
  await act(async () => {});
  return { view, opened, openPopup };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('/r: a locked link', () => {
  it('verify10 F2: the claim page opens the X popup with window.open and keeps the opener (no noopener, no noreferrer), so /x/login sees a page of this site', async () => {
    const w = world();
    window.history.replaceState(null, '', `/r#${base64url(w.s)}`);
    const spy = vi.spyOn(window, 'open').mockImplementation(() => window);
    const { default: ShortLinkLanding } = await import('@/app/r/ShortLinkLanding');
    render(<ShortLinkLanding read={w.read} xlock={w.client} />);
    await act(async () => {});
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: en.xlock.button }));
    expect(spy).toHaveBeenCalledTimes(1);
    const [url, name, features] = spy.mock.calls[0] as [string, string, string];
    expect(url.startsWith('/x/login#')).toBe(true);
    expect(name).toBe('styx-x-login');
    expect(features).not.toMatch(/noopener|noreferrer/);
    cleanup();
  });

  it('opens to "locked": no amount, no claim landing, the link\'s text nowhere in the tab', async () => {
    const w = world();
    await open(w);
    expect(screen.getByText(xl.title)).toBeInTheDocument();
    expect(screen.getByText(xl.privacy)).toBeInTheDocument();
    expect(screen.queryByTestId('claim-amount')).toBeNull();
    expect(document.body.textContent).not.toMatch(/0\.007/);
    expect(window.location.pathname).toBe('/r');
    expect(window.location.hash).toBe(`#${base64url(w.s)}`);
    expect(fr.xlock.button).toBe('Se connecter avec X');
  });

  it('Sign in with X opens /x/login with the integrator, the lock id, the salt and the session\'s public key, nothing else', async () => {
    const w = world();
    const { opened } = await open(w);
    fireEvent.click(screen.getByRole('button', { name: xl.button }));
    expect(opened).toHaveLength(1);
    const u = new URL(opened[0], 'http://x');
    expect(u.pathname).toBe('/x/login');
    expect(u.search).toBe('');
    const q = new URLSearchParams(u.hash.slice(1));
    expect([...q.keys()].sort()).toEqual(['i', 'l', 'p', 't']);
    expect(q.get('i')).toBe('loofta');
    expect(q.get('l')).toBe(base64url(w.draft.lockId));
    expect(q.get('t')).toBe(base64url(w.draft.salt));
    // neither s, K1, K2, the locked text nor the claim link goes to the popup
    for (const secret of [base64url(w.s), base64url(w.draft.k2), w.locked.slice(10, 60), w.text.slice(11, 60)]) expect(opened[0]).not.toContain(secret);
    expect(screen.getByText(xl.waiting)).toBeInTheDocument();
  });

  it('the box released to this page\'s session (the worker\'s pickup): the unlocked claim link takes the tab\'s place; /claim shows its amount', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const w = world();
    const { opened } = await open(w);
    fireEvent.click(screen.getByRole('button', { name: xl.button }));
    await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
    expect(screen.queryByTestId('claim-amount')).toBeNull();
    w.release(opened[0]);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
    await act(async () => {});
    expect(window.location.pathname).toBe('/claim');
    // I4 2026-10-19: the unlocked link is kept in the tab's history entry, never in its address
    expect(window.location.hash).toBe('');
    expect(keptInEntry(KEPT_CLAIM)).toBe(`#${w.text}`);
    expect(screen.getByTestId('claim-amount').textContent).toBe(en.v2.claimPage.amount.replace('{amount}', '0.007'));
    // the page asked only its own session's pickup id
    expect(new Set(w.asked).size).toBe(1);
  });

  it('a box from the popup (this origin, the window it opened) unlocks at once; from another origin or another window, nothing', async () => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    const popup = frame.contentWindow!;
    const other = document.createElement('iframe');
    document.body.appendChild(other);
    const w = world();
    const { opened } = await open(w, popup);
    fireEvent.click(screen.getByRole('button', { name: xl.button }));
    const box = base64url(w.release(opened[0]));
    w.release(opened[0], rb(32)); // the pickup slot holds nothing useful: only the message can unlock here
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data: { type: 'styx-x-lock', box }, origin: 'https://evil.example', source: popup }));
      window.dispatchEvent(new MessageEvent('message', { data: { type: 'styx-x-lock', box }, origin: window.location.origin, source: other.contentWindow }));
    });
    expect(window.location.pathname).toBe('/r');
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data: { type: 'styx-x-lock', box }, origin: window.location.origin, source: popup }));
    });
    await act(async () => {});
    expect(window.location.pathname).toBe('/claim');
    // I4 2026-10-19: the unlocked link is kept in the tab's history entry, never in its address
    expect(window.location.hash).toBe('');
    expect(keptInEntry(KEPT_CLAIM)).toBe(`#${w.text}`);
  });

  it('I4 2026-10-19: the unlocked claim link never enters an address of the tab (a replaced address is a history record too)', async () => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    const popup = frame.contentWindow!;
    const w = world();
    const { opened } = await open(w, popup);
    const urls: string[] = [];
    const replace = window.history.replaceState.bind(window.history);
    vi.spyOn(window.history, 'replaceState').mockImplementation((data, unused, url) => { urls.push(String(url)); replace(data, unused, url); });
    fireEvent.click(screen.getByRole('button', { name: xl.button }));
    const box = base64url(w.release(opened[0]));
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data: { type: 'styx-x-lock', box }, origin: window.location.origin, source: popup }));
    });
    await act(async () => {});
    expect(screen.getByTestId('claim-amount')).toBeInTheDocument();
    expect(urls.length).toBeGreaterThan(0);
    for (const u of urls) expect(u).not.toContain(w.text.slice(-40));
    expect(keptInEntry(KEPT_CLAIM)).toBe(`#${w.text}`);
  });

  it('a box sealed to another session, a wrong K2 or filler unlocks nothing; a blocked popup says so', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const w = world();
    const { opened } = await open(w);
    fireEvent.click(screen.getByRole('button', { name: xl.button }));
    w.release(opened[0], rb(32));
    await act(async () => { await vi.advanceTimersByTimeAsync(4_200); });
    expect(window.location.pathname).toBe('/r');
    expect(screen.getByText(xl.waiting)).toBeInTheDocument();
    const b = world();
    window.history.replaceState(null, '', '/');
    cleanup();
    await open(b, null);
    fireEvent.click(screen.getByRole('button', { name: xl.button }));
    expect(screen.getByText(xl.blocked)).toBeInTheDocument();
  });
});
