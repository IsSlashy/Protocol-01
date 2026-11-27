import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { PayV2Context, type PayV2Value } from '@/lib/pay-v2/wire';
import en from '@/i18n/en';

/**
 * sdkv2-2026-10-17, brief question 4: the partner page never receives a secret, a balance, a note or the link. The
 * frame (components/embed/EmbedFrame.tsx) runs here against a stand-in private balance; every message it posts to its
 * parent is recorded, through a link payment, a claim and a pairing, and must be a ready or a status and nothing else.
 */

const LOOFTA = 'https://www.loofta.com';
const ID = 'abcdef0123456789';
const SECRET = 'q'.repeat(42) + 'g';
const WORDS = Array.from({ length: 24 }, (_, i) => ['abandon', 'ability', 'able'][i % 3]);
const CLAIM = (() => {
  const b = new Uint8Array(273).fill(5);
  b[0] = 2;
  new DataView(b.buffer).setBigUint64(1, 250_000_000n, true);
  new DataView(b.buffer).setBigUint64(169, 10_000_000n, true);
  return 'styx-claim:' + Buffer.from(b).toString('base64url');
})();
const SHORT = `https://styx.cash/r#${SECRET}`;
const REQUEST_TEXT = 'R'.repeat(311);
// an open Styx payment request (no amount in it) and one that names its own amount (lib/pay-v2/amount.ts layout)
const OPEN_REQUEST = (() => {
  const raw = Uint8Array.from({ length: 233 }, (_, i) => (i === 0 ? 1 : 7));
  raw.fill(0, 217, 225);
  return Buffer.from(raw).toString('base64url');
})();
const PRICED_REQUEST = Buffer.from(Uint8Array.from({ length: 233 }, (_, i) => (i === 0 ? 1 : 7))).toString('base64url');

const live: { value: PayV2Value; frames: unknown[] } = { value: { wallet: null, depositSigner: null }, frames: [] };
vi.mock('@/components/WalletProvider', () => ({ WalletProvider: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('next/dynamic', () => ({
  default: () => (props: { frame?: unknown; children?: ReactNode }) => {
    live.frames.push(props.frame);
    return <PayV2Context.Provider value={live.value}>{props.children}</PayV2Context.Provider>;
  },
}));
const chain = vi.hoisted(() => ({ slot: 1_000 }));
vi.mock('@solana/wallet-adapter-react', () => ({ useConnection: () => ({ connection: { getSlot: async () => chain.slot } }) }));
vi.mock('@/lib/v2/live/idbStore', () => {
  const kv = new Map<string, Uint8Array>();
  return { idbStore: () => ({ get: async (k: string) => kv.get(k), put: async (k: string, v: Uint8Array) => void kv.set(k, v) }) };
});
vi.mock('@/lib/net/shortLinkRead', () => ({ openShortLinkHere: vi.fn(async () => ({ payload: CLAIM })) }));
// disarm() as the real gate does it: off, and a press not taken, until the test wakes it (follow: false keeps it awake)
const gateMock = vi.hoisted(() => ({ accepts: true, armed: true, disarms: 0, follow: true, covered: false }));
// a public Solana wallet as parseRecipient reads it (the web3 decoder answers differently across this file's tests)
const WALLET = '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU';
vi.mock('@/lib/pay-v2/amount', async (orig) => {
  const real = await orig<typeof import('@/lib/pay-v2/amount')>();
  return { ...real, parseRecipient: (s: string) => (s === '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU' ? { kind: 'address', address: s } : real.parseRecipient(s)) };
});
const disarm = () => {
  gateMock.disarms += 1;
  if (gateMock.follow) [gateMock.armed, gateMock.accepts] = [false, false];
};
vi.mock('@/lib/embed/confirmGate', () => ({ useConfirmGate: () => ({ armed: gateMock.armed, press: () => {}, accepts: () => gateMock.accepts, disarm, covered: gateMock.covered }) }));

function wallet(o: { ready: bigint }) {
  return {
    balance: () => ({ v2: { ready: o.ready, maturing: [] }, v1: { lamports: 0n }, totalLamports: o.ready }),
    poolParams: () => ({ F: 650_000n, V_min: 2_250_000n, V_exit: 1_600_000n }),
    planPayment: vi.fn(() => ({ id: 'p1', route: { route: 'v2' }, guard: { verdict: 'send', reasons: [] } })),
    prepare: vi.fn(async () => ({ cancel: vi.fn() })),
    send: vi.fn(async () => ({ planId: 'p1', attempts: 1, slot: 5n, claimLink: CLAIM })),
    createRequest: vi.fn(async () => ({ id: 'r1', text: REQUEST_TEXT })),
    claim: vi.fn(async () => ({ planId: 'c1', attempts: 1, slot: 6n })),
    on: () => () => {},
    syncState: () => ({ everSynced: true }),
    shortLink: vi.fn(async () => SHORT),
  };
}

let parent: { postMessage: ReturnType<typeof vi.fn> };
const posted = () => parent.postMessage.mock.calls;

function deliver(origin: string, source: unknown, data: unknown) {
  const e = new Event('message');
  Object.defineProperties(e, { origin: { value: origin }, source: { value: source }, data: { value: data } });
  act(() => {
    window.dispatchEvent(e);
  });
}

async function frame(id = 'loofta') {
  const { default: EmbedFrame } = await import('@/components/embed/EmbedFrame');
  return render(<EmbedFrame integratorId={id} />);
}

/** every message the partner page got: a ready, a status of four fields or (inline) a height, to its own origin, nothing else */
function surfaceIsStatusesOnly() {
  for (const [msg, target] of posted()) {
    expect(target).toBe(LOOFTA);
    const keys = Object.keys(msg).sort();
    if (msg.type === 'styx:ready') expect(keys).toEqual(['type', 'v']);
    else if (msg.type === 'styx:size') {
      expect(keys).toEqual(['height', 'type', 'v']);
      expect(Number.isInteger(msg.height)).toBe(true);
    } else {
      expect(keys).toEqual(['id', 'status', 'type', 'v']);
      expect(['sent', 'claimed', 'cancelled', 'refused', 'failed', 'closed']).toContain(msg.status);
    }
    const text = JSON.stringify(msg);
    for (const s of [CLAIM, SECRET, 'styx-claim', REQUEST_TEXT, WORDS[0], '250000000', '0.25', 'r#']) expect(text).not.toContain(s);
  }
}

beforeEach(() => {
  gateMock.accepts = true;
  gateMock.armed = true;
  gateMock.disarms = 0;
  gateMock.follow = true;
  gateMock.covered = false;
  chain.slot = 1_000;
  vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
  parent = { postMessage: vi.fn() };
  Object.defineProperty(window, 'parent', { value: parent, configurable: true });
  live.frames.length = 0;
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(async () => {}) }, configurable: true });
});
afterEach(() => {
  vi.unstubAllEnvs();
  window.history.replaceState(null, '', '/');
  Object.defineProperty(window, 'parent', { value: window, configurable: true });
  vi.restoreAllMocks();
});

describe('the SDK frame: what a partner page receives', () => {
  it('not framed, or an unknown integrator: refused, and not a word to anyone', async () => {
    Object.defineProperty(window, 'parent', { value: window, configurable: true });
    const spy = vi.spyOn(window, 'postMessage');
    await frame();
    expect(screen.getByTestId('embed-refused')).toBeInTheDocument();
    expect(spy).not.toHaveBeenCalled();
    Object.defineProperty(window, 'parent', { value: parent, configurable: true });
    await frame('evil');
    expect(posted()).toEqual([]);
  });

  it('the frame wears the integrator look from its config: background, text and accent colours', async () => {
    live.value = { wallet: wallet({ ready: 1_000_000_000n }) as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    const root = screen.getByTestId('embed-frame');
    expect(root.style.backgroundColor).toBe('rgb(10, 10, 12)');
    expect(root.style.color).toBe('rgb(234, 231, 223)');
    expect((root.querySelector('header') as HTMLElement).style.borderBottom).toContain('rgb(57, 197, 187)');
    expect(screen.queryByTestId('embed-logo')).toBeNull();
  });

  it('a theme that asks for more: its face, its corners, a filled main button and its wordmark, from the config alone', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_EMBED_LOOFTA_DEMO_ORIGINS', 'http://localhost:3330');
    live.value = { wallet: wallet({ ready: 1_000_000_000n }) as never, depositSigner: null, privateBalance: null, opening: false };
    await frame('loofta-demo');
    const root = screen.getByTestId('embed-frame');
    expect(root.style.backgroundColor).toBe('rgb(15, 15, 18)');
    expect(root.style.color).toBe('rgb(244, 242, 236)');
    expect(root.style.fontFamily).toContain('var(--embed-font-manrope)');
    expect(root.className).toContain('--embed-font-manrope');
    expect(root.style.getPropertyValue('--embed-radius')).toBe('18px');
    expect(root.style.getPropertyValue('--embed-accent')).toBe('#ff5a1a');
    expect(root.hasAttribute('data-embed-radius')).toBe(true);
    expect(root.hasAttribute('data-embed-fill')).toBe(true);
    const logo = screen.getByTestId('embed-logo') as HTMLImageElement;
    expect(logo.getAttribute('src')).toBe('/embed/logos/loofta-demo.svg');
    expect([logo.style.height, logo.style.width]).toEqual(['16px', 'auto']);
    // Styx stays Styx: its wordmark, and nothing of the page's own
    expect(root.querySelector('header p')!.textContent).toBe('Styx');
  });

  it('a theme of colours alone keeps Styx corners, face and button', async () => {
    live.value = { wallet: wallet({ ready: 1_000_000_000n }) as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    const root = screen.getByTestId('embed-frame');
    expect(root.hasAttribute('data-embed-radius')).toBe(false);
    expect(root.hasAttribute('data-embed-fill')).toBe(false);
    expect(root.style.fontFamily).toBe('');
    expect(root.style.getPropertyValue('--embed-radius')).toBe('');
  });

  it('a link payment: a ready, then "sent"; the link stays in the frame, under the integrator claim page', async () => {
    live.value = { wallet: wallet({ ready: 1_000_000_000n }) as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    expect(posted()).toEqual([[{ type: 'styx:ready', v: 2 }, LOOFTA]]);
    // from another origin or window, or another shape: ignored
    deliver('https://evil.example', parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    deliver(LOOFTA, {}, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    expect(screen.queryByTestId('embed-link')).toBeNull();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    const confirm = await screen.findByTestId('embed-confirm');
    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
    fireEvent.click(confirm);
    const url = await screen.findByTestId('embed-link-url');
    await waitFor(() => expect(url.textContent).toBe(`${LOOFTA}/r#${SECRET}`));
    // founder 2026-10-17: Copy takes a short message with the link, nothing about the sender
    fireEvent.click(screen.getByTestId('embed-copy'));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(`0.25 SOL for you, sent privately. Open this link to claim it: ${LOOFTA}/r#${SECRET}`);
    // founder 2026-10-17: the partner's claim page first, the styx.cash form of the same secret as a quiet alternative
    fireEvent.click(screen.getByTestId('embed-copy-styx'));
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(`${window.location.origin}/r#${SECRET}`);
    // a second request is not taken
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: 'zzzzzzzzzzzzzzzz', mode: 'link', amount: '9' });
    fireEvent.click(screen.getByTestId('embed-close'));
    expect(posted().map((c) => c[0].status ?? c[0].type)).toEqual(['styx:ready', 'sent', 'closed']);
    surfaceIsStatusesOnly();
  });

  it('a click the confirm gate refuses is never swallowed: the frame says to click again, sends nothing, and the next click sends', async () => {
    const w = wallet({ ready: 1_000_000_000n });
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    const confirm = await screen.findByTestId('embed-confirm');
    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
    expect(confirm.getAttribute('data-gate')).toBe('armed');
    gateMock.accepts = false;
    fireEvent.click(confirm);
    expect(await screen.findByTestId('embed-gate-again')).toBeInTheDocument();
    expect(confirm.getAttribute('data-gate')).toBe('refused');
    expect(w.send).not.toHaveBeenCalled();
    gateMock.accepts = true;
    fireEvent.click(confirm);
    await screen.findByTestId('embed-link-url');
    expect(w.send).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('embed-gate-again')).toBeNull();
    surfaceIsStatusesOnly();
  });

  it('a click always ends in something seen: the prepared payment a send takes is never cancelled under it; a failure says why with Try again', async () => {
    // r2 and r5 (2026-10-17): the state leaving "idle" re-ran the proof effect, whose clean-up cancelled the payment the
    // send was using: no link, no line, the balance unspent
    const w = wallet({ ready: 1_000_000_000n });
    const preps: { cancel: ReturnType<typeof vi.fn> }[] = [];
    w.prepare = vi.fn(async () => {
      const p = { cancel: vi.fn() };
      preps.push(p);
      return p;
    }) as never;
    let fail = true;
    w.send = vi.fn(async (pp: { cancel: ReturnType<typeof vi.fn> }) => {
      await new Promise((r) => setTimeout(r, 30));
      if (pp.cancel.mock.calls.length) throw new Error('the proof was cancelled under the send');
      if (fail) throw Object.assign(new Error('relayer'), { code: 'relayer' });
      return { planId: 'p1', attempts: 1, slot: 5n, claimLink: CLAIM };
    }) as never;
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    const confirm = await screen.findByTestId('embed-confirm');
    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
    fireEvent.click(confirm);
    // a failure: said, with Try again; the partner is told nothing yet
    await screen.findByTestId('embed-failed');
    expect(preps[0].cancel).not.toHaveBeenCalled();
    expect(posted().map((c) => c[0].status ?? c[0].type)).toEqual(['styx:ready']);
    fail = false;
    fireEvent.click(screen.getByTestId('embed-retry'));
    await waitFor(() => expect(w.prepare).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('embed-confirm')).toHaveAttribute('aria-disabled', 'false'));
    fireEvent.click(screen.getByTestId('embed-confirm'));
    await screen.findByTestId('embed-link-url');
    expect(preps).toHaveLength(2);
    expect(preps[1].cancel).not.toHaveBeenCalled();
    expect(posted().map((c) => c[0].status ?? c[0].type)).toEqual(['styx:ready', 'sent']);
    surfaceIsStatusesOnly();
  });

  it('a wallet view replaced while the frame sends never cancels the payment the send holds', async () => {
    const w = wallet({ ready: 1_000_000_000n });
    const prepared = { cancel: vi.fn() };
    w.prepare = vi.fn(async () => prepared) as never;
    let finish: (v: unknown) => void = () => {};
    w.send = vi.fn(() => new Promise((r) => { finish = r; })) as never;
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    const r = await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    const confirm = await screen.findByTestId('embed-confirm');
    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
    fireEvent.click(confirm);
    await waitFor(() => expect(w.send).toHaveBeenCalledTimes(1));
    // PayV2Live gives a new view object on a walletReady event, a read-route change or a stale-link hint
    live.value = { ...live.value, wallet: { ...w } as never };
    const { default: EmbedFrame } = await import('@/components/embed/EmbedFrame');
    r.rerender(<EmbedFrame integratorId="loofta" />);
    await act(async () => {});
    expect(prepared.cancel).not.toHaveBeenCalled();
    await act(async () => finish({ planId: 'p1', attempts: 1, slot: 5n, claimLink: CLAIM }));
    await screen.findByTestId('embed-link-url');
    expect(prepared.cancel).not.toHaveBeenCalled();
  });

  it('send: the partner names a Styx request and the amount; the frame shows both, the user confirms, the partner hears sent', async () => {
    const w = wallet({ ready: 1_000_000_000n });
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'send', amount: '0.25', to: OPEN_REQUEST });
    expect((await screen.findByTestId('embed-recipient')).textContent).toContain(OPEN_REQUEST.slice(-8));
    const confirm = screen.getByTestId('embed-confirm');
    expect(confirm.textContent).toBe('Pay 0.25 SOL');
    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
    expect(w.planPayment).toHaveBeenCalledWith(expect.objectContaining({ to: { kind: 'request', text: OPEN_REQUEST }, amountLamports: 250_000_000n }));
    fireEvent.click(confirm);
    await screen.findByTestId('embed-paid');
    expect(posted().map((c) => c[0].status ?? c[0].type)).toEqual(['styx:ready', 'sent']);
    surfaceIsStatusesOnly();
    expect(JSON.stringify(posted())).not.toContain(OPEN_REQUEST);
  });

  it('Cancel is the last word: the payment ends in the frame, and no later click pays what the partner was told was cancelled', async () => {
    // verify6-2026-10-17: the frame said "cancelled" and kept its confirm; a click after it paid, and the "sent" that
    // followed was held back (one final status), so a partner heard "cancelled" for a payment that landed
    const w = wallet({ ready: 1_000_000_000n });
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'send', amount: '0.25', to: OPEN_REQUEST });
    const confirm = await screen.findByTestId('embed-confirm');
    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
    const pp = await w.prepare.mock.results[0].value;
    fireEvent.click(screen.getByTestId('embed-cancel'));
    expect((await screen.findByTestId('embed-cancelled')).textContent).toContain('Loofta was told you stopped it');
    expect(screen.queryByTestId('embed-confirm')).toBeNull();
    expect(screen.queryByTestId('embed-cancel')).toBeNull();
    // the proof made for it is dropped, and nothing is sent
    await waitFor(() => expect(pp.cancel).toHaveBeenCalled());
    expect(w.send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('embed-close'));
    expect(posted().map((c) => c[0].status ?? c[0].type)).toEqual(['styx:ready', 'cancelled', 'closed']);
    surfaceIsStatusesOnly();
  });

  it('send: a public Solana wallet, a damaged recipient or a request for another amount is refused before anything is planned', async () => {
    for (const to of [WALLET, 'not-a-recipient', PRICED_REQUEST]) {
      parent.postMessage.mockClear();
      const w = wallet({ ready: 1_000_000_000n });
      live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
      const r = await frame();
      deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'send', amount: '0.25', to });
      await screen.findByTestId('embed-send-refused');
      expect(w.planPayment).not.toHaveBeenCalled();
      expect(screen.queryByTestId('embed-confirm')).toBeNull();
      await waitFor(() => expect(posted().map((c) => c[0].status ?? c[0].type)).toEqual(['styx:ready', 'refused']));
      r.unmount();
    }
  });

  it('a claim on the partner page: the secret opened here, claimed into this site balance, then "claimed"', async () => {
    const w = wallet({ ready: 0n });
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'claim', secret: SECRET });
    // the bonus: claim on styx.cash instead, a new tab with the secret after the "#" only, no opener, no referrer
    const styx = await screen.findByTestId('embed-claim-styx');
    expect(styx.getAttribute('href')).toBe(`${window.location.origin}/r#${SECRET}`);
    expect(styx.getAttribute('href')).not.toContain('?');
    expect(styx.getAttribute('target')).toBe('_blank');
    expect(styx.getAttribute('rel')).toBe('noopener noreferrer');
    fireEvent.click(await screen.findByTestId('embed-claim-button'));
    await screen.findByTestId('embed-claimed');
    expect(w.claim).toHaveBeenCalledWith(CLAIM);
    // the frame body hears it from the claim view one draw later (as in the gone and expired test)
    await waitFor(() => expect(screen.queryByTestId('embed-claim-styx')).toBeNull());
    expect(screen.getByTestId('embed-back').getAttribute('href')).toBe(`${LOOFTA}/`);
    expect(screen.getByTestId('embed-back').getAttribute('target')).toBe('_top');
    expect(posted().map((c) => c[0].status ?? c[0].type)).toEqual(['styx:ready', 'claimed']);
    surfaceIsStatusesOnly();
  });

  it('two clicks on the confirm in one batch pay once (verify6 probe P1)', async () => {
    const w = wallet({ ready: 1_000_000_000n });
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    const confirm = await screen.findByTestId('embed-confirm');
    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
    act(() => {
      fireEvent.click(confirm);
      fireEvent.click(confirm);
    });
    await screen.findByTestId('embed-link-url');
    expect(w.send).toHaveBeenCalledTimes(1);
    expect(posted().map((c) => c[0].status ?? c[0].type)).toEqual(['styx:ready', 'sent']);
  });

  it('two clicks on Claim in one batch claim once (verify6 probe P2)', async () => {
    const w = wallet({ ready: 0n });
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'claim', secret: SECRET });
    const button = await screen.findByTestId('embed-claim-button');
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    await screen.findByTestId('embed-claimed');
    expect(w.claim).toHaveBeenCalledTimes(1);
  });

  it('a claim clicked before its payment landed: "still landing", a sync and a try by itself; a failure keeps Try again and tells the partner nothing (r9)', async () => {
    // r9 (devnet 2026-10-17): the receiver clicked 18 s after the link was made, the core refused 'claim-unlanded', and
    // the frame said "not landed yet" with its only button disabled for good; it does what /app's claim does instead
    const unlanded = () => Object.assign(new Error('the claim note has not landed yet: sync first'), { code: 'claim-unlanded' });
    const w = { ...wallet({ ready: 0n }), resync: vi.fn() };
    w.claim = vi
      .fn()
      .mockRejectedValueOnce(unlanded())
      .mockRejectedValueOnce(new Error('the relayer is away'))
      .mockResolvedValueOnce({ planId: 'c1', attempts: 1, slot: 6n });
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'claim', secret: SECRET });
    const button = await screen.findByTestId('embed-claim-button');
    vi.useFakeTimers();
    try {
      await act(async () => fireEvent.click(button));
      expect(screen.getByTestId('embed-claim-landing').textContent).toBe(en.v2site.claim.landing);
      // framedesign-2026-10-20 (founder): the claim waits with the ferryman, in place of its buttons
      expect(screen.getByTestId('embed-claiming').querySelector('[data-testid="ferry"]')).not.toBeNull();
      expect(screen.queryByTestId('embed-claim-button')).toBeNull();
      expect(document.body.textContent).not.toMatch(/not landed yet|has not landed/);
      expect(w.resync).toHaveBeenCalledTimes(1);
      await act(async () => vi.advanceTimersByTimeAsync(20_000));
      expect(w.claim).toHaveBeenCalledTimes(2);
      // another failure: said here with Try again; the partner hears nothing until the user ends it
      expect(screen.getByTestId('embed-claim-failed').textContent).toContain(en.v2.embed.failed.split('{reason}')[0]);
      expect(screen.queryByTestId('embed-claim-landing')).toBeNull();
      expect(posted().map((c) => c[0].status ?? c[0].type)).toEqual(['styx:ready']);
      await act(async () => fireEvent.click(screen.getByTestId('embed-retry')));
    } finally {
      vi.useRealTimers();
    }
    await screen.findByTestId('embed-claimed');
    expect(w.claim).toHaveBeenCalledTimes(3);
    expect(posted().map((c) => c[0].status ?? c[0].type)).toEqual(['styx:ready', 'claimed']);
    surfaceIsStatusesOnly();
  });

  it('a link that does not open (claimed, taken back, never made) or has expired offers no "Claim on styx.cash instead"', async () => {
    // r9 diagnosis (devnet 2026-10-17): a secret naming no link showed "This link does not open" and, under it, the
    // styx.cash alternative, which cannot claim it either
    const { openShortLinkHere } = await import('@/lib/net/shortLinkRead');
    live.value = { wallet: wallet({ ready: 0n }) as never, depositSigner: null, privateBalance: null, opening: false };
    vi.mocked(openShortLinkHere).mockResolvedValueOnce({ error: 'gone' } as never);
    const gone = await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'claim', secret: SECRET });
    await screen.findByText(en.v2.embed.claimGone);
    // the frame body hears it from the claim view one draw later
    await waitFor(() => expect(screen.queryByTestId('embed-claim-styx')).toBeNull());
    expect(posted().map((c) => c[0].status ?? c[0].type)).toEqual(['styx:ready', 'refused']);
    gone.unmount();
    // past its t_exp (the stand-in link expires at slot 10,000,000; the chain is at 20,000,000)
    chain.slot = 20_000_000;
    parent.postMessage.mockClear();
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'claim', secret: SECRET });
    await screen.findByText(en.v2.embed.claimExpired);
    await waitFor(() => expect(screen.queryByTestId('embed-claim-styx')).toBeNull());
  });

  it('a claim whose payment never lands in the retry window: said plainly, Try again offered, nothing told', async () => {
    const unlanded = () => Object.assign(new Error('the claim note has not landed yet: sync first'), { code: 'claim-unlanded' });
    const w = { ...wallet({ ready: 0n }), resync: vi.fn() };
    w.claim = vi.fn(async () => {
      throw unlanded();
    });
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'claim', secret: SECRET });
    const button = await screen.findByTestId('embed-claim-button');
    vi.useFakeTimers();
    try {
      await act(async () => fireEvent.click(button));
      await act(async () => vi.advanceTimersByTimeAsync(16 * 60_000));
    } finally {
      vi.useRealTimers();
    }
    expect(screen.queryByTestId('embed-claim-landing')).toBeNull();
    expect(screen.getByTestId('embed-claim-failed').textContent).toContain(en.v2site.claim.landingStill.replace('{minutes}', '15'));
    expect(screen.getByTestId('embed-retry')).not.toBeDisabled();
    expect(posted().map((c) => c[0].status ?? c[0].type)).toEqual(['styx:ready']);
  });

  it('a balance short of the payment and no tab open: the same light styx.cash tab is opened again and asked for exactly the shortfall', async () => {
    const w = wallet({ ready: 0n });
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    const tab = { postMessage: vi.fn(), closed: false };
    const open = vi.spyOn(window, 'open').mockImplementation(() => tab as unknown as Window);
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    expect(await screen.findByTestId('embed-confirm')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(await screen.findByTestId('embed-pair-start'));
    const nonce = /#pair=loofta\.([0-9a-f]{32})$/.exec(String(open.mock.calls[0][0]))![1];
    expect(open.mock.calls[0][2]).toBeUndefined();
    deliver(window.location.origin, tab, { type: 'styx:pair', v: 1, integrator: 'loofta', nonce, words: WORDS });
    // an open request (the user chooses the amount in the tab) and the least to add: exactly the shortfall
    await waitFor(() => expect(tab.postMessage).toHaveBeenCalledWith({ type: 'styx:fund', v: 1, nonce, request: REQUEST_TEXT, min: '250650000' }, window.location.origin));
    expect(w.createRequest).toHaveBeenCalledWith({});
    // the balance this frame already holds is not opened again from the words
    expect(live.frames.every((f) => (f as { words: unknown }).words === null)).toBe(true);
    surfaceIsStatusesOnly();
  });

  it('framedesign-2026-10-20 (founder asked 9.99 SOL while he wanted 1): the partner amount changes while the tab is open: the tab is asked again with the new shortfall, from the same open request; lowered until covered, it is told to close', async () => {
    const w = wallet({ ready: 100_000_000n });
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    const tab = { postMessage: vi.fn(), closed: false };
    const open = vi.spyOn(window, 'open').mockImplementation(() => tab as unknown as Window);
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    fireEvent.click(await screen.findByTestId('embed-pair-start'));
    const nonce = /#pair=loofta\.([0-9a-f]{32})$/.exec(String(open.mock.calls[0][0]))![1];
    deliver(window.location.origin, tab, { type: 'styx:pair', v: 1, integrator: 'loofta', nonce, words: WORDS });
    const fund = (min: string | null) => [{ type: 'styx:fund', v: 1, nonce, request: min === null ? null : REQUEST_TEXT, min }, window.location.origin] as const;
    const asks = () => tab.postMessage.mock.calls.filter((c) => c[0].type === 'styx:fund').map((c) => c[0].min);
    await waitFor(() => expect(asks()).toEqual(['150650000']));
    // the partner lowers the amount: asked again at once, with the new shortfall, the same open request
    deliver(LOOFTA, parent, { type: 'styx:amount', v: 2, id: ID, amount: '0.12' });
    await waitFor(() => expect(asks()).toEqual(['150650000', '20650000']));
    expect(tab.postMessage).toHaveBeenLastCalledWith(...fund('20650000'));
    expect(w.createRequest).toHaveBeenCalledTimes(1);
    // the same shortfall again: nothing more asked
    deliver(LOOFTA, parent, { type: 'styx:amount', v: 2, id: ID, amount: '0.12' });
    await act(async () => {});
    expect(asks()).toHaveLength(2);
    // lowered until this balance covers it: the tab is told nothing more is needed (it closes itself)
    deliver(LOOFTA, parent, { type: 'styx:amount', v: 2, id: ID, amount: '0.05' });
    await waitFor(() => expect(tab.postMessage).toHaveBeenLastCalledWith(...fund(null)));
    surfaceIsStatusesOnly();
  });

  it('framedesign-2026-10-20: a shortfall beyond one note (10 SOL from an empty balance) is said in the frame; nothing is asked of a tab, which would drop it', async () => {
    window.history.replaceState(null, '', '/embed/loofta?layout=inline');
    const w = { ...wallet({ ready: 0n }), poolParams: () => ({ F: 650_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10_000_000_000n }) };
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '10' });
    await screen.findByTestId('embed-confirm');
    expect(screen.getByTestId('embed-line').textContent).toBe('More than one top-up can add: lower the amount by at least 0.00065 SOL.');
    // no Top up while it is beyond: the confirm stays, asleep
    expect(screen.queryByTestId('embed-pair-start')).toBeNull();
    expect(screen.getByTestId('embed-confirm')).toHaveAttribute('aria-disabled', 'true');
    // lowered under the note: Top up again, and its ask follows
    deliver(LOOFTA, parent, { type: 'styx:amount', v: 2, id: ID, amount: '9.9' });
    await waitFor(() => expect(screen.getByTestId('embed-pair-start')).toBeInTheDocument());
    expect(screen.getByTestId('embed-line').textContent).toBe('9.90065 SOL missing.');
    expect(w.createRequest).not.toHaveBeenCalled();
    const tab = { postMessage: vi.fn(), closed: false };
    const open = vi.spyOn(window, 'open').mockImplementation(() => tab as unknown as Window);
    fireEvent.click(screen.getByTestId('embed-pair-start'));
    const nonce = /#pair=loofta\.([0-9a-f]{32})$/.exec(String(open.mock.calls[0][0]))![1];
    deliver(window.location.origin, tab, { type: 'styx:pair', v: 1, integrator: 'loofta', nonce, words: WORDS });
    const asks = () => tab.postMessage.mock.calls.filter((c) => c[0].type === 'styx:fund').map((c) => c[0].min);
    await waitFor(() => expect(asks()).toEqual(['9900650000']));
    // raised beyond the note while the tab is open: said here, nothing new asked of the tab
    deliver(LOOFTA, parent, { type: 'styx:amount', v: 2, id: ID, amount: '10' });
    await waitFor(() => expect(screen.getByTestId('embed-line').textContent).toBe('More than one top-up can add: lower the amount by at least 0.00065 SOL.'));
    await act(async () => {});
    expect(asks()).toEqual(['9900650000']);
  });

  it('framedesign-2026-10-20: a payment the core cannot build is said in the line, and its check goes to the console, redacted', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const w = wallet({ ready: 1_000_000_000n });
    w.prepare = vi.fn(async () => {
      throw Object.assign(new Error(`witness outside the relation: Membership(0) ${'f'.repeat(64)}`), { code: 'relation' });
    }) as never;
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    expect((await screen.findByText(new RegExp(en.v2.errors.relation))).textContent).toContain(en.v2.embed.failed.split('{reason}')[0]);
    expect(warn).toHaveBeenCalledWith("[styx] the frame's proof stopped: [relation] Error: witness outside the relation: Membership(0) ffff...");
    surfaceIsStatusesOnly();
    expect(JSON.stringify(posted())).not.toContain('Membership');
  });

  it('a balance whose arriving funds cover the payment asks the tab for nothing more (verify6 mutant V14)', async () => {
    // paired just now, the site's balance holds 0 ready and 0.3 SOL arriving: the 0.25 payment and its fee are covered
    // once it lands, so the tab is told to end, not asked to pay again
    live.value = { wallet: null, depositSigner: null, privateBalance: { signToOpen: async () => {} } as never, opening: false };
    const tab = { postMessage: vi.fn(), closed: false };
    const open = vi.spyOn(window, 'open').mockImplementation(() => tab as unknown as Window);
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    fireEvent.click(await screen.findByTestId('embed-pair-start'));
    const nonce = /#pair=loofta\.([0-9a-f]{32})$/.exec(String(open.mock.calls[0][0]))![1];
    const w = {
      ...wallet({ ready: 0n }),
      balance: () => ({ v2: { ready: 0n, maturing: [{ v: 300_000_000n }] }, v1: { lamports: 0n }, totalLamports: 300_000_000n }),
    };
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    deliver(window.location.origin, tab, { type: 'styx:pair', v: 1, integrator: 'loofta', nonce, words: WORDS });
    await waitFor(() => expect(tab.postMessage).toHaveBeenCalledWith({ type: 'styx:fund', v: 1, nonce, request: null, min: null }, window.location.origin));
    expect(w.createRequest).not.toHaveBeenCalled();
    surfaceIsStatusesOnly();
  });

  it('no balance on this site yet: the pairing tab gives the words to the frame alone, never to the partner', async () => {
    live.value = { wallet: null, depositSigner: null, privateBalance: { signToOpen: async () => {} } as never, opening: false };
    const tab = { postMessage: vi.fn(), closed: false };
    const open = vi.spyOn(window, 'open').mockImplementation(() => tab as unknown as Window);
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    fireEvent.click(await screen.findByTestId('embed-pair-start'));
    const url = String(open.mock.calls[0][0]);
    expect(open.mock.calls[0][1]).toBe('_blank');
    // no "noopener": the frame needs the tab's handle, and only the tab it opened may answer it
    expect(open.mock.calls[0][2]).toBeUndefined();
    const m = /^(.+)\/embed\/pair#pair=loofta\.([0-9a-f]{32})$/.exec(url)!;
    expect(m[1]).toBe(window.location.origin);
    const nonce = m[2];
    // the partner page (another origin) or another window cannot hand words in
    deliver(LOOFTA, tab, { type: 'styx:pair', v: 1, integrator: 'loofta', nonce, words: WORDS });
    deliver(window.location.origin, parent, { type: 'styx:pair', v: 1, integrator: 'loofta', nonce, words: WORDS });
    expect(tab.postMessage).not.toHaveBeenCalled();
    deliver(window.location.origin, tab, { type: 'styx:pair', v: 1, integrator: 'loofta', nonce, words: WORDS });
    expect(tab.postMessage).toHaveBeenCalledWith({ type: 'styx:paired', v: 1, nonce }, window.location.origin);
    await waitFor(() => expect(live.frames.at(-1)).toMatchObject({ storeName: 'styx-embed-pb-loofta', words: WORDS }));
    expect(posted().map((c) => c[0].type)).toEqual(['styx:ready']);
    surfaceIsStatusesOnly();
  });

  it('the same tab funds the new balance, or is told to close when nothing is missing (a claim)', async () => {
    // a link payment: once the balance opens from the words, the frame asks the tab for exactly what it lacks
    live.value = { wallet: null, depositSigner: null, privateBalance: { signToOpen: async () => {} } as never, opening: false };
    const tab = { postMessage: vi.fn(), closed: false };
    const open = vi.spyOn(window, 'open').mockImplementation(() => tab as unknown as Window);
    const r = await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    fireEvent.click(await screen.findByTestId('embed-pair-start'));
    const nonce = /#pair=loofta\.([0-9a-f]{32})$/.exec(String(open.mock.calls[0][0]))![1];
    live.value = { wallet: wallet({ ready: 100_000_000n }) as never, depositSigner: null, privateBalance: null, opening: false };
    deliver(window.location.origin, tab, { type: 'styx:pair', v: 1, integrator: 'loofta', nonce, words: WORDS });
    await waitFor(() => expect(tab.postMessage).toHaveBeenCalledWith({ type: 'styx:fund', v: 1, nonce, request: REQUEST_TEXT, min: '150650000' }, window.location.origin));
    r.unmount();

    // a claim: nothing to fund, the tab is told to close as soon as the balance is open
    live.value = { wallet: null, depositSigner: null, privateBalance: { signToOpen: async () => {} } as never, opening: false };
    const tab2 = { postMessage: vi.fn(), closed: false };
    open.mockImplementation(() => tab2 as unknown as Window);
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'claim', secret: SECRET });
    fireEvent.click(await screen.findByTestId('embed-pair-start'));
    const nonce2 = /#pair=loofta\.([0-9a-f]{32})$/.exec(String(open.mock.calls[1][0]))![1];
    live.value = { wallet: wallet({ ready: 0n }) as never, depositSigner: null, privateBalance: null, opening: false };
    deliver(window.location.origin, tab2, { type: 'styx:pair', v: 1, integrator: 'loofta', nonce: nonce2, words: WORDS });
    await waitFor(() => expect(tab2.postMessage).toHaveBeenCalledWith({ type: 'styx:fund', v: 1, nonce: nonce2, request: null, min: null }, window.location.origin));
    surfaceIsStatusesOnly();
  });
});

describe('sdkux-2026-10-17: the frame inline in the partner card (the loader container mode)', () => {
  const inline = () => window.history.replaceState(null, '', '/embed/loofta?layout=inline');
  const kinds = () => posted().map((c) => c[0].status ?? c[0].type).filter((k) => k !== 'styx:size');

  it('one compact block (framedesign-2026-10-20): the amount large with its fee, "Pay privately", one line, the balance and Cancel, the small Styx mark; one box of a fixed height', async () => {
    inline();
    // this site already holds one unclaimed link
    const w = { ...wallet({ ready: 1_000_000_000n }), claimRefunds: () => [{ id: 'c0', lamports: 4_000_000n, tExp: 9_000_000n, claimed: false, link: CLAIM }], refundClaim: vi.fn() };
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    expect(screen.getByTestId('embed-frame').getAttribute('data-layout')).toBe('inline');
    // no title bar, no rule, no footer of its own: the block and the Styx mark
    expect(screen.getByTestId('embed-frame').querySelector('header')).toBeNull();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    const confirm = await screen.findByTestId('embed-confirm');
    expect(screen.getByTestId('embed-amount-line').textContent).toBe('0.25 SOL fee 0.00065 SOL');
    expect(confirm.textContent).toBe('Pay privately');
    // proved and awake: the one line protects the payer; the longer words are its tooltip
    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
    expect(screen.getByTestId('embed-line').textContent).toBe(en.v2.embed.linkShort);
    expect(screen.getByTestId('embed-line').getAttribute('title')).toBe(en.v2.embed.linkLine);
    expect(screen.getByTestId('embed-balance').textContent).toBe('Balance 1 SOL');
    expect(screen.getByTestId('embed-balance').getAttribute('title')).toBe('Your balance on Loofta: 1 SOL');
    const mark = screen.getByTestId('embed-mark');
    expect(mark.textContent).toBe('Secured by Styx');
    expect(mark.getAttribute('title')).toBe(en.v2.embed.partnerSees.replace('{name}', 'Loofta'));
    expect(screen.getByTestId('embed-devnet').getAttribute('title')).toBe(en.v2.embed.devnet);
    expect(screen.getByTestId('embed-cancel')).toBeInTheDocument();
    // no "Done" beside Cancel before the payment ended
    expect(screen.queryByTestId('embed-close')).toBeNull();
    const box = screen.getByTestId('embed-box');
    expect(box.style.height).toBe('10rem');
    expect(box.contains(confirm)).toBe(true);
    // no card inside the partner's card
    expect(screen.getByTestId('embed-link').className).not.toContain('card');
    // this site's unclaimed links: one small link in the foot; the list only on demand
    expect(screen.getByTestId('embed-links-open').textContent).toBe('Links (1)');
    expect(screen.queryByTestId('v2-unclaimed')).toBeNull();
    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
    fireEvent.click(confirm);
    const url = await screen.findByTestId('embed-link-url');
    await waitFor(() => expect(url.textContent).toBe(`${LOOFTA}/r#${SECRET}`));
    // the link area, in the same box: Copy (the message and the link), Share where the browser has it, the Styx link
    expect(box.contains(url)).toBe(true);
    expect(box.style.height).toBe('10rem');
    expect(screen.getByTestId('embed-amount-line').textContent).toBe('0.25 SOL link ready');
    expect(screen.getByTestId('embed-copy').textContent).toBe('Copy link');
    expect(screen.queryByTestId('embed-share')).toBeNull();
    fireEvent.click(screen.getByTestId('embed-copy'));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(`0.25 SOL for you, sent privately. Open this link to claim it: ${LOOFTA}/r#${SECRET}`);
    await screen.findByText('Copied');
    fireEvent.click(screen.getByTestId('embed-copy-styx'));
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(`${window.location.origin}/r#${SECRET}`);
    // "Done" in the link block's own foot, inside the fixed box (devnet r3: never below it)
    const done = await screen.findByTestId('embed-close');
    expect(screen.getByTestId('embed-sent').contains(done)).toBe(true);
    expect(box.contains(done)).toBe(true);
    // the unclaimed links, in place of the block, then back to it
    fireEvent.click(screen.getByTestId('embed-links-open'));
    expect(box.contains(await screen.findByTestId('v2-unclaimed'))).toBe(true);
    expect(screen.getByTestId('embed-sent').closest('[hidden]')).not.toBeNull();
    fireEvent.click(screen.getByTestId('embed-links-close'));
    expect(screen.queryByTestId('v2-unclaimed')).toBeNull();
    expect(screen.getByTestId('embed-sent').closest('[hidden]')).toBeNull();
    fireEvent.click(done);
    expect(kinds()).toEqual(['styx:ready', 'sent', 'closed']);
    // the message and the link never reached the partner page
    surfaceIsStatusesOnly();
    expect(JSON.stringify(posted())).not.toContain('sent privately');
  });

  it('a page that keeps the clipboard from the frame (devnet r2): Copy says so and shows the whole link to select, and tells the page nothing', async () => {
    inline();
    (navigator.clipboard.writeText as ReturnType<typeof vi.fn>).mockRejectedValue(new DOMException('Write permission denied.', 'NotAllowedError'));
    live.value = { wallet: wallet({ ready: 1_000_000_000n }) as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    const confirm = await screen.findByTestId('embed-confirm');
    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
    fireEvent.click(confirm);
    const url = await screen.findByTestId('embed-link-url');
    expect(url.className).toContain('truncate');
    fireEvent.click(screen.getByTestId('embed-copy'));
    expect((await screen.findByTestId('embed-copy-failed')).textContent).toBe(en.v2.embed.copyBlocked);
    expect(url.className).toContain('select-all');
    expect(url.className).not.toContain('truncate');
    expect(screen.getByTestId('embed-copy').textContent).toBe('Copy link');
    expect(kinds()).toEqual(['styx:ready', 'sent']);
    surfaceIsStatusesOnly();
  });

  it('Share, where the browser has one, hands the message and the link to the system sheet from the frame, never to the page', async () => {
    inline();
    const share = vi.fn(async () => {});
    Object.defineProperty(navigator, 'share', { value: share, configurable: true });
    try {
      live.value = { wallet: wallet({ ready: 1_000_000_000n }) as never, depositSigner: null, privateBalance: null, opening: false };
      await frame();
      deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
      const confirm = await screen.findByTestId('embed-confirm');
      await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
      fireEvent.click(confirm);
      await waitFor(() => expect(screen.getByTestId('embed-link-url').textContent).toBe(`${LOOFTA}/r#${SECRET}`));
      fireEvent.click(screen.getByTestId('embed-share'));
      expect(share).toHaveBeenCalledWith({ text: '0.25 SOL for you, sent privately. Open this link to claim it:', url: `${LOOFTA}/r#${SECRET}` });
      expect(kinds()).toEqual(['styx:ready', 'sent']);
      surfaceIsStatusesOnly();
    } finally {
      delete (navigator as { share?: unknown }).share;
    }
  });

  it('the gate holds inside the inline frame: the hint only while it waits, a refused click sends nothing and says so', async () => {
    inline();
    const w = wallet({ ready: 1_000_000_000n });
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    gateMock.armed = false;
    const r = await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    const confirm = await screen.findByTestId('embed-confirm');
    await waitFor(() => expect(screen.getByTestId('embed-line').textContent).toBe(en.v2.embed.gateShort));
    expect(confirm).toHaveAttribute('aria-disabled', 'true');
    gateMock.armed = true;
    gateMock.accepts = false;
    const { default: EmbedFrame } = await import('@/components/embed/EmbedFrame');
    r.rerender(<EmbedFrame integratorId="loofta" />);
    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
    expect(screen.getByTestId('embed-line').textContent).toBe(en.v2.embed.linkShort);
    fireEvent.click(confirm);
    expect((await screen.findByTestId('embed-gate-again')).textContent).toBe(en.v2.embed.gateAgain);
    expect(w.send).not.toHaveBeenCalled();
    gateMock.accepts = true;
    fireEvent.click(confirm);
    await screen.findByTestId('embed-link-url');
    expect(w.send).toHaveBeenCalledTimes(1);
  });

  it('short of funds: "Top up" takes the Pay button place, the line says what lacks; no balance yet: the amount, "Set up", one line; no styx.cash on a button', async () => {
    inline();
    live.value = { wallet: wallet({ ready: 0n }) as never, depositSigner: null, privateBalance: null, opening: false };
    const r = await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    const top = await screen.findByTestId('embed-pair-start');
    expect(top.textContent).toBe(en.v2.embed.topUp);
    // where it leads, in its tooltip
    expect(top.getAttribute('title')).toBe(en.v2.embed.topUpTitle);
    expect(screen.queryByTestId('embed-confirm')).toBeNull();
    expect(screen.getByTestId('embed-line').textContent).toBe('0.25065 SOL missing.');
    expect(screen.getByTestId('embed-balance').textContent).toBe('Balance 0 SOL');
    expect(screen.getByTestId('embed-cancel')).toBeInTheDocument();
    for (const b of screen.getByTestId('embed-frame').querySelectorAll('button, a')) expect(b.textContent).not.toMatch(/styx\.cash/i);
    r.unmount();
    live.value = { wallet: null, depositSigner: null, privateBalance: { signToOpen: async () => {} } as never, opening: false };
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    const pair = await screen.findByTestId('embed-pair');
    expect(pair.textContent).toBe(en.v2.embed.setUp + en.v2.embed.setUpLine);
    expect(screen.getByTestId('embed-pair-start').getAttribute('title')).toBe(en.v2.embed.pairShort.replace('{name}', 'Loofta'));
    expect(screen.getByTestId('embed-amount-line').textContent).toBe('0.25 SOL');
    expect(screen.getByTestId('embed-box').contains(pair)).toBe(true);
    for (const b of screen.getByTestId('embed-frame').querySelectorAll('button, a')) expect(b.textContent).not.toMatch(/styx\.cash/i);
    surfaceIsStatusesOnly();
  });

  it('Cancel ends it in the box, then Done: the partner hears cancelled, then closed', async () => {
    inline();
    const w = wallet({ ready: 1_000_000_000n });
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    await screen.findByTestId('embed-confirm');
    fireEvent.click(screen.getByTestId('embed-cancel'));
    await screen.findByTestId('embed-cancelled');
    expect(screen.queryByTestId('embed-confirm')).toBeNull();
    const done = await screen.findByTestId('embed-close');
    // the block's one action once it ended, in the same box
    expect(screen.getByTestId('embed-cancelled').contains(done)).toBe(true);
    expect(screen.getByTestId('embed-box').style.height).toBe('10rem');
    fireEvent.click(done);
    expect(w.send).not.toHaveBeenCalled();
    expect(kinds()).toEqual(['styx:ready', 'cancelled', 'closed']);
  });

  it('framedesign-2026-10-20: every state is the same compact block of 10rem (the loader\'s own first height); the frame tells that one height', async () => {
    inline();
    const heights = new Set<string>();
    const look = () => heights.add(screen.getByTestId('embed-box').style.height);
    // no request yet
    live.value = { wallet: wallet({ ready: 1_000_000_000n }) as never, depositSigner: null, privateBalance: null, opening: false };
    let r = await frame();
    look();
    r.unmount();
    // no balance for this site yet, then opening it
    live.value = { wallet: null, depositSigner: null, privateBalance: { signToOpen: async () => {} } as never, opening: false };
    r = await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    await screen.findByTestId('embed-pair');
    look();
    r.unmount();
    live.value = { wallet: null, depositSigner: null, privateBalance: { signToOpen: async () => {} } as never, opening: true };
    r = await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    await screen.findByText(en.v2.embed.openingShort);
    look();
    r.unmount();
    // short of funds, ready, sending, failed, sent
    live.value = { wallet: wallet({ ready: 0n }) as never, depositSigner: null, privateBalance: null, opening: false };
    r = await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    await screen.findByTestId('embed-pair-start');
    look();
    r.unmount();
    const w = wallet({ ready: 1_000_000_000n });
    let fail: (e: unknown) => void = () => {};
    w.send = vi.fn(() => new Promise((_ok, no) => (fail = no))) as never;
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    r = await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    const confirm = await screen.findByTestId('embed-confirm');
    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
    look();
    fireEvent.click(confirm);
    await waitFor(() => expect(confirm.textContent).toBe(en.v2.embed.sending));
    look();
    await act(async () => fail(new Error('x')));
    await screen.findByTestId('embed-retry');
    look();
    r.unmount();
    live.value = { wallet: wallet({ ready: 1_000_000_000n }) as never, depositSigner: null, privateBalance: null, opening: false };
    r = await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    const c2 = await screen.findByTestId('embed-confirm');
    await waitFor(() => expect(c2).toHaveAttribute('aria-disabled', 'false'));
    fireEvent.click(c2);
    await screen.findByTestId('embed-link-url');
    look();
    r.unmount();
    // a send the frame refuses
    live.value = { wallet: wallet({ ready: 1_000_000_000n }) as never, depositSigner: null, privateBalance: null, opening: false };
    r = await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'send', amount: '0.25', to: WALLET });
    await screen.findByTestId('embed-send-refused');
    look();
    r.unmount();
    expect([...heights]).toEqual(['10rem']);
  });

  it('framedesign-2026-10-20 (founder): the ferryman for a deposit and a claim only; every other wait keeps its spinner or its line', async () => {
    inline();
    const ferryIn = (el: Element) => el.querySelector('[data-testid="ferry"]');
    const ferries = () => screen.queryAllByTestId('ferry');
    // the balance opening: the spinner where the button will be, no ferryman
    live.value = { wallet: null, depositSigner: null, privateBalance: { signToOpen: async () => {} } as never, opening: true };
    let r = await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    const opening = await screen.findByText(en.v2.embed.openingShort);
    expect(opening.closest('.embed-skeleton')!.querySelector('.animate-spin')).not.toBeNull();
    expect(ferries()).toHaveLength(0);
    r.unmount();
    // the first setup's tab open: its line alone, no ferryman (a pairing, not a deposit)
    live.value = { wallet: null, depositSigner: null, privateBalance: { signToOpen: async () => {} } as never, opening: false };
    const tab = { postMessage: vi.fn(), closed: false };
    const open = vi.spyOn(window, 'open').mockImplementation(() => tab as unknown as Window);
    r = await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    fireEvent.click(await screen.findByTestId('embed-pair-start'));
    expect((await screen.findByTestId('embed-pair-line')).textContent).toBe(en.v2.embed.tabWaiting);
    expect(ferries()).toHaveLength(0);
    r.unmount();
    // a top-up: the tab open for the deposit, then the deposit on its way: both beside the ferryman
    open.mockClear();
    const short = wallet({ ready: 0n });
    live.value = { wallet: short as never, depositSigner: null, privateBalance: null, opening: false };
    r = await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    fireEvent.click(await screen.findByTestId('embed-pair-start'));
    const topUp = await screen.findByTestId('embed-pair-line');
    expect(topUp.textContent).toBe(en.v2.embed.tabWaiting);
    expect(ferryIn(topUp)).not.toBeNull();
    expect(ferryIn(screen.getByTestId('embed-pair-start'))).toBeNull();
    const nonce = /#pair=loofta\.([0-9a-f]{32})$/.exec(String(open.mock.calls[0][0]))![1];
    deliver(window.location.origin, tab, { type: 'styx:pair', v: 1, integrator: 'loofta', nonce, words: WORDS });
    await waitFor(() => expect(screen.getByTestId('embed-line').textContent).toBe(en.v2.embed.fundWaitingShort));
    const landing = screen.getByTestId('embed-line');
    expect(ferryIn(landing)).not.toBeNull();
    expect(landing.className).toContain('embed-wait');
    r.unmount();
    // the proof being made, then the payment leaving: no ferryman (the spinner in the busy button, as before)
    const w = wallet({ ready: 1_000_000_000n });
    let proved: (v: unknown) => void = () => {};
    w.prepare = vi.fn(() => new Promise((ok) => (proved = ok))) as never;
    w.send = vi.fn(() => new Promise(() => {})) as never;
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    r = await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    const confirm = await screen.findByTestId('embed-confirm');
    await waitFor(() => expect(screen.getByTestId('embed-line').textContent).toBe(en.v2.embed.provingShort));
    expect(screen.getByTestId('embed-line').className).not.toContain('embed-wait');
    expect(ferries()).toHaveLength(0);
    await act(async () => proved({ cancel: vi.fn() }));
    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
    fireEvent.click(confirm);
    await waitFor(() => expect(confirm.textContent).toBe(en.v2.embed.sending));
    expect(confirm.querySelector('.animate-spin')).not.toBeNull();
    expect(ferries()).toHaveLength(0);
    r.unmount();
    // a claim into this site balance: the ferryman where the buttons were, then claimed
    const c = wallet({ ready: 0n });
    let claimed: (v: unknown) => void = () => {};
    c.claim = vi.fn(() => new Promise((ok) => (claimed = ok))) as never;
    live.value = { wallet: c as never, depositSigner: null, privateBalance: null, opening: false };
    r = await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'claim', secret: SECRET });
    fireEvent.click(await screen.findByTestId('embed-claim-button'));
    const claiming = await screen.findByTestId('embed-claiming');
    expect(claiming.textContent).toBe(' ' + en.v2.embed.claiming);
    expect(ferryIn(claiming)).not.toBeNull();
    expect(screen.queryByTestId('embed-claim-button')).toBeNull();
    expect(screen.getByTestId('embed-box').style.height).toBe('10rem');
    await act(async () => claimed({ planId: 'c1', attempts: 1, slot: 6n }));
    await screen.findByTestId('embed-claimed');
    expect(ferries()).toHaveLength(0);
  });

  it('lisavideo f2: the tab paid and closed: the funds are landing, beside the ferryman, never Top up again; only its own tab says so; Top up again 15 min later', async () => {
    inline();
    const short = wallet({ ready: 0n });
    live.value = { wallet: short as never, depositSigner: null, privateBalance: null, opening: false };
    const tab = { postMessage: vi.fn(), closed: false };
    const open = vi.spyOn(window, 'open').mockImplementation(() => tab as unknown as Window);
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    fireEvent.click(await screen.findByTestId('embed-pair-start'));
    const nonce = /#pair=loofta\.([0-9a-f]{32})$/.exec(String(open.mock.calls[0][0]))![1];
    deliver(window.location.origin, tab, { type: 'styx:pair', v: 1, integrator: 'loofta', nonce, words: WORDS });
    await waitFor(() => expect(screen.getByTestId('embed-line').textContent).toBe(en.v2.embed.fundWaitingShort));
    // the clock alone is faked: the frame's own look every 2 s stays real
    vi.useFakeTimers({ toFake: ['Date'] });
    const line = () => screen.getByTestId('embed-line').textContent;
    try {
      // its word from another window, another origin or another nonce: nothing
      deliver(window.location.origin, {}, { type: 'styx:funded', v: 1, nonce });
      deliver(LOOFTA, tab, { type: 'styx:funded', v: 1, nonce });
      deliver(window.location.origin, tab, { type: 'styx:funded', v: 1, nonce: nonce.replace(/^./, (c) => (c === '0' ? '1' : '0')) });
      // closed without that word: the shortfall again, with Top up
      tab.closed = true;
      await waitFor(() => expect(line()).toBe('0.25065 SOL missing.'), { timeout: 5_000 });
      expect(screen.getByTestId('embed-pair-start')).toBeInTheDocument();
      // the tab said its payment left, then closed: landing, beside the ferryman, no Top up
      deliver(window.location.origin, tab, { type: 'styx:funded', v: 1, nonce });
      await waitFor(() => expect(line()).toBe(en.v2.embed.fundWaitingShort), { timeout: 5_000 });
      expect(screen.getByTestId('embed-line').querySelector('[data-testid="ferry"]')).not.toBeNull();
      expect(screen.queryByTestId('embed-pair-start')).toBeNull();
      // still landing 14 minutes later; past 15, the shortfall and Top up again
      vi.setSystemTime(Date.now() + 14 * 60_000);
      await act(async () => new Promise((r) => setTimeout(r, 2_500)));
      expect(line()).toBe(en.v2.embed.fundWaitingShort);
      vi.setSystemTime(Date.now() + 61_000);
      await waitFor(() => expect(line()).toBe('0.25065 SOL missing.'), { timeout: 5_000 });
      expect(screen.getByTestId('embed-pair-start')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
    surfaceIsStatusesOnly();
  }, 30_000);

  it('an amount the frame can never pay (under the smallest note) is said in the line, not a confirm that never wakes', async () => {
    inline();
    live.value = { wallet: wallet({ ready: 1_000_000_000n }) as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.001' });
    await screen.findByTestId('embed-confirm');
    // privacy-2026-11 fix 10: a link carries at least the link minimum (V_min + F), so its claim keeps something
    expect(screen.getByTestId('embed-line').textContent).toBe('The smallest payment link is 0.0029 SOL, so its claim keeps something after the fee.');
  });

  it('the frame tells its height and nothing else: to the integrator origins before the request, to the partner alone after, once per change', async () => {
    inline();
    const observers: (() => void)[] = [];
    const before = window.ResizeObserver;
    window.ResizeObserver = class {
      constructor(cb: () => void) {
        observers.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    let h = 321.2;
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ height: h }) as DOMRect);
    try {
      live.value = { wallet: wallet({ ready: 1_000_000_000n }) as never, depositSigner: null, privateBalance: null, opening: false };
      await frame();
      expect(posted()).toEqual([
        [{ type: 'styx:ready', v: 2 }, LOOFTA],
        [{ type: 'styx:size', v: 2, height: 322 }, LOOFTA],
      ]);
      deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
      await screen.findByTestId('embed-confirm');
      act(() => observers.forEach((o) => o()));
      expect(posted()).toHaveLength(2);
      h = 340;
      act(() => observers.forEach((o) => o()));
      expect(posted()[2]).toEqual([{ type: 'styx:size', v: 2, height: 340 }, LOOFTA]);
      surfaceIsStatusesOnly();
      // refused while its integrator is known (the v2 switch off): no ready, no height
      parent.postMessage.mockClear();
      vi.stubEnv('NEXT_PUBLIC_STYX_V2', '');
      await frame();
      act(() => observers.forEach((o) => o()));
      expect(posted()).toEqual([]);
      vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
      // not framed: refused, and no height either
      Object.defineProperty(window, 'parent', { value: window, configurable: true });
      const spy = vi.spyOn(window, 'postMessage');
      await frame();
      act(() => observers.forEach((o) => o()));
      expect(spy).not.toHaveBeenCalled();
    } finally {
      rect.mockRestore();
      window.ResizeObserver = before;
    }
  });
});

describe('framedesign-2026-10-20 (founder): this site balance withdraws to the user own wallet, with every protection of /app', () => {
  const inline = () => window.history.replaceState(null, '', '/embed/loofta?layout=inline');
  const DEST = '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU';
  const kinds = () => posted().map((c) => c[0].status ?? c[0].type).filter((k) => k !== 'styx:size');
  const withdrawer = (o: { plan?: object; hold?: boolean } = {}) => {
    const w = {
      ...wallet({ ready: 1_000_000_000n }),
      poolParams: () => ({ F: 650_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10_000_000_000n }),
      ownWallet: vi.fn(),
      withdraw: vi.fn(async (x: { signal?: AbortSignal; onHold?: (h: { leavesBy: number }) => void }) => {
        if (o.hold) {
          x.onHold?.({ leavesBy: 1_800_000_000 });
          await new Promise((_r, no) => x.signal?.addEventListener('abort', () => no(Object.assign(new Error('this withdrawal was cancelled'), { code: 'cancelled' }))));
        }
        return { planId: 'w1', attempts: 1, slot: 7n };
      }),
      exitDiluted: vi.fn(async () => ({ pieces: [500_000_000n, 200_000_000n], kept: 0n, results: [] })),
    };
    // as the core does: a plan says its guard as an event, at once (devnet wd1: the frame planned while drawing and
    // looped on it until React stopped it)
    const listeners: (() => void)[] = [];
    w.on = ((l: () => void) => {
      listeners.push(l);
      return () => listeners.splice(listeners.indexOf(l), 1);
    }) as never;
    w.planPayment = vi.fn(() => {
      listeners.forEach((l) => l());
      return { id: 'w', route: { route: 'v2' }, amount: 0n, to: { kind: 'address', address: DEST }, fee: 650_000n, abandonLamports: 0n, guard: { verdict: 'hold', reasons: [] }, ...(o.plan ?? {}) };
    }) as never;
    return w;
  };
  async function open(w: ReturnType<typeof withdrawer>) {
    inline();
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    fireEvent.click(await screen.findByTestId('embed-withdraw-open'));
    return screen.getByTestId('embed-withdraw');
  }
  const paste = (a: string) => {
    fireEvent.change(screen.getByTestId('embed-withdraw-address'), { target: { value: a } });
    fireEvent.click(screen.getByTestId('embed-withdraw-next'));
  };

  it('part 5 of the hold lane: a frame balance with money of its own still held says that the withdrawal is held, with no count and no 12 minutes, and sends nothing', async () => {
    const w = withdrawer({ plan: { guard: { verdict: 'hold', reasons: [{ code: 'fresh-money', blocking: true, detail: 'x' }], crowd: 3, threshold: 20, waitSeconds: null, youngNote: false, hold: { state: 'held', others: 3, of: 40, held: 1, afterRequest: false } } } });
    await open(w);
    paste(DEST);
    const line = await screen.findByTestId('embed-withdraw-held');
    expect(line.textContent).toBe(en.hold.frame.held);
    expect(line.getAttribute('title')).toBe(en.hold.frame.heldWithdraw);
    expect(line.textContent).not.toMatch(/[0-9]/);
    expect(screen.queryByTestId('embed-withdraw-line')).toBeNull();
    expect(screen.getByTestId('embed-withdraw-go')).toBeDisabled();
    fireEvent.click(screen.getByTestId('embed-withdraw-go'));
    expect(w.withdraw).not.toHaveBeenCalled();
  });

  it('from the foot, in place of the block, in the same box; a refused invalid address; the user own wallet, all that can leave, one line; held, then Stop: nothing left; again: withdrawn; the partner hears nothing', async () => {
    const w = withdrawer({ hold: true });
    const view = await open(w);
    expect(screen.getByTestId('embed-box').contains(view)).toBe(true);
    expect(screen.getByTestId('embed-box').style.height).toBe('10rem');
    // a public key that is not a wallet address, or junk: refused, nothing planned
    for (const bad of ['not an address', 'R'.repeat(311), '']) {
      paste(bad);
      expect(screen.getByTestId('embed-withdraw-bad').textContent).toBe(en.v2.embed.withdrawBadAddress);
    }
    expect(w.ownWallet).not.toHaveBeenCalled();
    paste(DEST);
    // named the user's own wallet: the core keeps the guard, the exact check and the shifted exit for it
    expect(w.ownWallet).toHaveBeenCalledWith(DEST);
    expect((screen.getByTestId('embed-withdraw-amount') as HTMLInputElement).value).toBe('0.9993');
    const line = screen.getByTestId('embed-withdraw-line');
    expect(line.textContent).toBe(en.v2.embed.withdrawLine);
    expect(line.getAttribute('title')).toBe(en.v2.embed.withdrawLineTitle);
    fireEvent.click(screen.getByTestId('embed-withdraw-go'));
    expect(await screen.findByTestId('embed-withdraw-waiting')).toBeInTheDocument();
    expect(w.withdraw).toHaveBeenCalledWith(expect.objectContaining({ address: DEST, amountLamports: 999_300_000n }));
    fireEvent.click(screen.getByTestId('embed-withdraw-stop'));
    expect((await screen.findByTestId('embed-withdraw-stopped')).textContent).toBe(en.v2.embed.withdrawStopped);
    w.withdraw.mockImplementationOnce(async () => ({ planId: 'w2', attempts: 1, slot: 8n }));
    fireEvent.click(screen.getByTestId('embed-withdraw-go'));
    // (2026-11-19: waited for; the element is on screen before the withdrawal resolves, so a read right after the
    // click raced it: two failures under load in the hold repair's runs, rp/w07 and rp/w08, none alone)
    await waitFor(() => expect(screen.getByTestId('embed-withdraw').getAttribute('data-step')).toBe('done'));
    expect(screen.getByTestId('embed-withdraw').querySelector('[data-testid=embed-amount-line]')!.textContent).toBe('0.9993 SOL withdrawn');
    // the partner page: its ready and heights only, nothing of the withdrawal, the address or the amount
    expect(kinds()).toEqual(['styx:ready']);
    surfaceIsStatusesOnly();
    expect(JSON.stringify(posted())).not.toContain(DEST);
    fireEvent.click(screen.getByTestId('embed-withdraw-done'));
    expect(screen.getByTestId('embed-link').closest('[hidden]')).toBeNull();
  });

  it('a wallet behind the user deposits (the core record or the user balance through the tab): said first, sent only after "Withdraw anyway"', async () => {
    const w = withdrawer({ plan: { selfLink: { kind: 'own-deposit-wallet', address: DEST } } });
    await open(w);
    paste(DEST);
    expect(screen.getByTestId('embed-withdraw-self-line').textContent).toBe(en.v2.embed.withdrawSelfDeposit);
    expect(screen.queryByTestId('embed-withdraw-go')).toBeNull();
    fireEvent.click(screen.getByTestId('embed-withdraw-self'));
    fireEvent.click(screen.getByTestId('embed-withdraw-go'));
    await waitFor(() => expect(w.withdraw).toHaveBeenCalledWith(expect.objectContaining({ confirmSelfLink: true })));
  });

  it('the wallet from the styx.cash tab: its self-link answered by the user balance is said too; a message from anyone else is ignored', async () => {
    const w = withdrawer();
    await open(w);
    const tab = { postMessage: vi.fn(), closed: false };
    const opened = vi.spyOn(window, 'open').mockImplementation(() => tab as unknown as Window);
    fireEvent.click(screen.getByTestId('embed-withdraw-tab'));
    const url = String(opened.mock.calls[0][0]);
    const nonce = /\/embed\/pair#wallet=loofta\.([0-9a-f]{32})$/.exec(url)![1];
    expect(url).not.toContain(DEST);
    deliver(LOOFTA, tab, { type: 'styx:wallet', v: 1, nonce, address: DEST, selfLink: null });
    deliver(window.location.origin, parent, { type: 'styx:wallet', v: 1, nonce, address: DEST, selfLink: null });
    expect(screen.getByTestId('embed-withdraw').getAttribute('data-step')).toBe('dest');
    deliver(window.location.origin, tab, { type: 'styx:wallet', v: 1, nonce, address: DEST, selfLink: 'funder' });
    expect(screen.getByTestId('embed-withdraw-self-line').textContent).toBe(en.v2.embed.withdrawSelfFunder);
    expect(w.ownWallet).toHaveBeenCalledWith(DEST);
  });

  it('an exact amount that could be matched to a received payment: said first; standard parts offered, or the exact amount once confirmed', async () => {
    const w = withdrawer({ plan: { exactExit: 'equals-received', dilution: { pieces: [500_000_000n, 200_000_000n], kept: 0n, total: 700_000_000n, topUp: 0n, noOtherBalance: false } } });
    await open(w);
    paste(DEST);
    expect(screen.getByTestId('embed-withdraw-exact-line').textContent).toBe(en.v2.embed.withdrawExact);
    fireEvent.click(screen.getByTestId('embed-withdraw-exact'));
    fireEvent.click(screen.getByTestId('embed-withdraw-go'));
    await waitFor(() => expect(w.withdraw).toHaveBeenCalledWith(expect.objectContaining({ confirmExactExit: true })));
    expect(w.exitDiluted).not.toHaveBeenCalled();
    await screen.findByTestId('embed-withdraw-done');
    fireEvent.click(screen.getByTestId('embed-withdraw-done'));
    fireEvent.click(screen.getByTestId('embed-withdraw-open'));
    paste(DEST);
    fireEvent.click(screen.getByTestId('embed-withdraw-parts'));
    await waitFor(() => expect(w.exitDiluted).toHaveBeenCalledWith(expect.objectContaining({ address: DEST })));
  });

  it('nothing to withdraw: no Withdraw in the foot', async () => {
    inline();
    const w = { ...withdrawer(), balance: () => ({ v2: { ready: 1_000_000n, maturing: [] }, v1: { lamports: 0n }, totalLamports: 1_000_000n }) };
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    await screen.findByTestId('embed-balance');
    expect(screen.queryByTestId('embed-withdraw-open')).toBeNull();
  });

  it('the claim page: keep it here or receive it in my wallet (claimed, then the withdrawal of what is left); my own link is said', async () => {
    const w = { ...withdrawer(), claimRefunds: () => [{ id: 'c0', lamports: 250_000_000n, tExp: 9_000_000n, claimed: false, link: CLAIM }] };
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'claim', secret: SECRET });
    expect((await screen.findByTestId('embed-claim-own')).textContent).toBe(en.v2.embed.ownLink);
    expect(screen.getByTestId('embed-claim-button').textContent).toBe('Keep on Loofta');
    fireEvent.click(screen.getByTestId('embed-claim-wallet'));
    await waitFor(() => expect(w.claim).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId('embed-withdraw')).toBeInTheDocument();
    paste(DEST);
    // the link less the claim's fee and the withdrawal's, on the grid
    expect((screen.getByTestId('embed-withdraw-amount') as HTMLInputElement).value).toBe('0.2487');
    expect(posted().map((c) => c[0].status ?? c[0].type)).toEqual(['styx:ready', 'claimed']);
  });

  it('lisavideo r1c (devnet 2026-10-20): a link too small to leave again is never offered to the wallet; right after a claim to the wallet, the funds are on their way, not "more than your balance"', async () => {
    const { openShortLinkHere } = await import('@/lib/net/shortLinkRead');
    // 0.0025 SOL: less the claim's fee and the withdrawal's, 0.0012 would leave, under the smallest withdrawal (0.0016)
    const small = (() => {
      const b = new Uint8Array(Buffer.from(CLAIM.slice('styx-claim:'.length), 'base64url'));
      new DataView(b.buffer).setBigUint64(1, 2_500_000n, true);
      return 'styx-claim:' + Buffer.from(b).toString('base64url');
    })();
    vi.mocked(openShortLinkHere).mockResolvedValueOnce({ payload: small } as never);
    live.value = { wallet: withdrawer() as never, depositSigner: null, privateBalance: null, opening: false };
    let r = await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'claim', secret: SECRET });
    expect((await screen.findByTestId('embed-claim-button')).textContent).toBe('Keep on Loofta');
    expect(screen.queryByTestId('embed-claim-wallet')).toBeNull();
    r.unmount();
    // a link that can leave, claimed to the wallet while the claimed note is not seen yet (nothing ready, nothing arriving)
    const w = { ...withdrawer(), balance: () => ({ v2: { ready: 0n, maturing: [] }, v1: { lamports: 0n }, totalLamports: 0n }) };
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    r = await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'claim', secret: SECRET });
    fireEvent.click(await screen.findByTestId('embed-claim-wallet'));
    await screen.findByTestId('embed-withdraw');
    // lisavideo f2: its first step says the claimed amount is on its way, not "nothing to withdraw"
    expect(screen.getByTestId('embed-withdraw-line').textContent).toBe(en.v2.embed.withdrawArriving);
    paste(DEST);
    expect((screen.getByTestId('embed-withdraw-amount') as HTMLInputElement).value).toBe('0.2487');
    expect(screen.getByTestId('embed-withdraw-line').textContent).toBe(en.v2.embed.withdrawArriving);
    expect(screen.getByTestId('embed-withdraw-go')).toBeDisabled();
    // more than the claim brings: that is more than the balance, said as such
    fireEvent.change(screen.getByTestId('embed-withdraw-amount'), { target: { value: '0.5' } });
    expect(screen.getByTestId('embed-withdraw-line').textContent).toBe(en.v2.send.overBalance);
    r.unmount();
  });
});

describe('team lead 2026-10-17: the partner changes the amount before the send (rules b to e)', () => {
  const update = (amount: unknown, o: { origin?: string; source?: unknown; id?: string; extra?: object } = {}) =>
    deliver(o.origin ?? LOOFTA, o.source ?? parent, { type: 'styx:amount', v: 2, id: o.id ?? ID, amount, ...(o.extra ?? {}) });
  const kinds = () => posted().map((c) => c[0].status ?? c[0].type).filter((k) => k !== 'styx:size');
  const preps = (w: ReturnType<typeof wallet>) => {
    const made: { cancel: ReturnType<typeof vi.fn> }[] = [];
    w.prepare = vi.fn(async () => {
      const p = { cancel: vi.fn() };
      made.push(p);
      return p;
    }) as never;
    return made;
  };

  it('(b) the new amount shows at once, the proof is dropped and made again, the confirm disarmed; the payment goes at the new amount', async () => {
    const w = wallet({ ready: 1_000_000_000n });
    const made = preps(w);
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    const r = await frame();
    const { default: EmbedFrame } = await import('@/components/embed/EmbedFrame');
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    const confirm = await screen.findByTestId('embed-confirm');
    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
    update('0.3');
    expect(gateMock.disarms).toBe(1);
    await waitFor(() => expect(confirm.textContent).toBe('Pay 0.3 SOL and make the link'));
    expect(made[0].cancel).toHaveBeenCalled();
    expect(w.planPayment).toHaveBeenLastCalledWith(expect.objectContaining({ amountLamports: 300_000_000n }));
    await waitFor(() => expect(made).toHaveLength(2));
    // the gate off since the update: the button stays off until it wakes a second later
    expect(confirm).toHaveAttribute('aria-disabled', 'true');
    gateMock.armed = gateMock.accepts = true;
    r.rerender(<EmbedFrame integratorId="loofta" />);
    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
    fireEvent.click(confirm);
    const url = await screen.findByTestId('embed-link-url');
    expect(w.send).toHaveBeenCalledTimes(1);
    expect((w.send.mock.calls[0] as unknown[])[0]).toBe(made[1]);
    expect(url.getAttribute('data-amount')).toBe('0.3');
    expect(kinds()).toEqual(['styx:ready', 'sent']);
    surfaceIsStatusesOnly();
  });

  it('(c) the bait and switch: an update that lands just before the click; the click is refused and said, never paid at either amount', async () => {
    const w = wallet({ ready: 1_000_000_000n });
    const made = preps(w);
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    const confirm = await screen.findByTestId('embed-confirm');
    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
    // the gate here stays awake and takes every press: what refuses the click is that the proof it would send pays an
    // amount no longer the one asked (the gate's own disarm is tested with the hook, sdkProtocol.test.ts)
    gateMock.follow = false;
    act(() => {
      const e = new Event('message');
      Object.defineProperties(e, { origin: { value: LOOFTA }, source: { value: parent }, data: { value: { type: 'styx:amount', v: 2, id: ID, amount: '0.3' } } });
      window.dispatchEvent(e);
      fireEvent.click(confirm);
    });
    expect((await screen.findByTestId('embed-gate-again')).textContent).toBe(en.v2.embed.gateAgain);
    await act(async () => {});
    expect(w.send).not.toHaveBeenCalled();
    expect(gateMock.disarms).toBe(1);
    // once the proof for 0.3 is ready, the user's own click pays 0.3, with that proof
    await waitFor(() => expect(made).toHaveLength(2));
    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
    fireEvent.click(confirm);
    await screen.findByTestId('embed-link-url');
    expect(w.send).toHaveBeenCalledTimes(1);
    expect((w.send.mock.calls[0] as unknown[])[0]).toBe(made[1]);
  });

  it('(c) the inline frame: a click right after an update is refused with the visible "not sent yet" line', async () => {
    window.history.replaceState(null, '', '/embed/loofta?layout=inline');
    const w = wallet({ ready: 1_000_000_000n });
    preps(w);
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    const confirm = await screen.findByTestId('embed-confirm');
    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
    update('0.3');
    await waitFor(() => expect(screen.getByTestId('embed-amount-line').textContent).toBe('0.3 SOL fee 0.00065 SOL'));
    expect(confirm.textContent).toBe('Pay privately');
    fireEvent.click(confirm);
    expect(screen.getByTestId('embed-gate-again').textContent).toBe(en.v2.embed.gateAgain);
    expect(w.send).not.toHaveBeenCalled();
  });

  it('(d) an update while the payment leaves, after "sent" or after Cancel is ignored and logged, never applied', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const w = wallet({ ready: 1_000_000_000n });
    let finish: (v: unknown) => void = () => {};
    w.send = vi.fn(() => new Promise((r) => { finish = r; })) as never;
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    const r = await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    const confirm = await screen.findByTestId('embed-confirm');
    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
    fireEvent.click(confirm);
    await waitFor(() => expect(w.send).toHaveBeenCalledTimes(1));
    const planned = w.planPayment.mock.calls.length;
    update('0.3');
    expect(info).toHaveBeenCalledWith('Styx: an amount change after the payment started is ignored.');
    expect(gateMock.disarms).toBe(0);
    await act(async () => finish({ planId: 'p1', attempts: 1, slot: 5n, claimLink: CLAIM }));
    expect((await screen.findByTestId('embed-link-url')).getAttribute('data-amount')).toBe('0.25');
    update('0.4');
    expect(info).toHaveBeenCalledTimes(2);
    expect(w.planPayment.mock.calls.length).toBe(planned);
    expect(screen.getByTestId('embed-link-url').getAttribute('data-amount')).toBe('0.25');
    r.unmount();
    // after Cancel
    const w2 = wallet({ ready: 1_000_000_000n });
    live.value = { wallet: w2 as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    await screen.findByTestId('embed-confirm');
    fireEvent.click(screen.getByTestId('embed-cancel'));
    await screen.findByTestId('embed-cancelled');
    const before = w2.planPayment.mock.calls.length;
    update('0.3');
    expect(info).toHaveBeenCalledTimes(3);
    await act(async () => {});
    expect(w2.planPayment.mock.calls.length).toBe(before);
    expect(w2.send).not.toHaveBeenCalled();
  });

  it('(e) only from the partner origin and window, for this request, in the exact shape; the minimum and the cap as at mount; never for a claim', async () => {
    const w = wallet({ ready: 1_000_000_000n });
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    const r = await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    const confirm = await screen.findByTestId('embed-confirm');
    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
    const planned = w.planPayment.mock.calls.length;
    update('0.3', { origin: 'https://evil.example' });
    update('0.3', { source: {} });
    update('0.3', { id: 'zzzzzzzzzzzzzzzz' });
    update('0.3', { extra: { to: 'x' } });
    for (const bad of ['0', '0.0', 'abc', '1e3', '100', '-1', 0.3, null]) update(bad);
    await act(async () => {});
    expect(gateMock.disarms).toBe(0);
    expect(w.planPayment.mock.calls.length).toBe(planned);
    expect(confirm.textContent).toBe('Pay 0.25 SOL and make the link');
    // a well-formed amount under the smallest note: shown and said as at mount, nothing proved for it
    update('0.001');
    await waitFor(() => expect(confirm.textContent).toBe('Pay 0.001 SOL and make the link'));
    expect(screen.getByText('The smallest payment link is 0.0029 SOL, so its claim keeps something after the fee.')).toBeInTheDocument();
    expect(w.planPayment.mock.calls.length).toBe(planned);
    expect(confirm).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(confirm);
    expect(w.send).not.toHaveBeenCalled();
    r.unmount();
    // a claim takes no amount
    const wc = wallet({ ready: 0n });
    live.value = { wallet: wc as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'claim', secret: SECRET });
    await screen.findByTestId('embed-claim-button');
    update('0.3');
    expect(screen.getByTestId('embed-claim').textContent).toContain('0.25 SOL for you');
  });
});

describe('team lead 2026-10-17: a page that keeps the frame from paying (fully in view, not visible) never leaves the user in silence', () => {
  const kinds = () => posted().map((c) => c[0].status ?? c[0].type).filter((k) => k !== 'styx:size');
  const checkOut = (a: HTMLElement, href: string) => {
    expect(a.getAttribute('href')).toBe(href);
    expect(a.getAttribute('href')).not.toContain('?');
    expect(a.getAttribute('target')).toBe('_blank');
    expect(a.getAttribute('rel')).toBe('noopener noreferrer');
  };

  it('inline: the plain line in place of the status, the same payment on styx.cash in place of Pay; the partner hears nothing of it', async () => {
    window.history.replaceState(null, '', '/embed/loofta?layout=inline');
    const w = wallet({ ready: 1_000_000_000n });
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    gateMock.covered = true;
    gateMock.armed = false;
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    expect((await screen.findByTestId('embed-covered')).textContent).toBe('This page hides the button, so it cannot pay here.');
    expect(screen.getByTestId('embed-covered').getAttribute('title')).toBe(en.v2.embed.covered);
    const out = screen.getByTestId('embed-covered-out');
    expect(out.textContent).toBe('Pay in a new tab');
    expect(out.getAttribute('title')).toBe(en.v2.embed.coveredOut);
    checkOut(out, `${window.location.origin}/app#intent=link&amount=0.25`);
    expect(screen.queryByTestId('embed-confirm')).toBeNull();
    fireEvent.click(out);
    expect(w.send).not.toHaveBeenCalled();
    expect(kinds()).toEqual(['styx:ready']);
    surfaceIsStatusesOnly();
    expect(JSON.stringify(posted())).not.toContain('intent=');
  });

  it('the overlay and a send: the line, and the payment to the same Styx request on styx.cash', async () => {
    const w = wallet({ ready: 1_000_000_000n });
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    gateMock.covered = true;
    gateMock.armed = false;
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'send', amount: '0.25', to: OPEN_REQUEST });
    expect((await screen.findByTestId('embed-covered')).textContent).toBe(en.v2.embed.covered);
    checkOut(screen.getByTestId('embed-covered-out'), `${window.location.origin}/app#intent=send&amount=0.25&to=${OPEN_REQUEST}`);
    expect(kinds()).toEqual(['styx:ready']);
  });

  it('not covered: no such line and no way out shown', async () => {
    window.history.replaceState(null, '', '/embed/loofta?layout=inline');
    live.value = { wallet: wallet({ ready: 1_000_000_000n }) as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
    await screen.findByTestId('embed-confirm');
    expect(screen.queryByTestId('embed-covered')).toBeNull();
    expect(screen.queryByTestId('embed-covered-out')).toBeNull();
  });
});

describe('verify8-2026-10-17: the amount update and the way out never reopen a payment the partner was told about', () => {
  const update = (amount: string) => deliver(LOOFTA, parent, { type: 'styx:amount', v: 2, id: ID, amount });
  const kinds = () => posted().map((c) => c[0].status ?? c[0].type).filter((k) => k !== 'styx:size');
  // a Styx payment request that names 0.25 SOL (lib/pay-v2/amount.ts: 233 bytes, the amount at byte 217)
  const REQUEST_025 = (() => {
    const raw = Uint8Array.from({ length: 233 }, (_, i) => (i === 0 ? 1 : 7));
    new DataView(raw.buffer).setBigUint64(217, 250_000_000n, true);
    return Buffer.from(raw).toString('base64url');
  })();

  it('V8-01: a send refused for another amount stays refused; an update back to the amount the request names pays nothing', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const w = wallet({ ready: 1_000_000_000n });
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    await frame();
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'send', amount: '0.25', to: REQUEST_025 });
    await screen.findByTestId('embed-confirm');
    update('0.3');
    expect((await screen.findByTestId('embed-send-refused')).textContent).toBe(en.v2.embed.sendMismatch);
    expect(kinds()).toEqual(['styx:ready', 'refused']);
    const planned = w.planPayment.mock.calls.length;
    update('0.25');
    await act(async () => {});
    expect(info).toHaveBeenCalledWith('Styx: an amount change after the payment started is ignored.');
    expect(screen.getByTestId('embed-send-refused')).toBeInTheDocument();
    expect(screen.queryByTestId('embed-confirm')).toBeNull();
    expect(w.planPayment.mock.calls.length).toBe(planned);
    expect(w.send).not.toHaveBeenCalled();
    expect(kinds()).toEqual(['styx:ready', 'refused']);
  });

  for (const layout of ['inline', 'overlay'] as const)
    it(`V8-02, V8-10 (${layout}): while the payment leaves, no Cancel and no way out to styx.cash, even when the page then covers the frame`, async () => {
      if (layout === 'inline') window.history.replaceState(null, '', '/embed/loofta?layout=inline');
      const w = wallet({ ready: 1_000_000_000n });
      let finish: (v: unknown) => void = () => {};
      w.send = vi.fn(() => new Promise((r) => { finish = r; })) as never;
      live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
      const r = await frame();
      const { default: EmbedFrame } = await import('@/components/embed/EmbedFrame');
      deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
      const confirm = await screen.findByTestId('embed-confirm');
      await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
      fireEvent.click(confirm);
      await waitFor(() => expect(w.send).toHaveBeenCalledTimes(1));
      expect(screen.queryByTestId('embed-cancel')).toBeNull();
      // the page covers the frame while it sends: the covered line and its way out stay away
      gateMock.covered = true;
      gateMock.armed = false;
      r.rerender(<EmbedFrame integratorId="loofta" />);
      await act(async () => {});
      expect(screen.queryByTestId('embed-covered-out')).toBeNull();
      expect(screen.queryByTestId('embed-covered')).toBeNull();
      expect(screen.queryByTestId('embed-cancel')).toBeNull();
      await act(async () => finish({ planId: 'p1', attempts: 1, slot: 5n, claimLink: CLAIM }));
      await screen.findByTestId('embed-link-url');
      expect(screen.queryByTestId('embed-covered-out')).toBeNull();
      expect(w.send).toHaveBeenCalledTimes(1);
      expect(kinds()).toEqual(['styx:ready', 'sent']);
      surfaceIsStatusesOnly();
    });
});
