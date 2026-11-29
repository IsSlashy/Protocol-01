import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { PayV2Context, type PayV2Value } from '@/lib/pay-v2/wire';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import { lockClaimLink, newLockDraft, sealK2, type LockDraft } from '@protocol-01/pool-core/x-lock';

/**
 * xlock2-2026-10-18: the X lock in the SDK frame (founder 2026-10-17: the sender chooses at send time "One X account"
 * or the free link; integrators only, each with its own X app; a link locked at an integrator is claimed in its frame
 * or on styx.cash). The frame runs against a stand-in private balance; every lock call, payment, short link and
 * message to the parent is recorded.
 */

// the browser's CSPRNG, as pool-core's platformCsprng
const platformCsprng = { fill: (out: Uint8Array) => void crypto.getRandomValues(out) };
const SHOP = 'http://localhost:3390';
const LOOFTA = 'https://www.loofta.com';
const ID = 'abcdef0123456789';
const SECRET = 'q'.repeat(42) + 'g';
const CLAIM = (() => {
  const b = new Uint8Array(273).fill(5);
  b[0] = 2;
  new DataView(b.buffer).setBigUint64(1, 250_000_000n, true);
  new DataView(b.buffer).setBigUint64(169, 10_000_000n, true);
  return 'styx-claim:' + Buffer.from(b).toString('base64url');
})();
const SHORT = `https://styx.cash/r#${SECRET}`;
const REQUEST_TEXT = 'R'.repeat(311);
// an open Styx payment request (lib/pay-v2/amount.ts layout, no amount in it)
const OPEN_REQUEST = (() => {
  const raw = Uint8Array.from({ length: 233 }, (_, i) => (i === 0 ? 1 : 7));
  raw.fill(0, 217, 225);
  return Buffer.from(raw).toString('base64url');
})();
const DRAFT: LockDraft = newLockDraft('test', platformCsprng);
const LOCKED = lockClaimLink(CLAIM, DRAFT);

const live: { value: PayV2Value } = { value: { wallet: null, depositSigner: null } };
vi.mock('@/components/WalletProvider', () => ({ WalletProvider: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('next/dynamic', () => ({
  default: () => (props: { children?: ReactNode }) => <PayV2Context.Provider value={live.value}>{props.children}</PayV2Context.Provider>,
}));
vi.mock('@solana/wallet-adapter-react', () => ({ useConnection: () => ({ connection: { getSlot: async () => 1_000 } }) }));
vi.mock('@/lib/v2/live/idbStore', () => {
  const kv = new Map<string, Uint8Array>();
  return { idbStore: () => ({ get: async (k: string) => kv.get(k), put: async (k: string, v: Uint8Array) => void kv.set(k, v) }) };
});
const opened = vi.hoisted(() => ({ payload: '' }));
vi.mock('@/lib/net/shortLinkRead', () => ({ openShortLinkHere: vi.fn(async () => ({ payload: opened.payload })) }));
vi.mock('@/lib/embed/confirmGate', () => ({ useConfirmGate: () => ({ armed: true, press: () => {}, accepts: () => true, disarm: () => {}, covered: false }) }));
// the claiming frame's own lock client (lib/xlock/client.ts pageXLock): its pickup slot at the worker
const pick = vi.hoisted(() => ({ box: null as Uint8Array | null, asked: [] as string[] }));
vi.mock('@/lib/xlock/client', async (orig) => {
  const real = await orig<typeof import('@/lib/xlock/client')>();
  return { ...real, pageXLock: async () => ({ pickup: async (id: string) => (pick.asked.push(id), pick.box) }) };
});

type Calls = string[];
function wallet(o: { lock?: string; short?: () => string | null | Promise<string | null>; sendFails?: () => boolean } = {}) {
  const calls: Calls = [];
  const w = {
    calls,
    balance: () => ({ v2: { ready: 1_000_000_000n, maturing: [] }, v1: { lamports: 0n }, totalLamports: 1_000_000_000n }),
    poolParams: () => ({ F: 650_000n, V_min: 2_250_000n, V_exit: 1_600_000n }),
    planPayment: vi.fn(() => ({ id: 'p1', route: { route: 'v2' }, guard: { verdict: 'send', reasons: [] } })),
    prepare: vi.fn(async () => ({ cancel: vi.fn() })),
    send: vi.fn(async (_pp: unknown, opt?: { xLock?: LockDraft }) => {
      calls.push(opt?.xLock ? 'send locked' : 'send');
      if (o.sendFails?.()) throw Object.assign(new Error('relayer'), { code: 'relayer' });
      return { planId: 'p1', attempts: 1, slot: 5n, claimLink: CLAIM, ...(opt?.xLock ? { lockedLink: lockClaimLink(CLAIM, opt.xLock) } : {}) };
    }),
    xLock: vi.fn(async (x: { integrator: string; handle: string }) => {
      calls.push(`lock ${x.integrator} ${x.handle}`);
      const outcome = o.lock ?? 'stored';
      return { outcome, draft: outcome === 'stored' ? DRAFT : null };
    }),
    xLockDummy: vi.fn(async () => void calls.push('dummy')),
    cancelXLock: vi.fn(async () => 'deleted'),
    createRequest: vi.fn(async () => ({ id: 'r1', text: REQUEST_TEXT })),
    claim: vi.fn(async () => ({ planId: 'c1', attempts: 1, slot: 6n })),
    on: () => () => {},
    syncState: () => ({ everSynced: true }),
    shortLink: vi.fn(async (_k: string, text: string) => {
      calls.push(`short ${text.slice(0, 10)}`);
      return o.short ? o.short() : SHORT;
    }),
  };
  live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
  return w;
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
async function frame(id = 'test', search = '') {
  window.history.replaceState(null, '', `/embed/${id}${search}`);
  const { default: EmbedFrame } = await import('@/components/embed/EmbedFrame');
  return render(<EmbedFrame integratorId={id} />);
}
async function payLink(origin = SHOP) {
  deliver(origin, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
  const confirm = await screen.findByTestId('embed-confirm');
  await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
  return confirm;
}
function lockTo(handle: string) {
  fireEvent.click(screen.getByTestId('embed-lock-x'));
  fireEvent.change(screen.getByTestId('embed-lock-handle'), { target: { value: handle } });
}
/** the partner heard a ready, statuses and heights only, from the closed list; never the handle, a link or a lock */
function partnerHeardStatusesOnly(origin = SHOP) {
  for (const [msg, target] of posted()) {
    expect(target).toBe(origin);
    if (msg.type === 'styx:ready') expect(Object.keys(msg).sort()).toEqual(['type', 'v']);
    else if (msg.type === 'styx:size') expect(Object.keys(msg).sort()).toEqual(['height', 'type', 'v']);
    else {
      expect(Object.keys(msg).sort()).toEqual(['id', 'status', 'type', 'v']);
      expect(['sent', 'claimed', 'cancelled', 'refused', 'failed', 'closed']).toContain(msg.status);
    }
    const text = JSON.stringify(msg);
    for (const s of ['alice', 'Alice', 'styx-lock', 'styx-claim', SECRET, 'r#', 'x/login', 'lock']) expect(text).not.toContain(s);
  }
}
const pageText = () => document.body.textContent ?? '';

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
  vi.stubEnv('NEXT_PUBLIC_STYX_EMBED_TEST_ORIGINS', SHOP);
  parent = { postMessage: vi.fn() };
  Object.defineProperty(window, 'parent', { value: parent, configurable: true });
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(async () => {}) }, configurable: true });
  opened.payload = CLAIM;
  pick.box = null;
  pick.asked.length = 0;
});
afterEach(() => {
  vi.unstubAllEnvs();
  window.history.replaceState(null, '', '/');
  Object.defineProperty(window, 'parent', { value: window, configurable: true });
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const fx = en.xlock.frame;

describe('the send choice, integrators with their own X app only', () => {
  it('offered at an integrator whose X lock is on, "anyone with the link" first; never at Loofta (off) nor for a send to a Styx address', async () => {
    wallet();
    const a = await frame('test');
    await payLink();
    expect(screen.getByTestId('embed-lock-free')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('embed-lock-x')).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByTestId('embed-lock-handle')).toBeNull();
    a.unmount();
    wallet();
    const b = await frame('loofta');
    await payLink(LOOFTA);
    expect(screen.queryByTestId('embed-lock-choice')).toBeNull();
    b.unmount();
    wallet();
    await frame('test');
    deliver(SHOP, parent, { type: 'styx:open', v: 2, id: ID, mode: 'send', amount: '0.25', to: OPEN_REQUEST });
    await screen.findByTestId('embed-recipient');
    expect(screen.queryByTestId('embed-lock-choice')).toBeNull();
  });

  it('a build with no lock route (no xLock on the balance) offers no choice', async () => {
    const w = wallet();
    delete (w as Partial<typeof w>).xLock;
    await frame('test');
    await payLink();
    expect(screen.queryByTestId('embed-lock-choice')).toBeNull();
  });
});

describe('a locked send', () => {
  it('the lock BEFORE the payment, the payment with its draft, then the LOCKED text\'s short link only; Copy names no amount', async () => {
    const w = wallet();
    await frame('test');
    const confirm = await payLink();
    lockTo('@Alice');
    expect(pageText()).toContain(fx.xLine.replace('{name}', 'Test shop'));
    fireEvent.click(confirm);
    const url = await screen.findByTestId('embed-link-url');
    await waitFor(() => expect(url.textContent).toBe(`${SHOP}/r#${SECRET}`));
    expect(w.calls).toEqual(['lock test alice', 'send locked', `short ${LOCKED.slice(0, 10)}`]);
    expect((w.send.mock.calls[0][1] as { xLock: LockDraft }).xLock).toBe(DRAFT);
    // the short link put is of the locked text, never of the free claim link
    expect(w.shortLink).toHaveBeenCalledWith('claim', LOCKED);
    expect(w.shortLink.mock.calls.some((c) => c[1] === CLAIM)).toBe(false);
    expect(pageText()).toContain(fx.sentTitle.replace('{handle}', 'alice'));
    expect(screen.getByTestId('embed-sent')).toHaveAttribute('data-locked', '1');
    fireEvent.click(screen.getByTestId('embed-copy'));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(`A payment for you, sent privately. Sign in with X to claim it: ${SHOP}/r#${SECRET}`);
    expect(pageText()).not.toContain('0.25 SOL for you');
    expect(pageText()).not.toContain('styx-claim');
    fireEvent.click(screen.getByTestId('embed-close'));
    expect(posted().map((c) => c[0].status ?? c[0].type)).toEqual(['styx:ready', 'sent', 'closed']);
    partnerHeardStatusesOnly();
  });

  it('an account X does not know, X out of reach, or the lock off: said plainly, nothing paid; a handle X could not have, nothing asked', async () => {
    for (const [outcome, words] of [
      ['unknown-account', fx.unknown.replace('{handle}', 'nobody_known_x')],
      ['busy', fx.busy],
      ['no-app', fx.notNow],
      ['error', fx.notNow],
    ] as const) {
      const w = wallet({ lock: outcome });
      const r = await frame('test');
      const confirm = await payLink();
      lockTo('@nobody_known_x');
      fireEvent.click(confirm);
      expect(await screen.findByTestId('embed-lock-problem')).toHaveTextContent(words);
      expect(w.send).not.toHaveBeenCalled();
      expect(w.calls).toEqual(['lock test nobody_known_x']);
      // the confirm stays, the user may fix the handle and pay
      expect(screen.getByTestId('embed-confirm')).toBeInTheDocument();
      expect(posted().map((c) => c[0].status ?? c[0].type)).toEqual(['styx:ready']);
      r.unmount();
      parent.postMessage.mockClear();
    }
    const w = wallet();
    await frame('test');
    const confirm = await payLink();
    for (const bad of ['', '@', 'two words', 'a'.repeat(16), 'dash-name']) {
      lockTo(bad);
      fireEvent.click(confirm);
      expect(await screen.findByTestId('embed-lock-problem')).toHaveTextContent(fx.handleWrong);
    }
    expect(w.xLock).not.toHaveBeenCalled();
    expect(w.send).not.toHaveBeenCalled();
  });

  it('no short link means no locked link: said, nothing else shown (never the free link), and "Make the link again" puts it again', async () => {
    let made: string | null = null;
    const w = wallet({ short: () => made });
    await frame('test');
    const confirm = await payLink();
    lockTo('alice');
    fireEvent.click(confirm);
    expect(await screen.findByTestId('embed-locked-failed')).toHaveTextContent(fx.linkFailed);
    expect(screen.queryByTestId('embed-link-url')).toBeNull();
    expect(screen.queryByTestId('embed-copy')).toBeNull();
    for (const s of ['styx-claim', 'styx-lock', '/claim#', '/r#']) expect(document.body.innerHTML).not.toContain(s);
    made = SHORT;
    fireEvent.click(screen.getByTestId('embed-locked-again'));
    const url = await screen.findByTestId('embed-link-url');
    expect(url.textContent).toBe(`${SHOP}/r#${SECRET}`);
    expect(w.shortLink.mock.calls.every((c) => c[1] === LOCKED)).toBe(true);
    expect(w.shortLink).toHaveBeenCalledTimes(2);
  });

  it('a failed send keeps its lock: Try again pays with the same draft (no second put) and sends the dummy in its place', async () => {
    let fail = true;
    const w = wallet({ sendFails: () => fail });
    await frame('test');
    const confirm = await payLink();
    lockTo('alice');
    fireEvent.click(confirm);
    await screen.findByTestId('embed-failed');
    fail = false;
    fireEvent.click(screen.getByTestId('embed-retry'));
    const again = await screen.findByTestId('embed-confirm');
    await waitFor(() => expect(again).toHaveAttribute('aria-disabled', 'false'));
    fireEvent.click(again);
    await screen.findByTestId('embed-link-url');
    expect(w.calls.slice(0, 4)).toEqual(['lock test alice', 'send locked', 'dummy', 'send locked']);
    expect(w.xLock).toHaveBeenCalledTimes(1);
  });

  it('verify10 (V20): a retry for ANOTHER account puts a lock for that account; it never pays with the first account\'s lock', async () => {
    let fail = true;
    const w = wallet({ sendFails: () => fail });
    await frame('test');
    const confirm = await payLink();
    lockTo('alice');
    fireEvent.click(confirm);
    await screen.findByTestId('embed-failed');
    fail = false;
    fireEvent.click(screen.getByTestId('embed-retry'));
    const again = await screen.findByTestId('embed-confirm');
    await waitFor(() => expect(again).toHaveAttribute('aria-disabled', 'false'));
    lockTo('bob');
    fireEvent.click(again);
    await screen.findByTestId('embed-link-url');
    expect(w.calls.slice(0, 4)).toEqual(['lock test alice', 'send locked', 'lock test bob', 'send locked']);
    expect(pageText()).toContain(en.xlock.frame.sentTitle.replace('{handle}', 'bob'));
  });
});

describe('change too small to keep, said before the click (the lead 2026-10-18, as the v2-abandon line of /app)', () => {
  it('a plan that gives up change says how much before the click, in both layouts, inside the fixed box; none without; the partner hears nothing of it', async () => {
    for (const layout of ['', '?layout=inline']) {
      const w = wallet();
      w.prepare = vi.fn(async () => ({ cancel: vi.fn(), plan: { abandonLamports: 700_000n } })) as never;
      const r = await frame('test', layout);
      await payLink();
      const line = await screen.findByTestId('embed-abandon');
      expect(line.textContent).toBe(en.v2.send.abandon.replace('{amount}', '0.0007'));
      if (layout) expect(screen.getByTestId('embed-box').contains(line)).toBe(true);
      expect(w.send).not.toHaveBeenCalled();
      for (const [msg] of posted()) expect(JSON.stringify(msg)).not.toMatch(/0\.0007|700000|abandon/);
      partnerHeardStatusesOnly();
      r.unmount();
      parent.postMessage.mockClear();
      const none = wallet();
      none.prepare = vi.fn(async () => ({ cancel: vi.fn(), plan: { abandonLamports: 0n } })) as never;
      const r2 = await frame('test', layout);
      await payLink();
      expect(screen.queryByTestId('embed-abandon')).toBeNull();
      r2.unmount();
      parent.postMessage.mockClear();
    }
  });
});

describe('the free link, the same shape as the locked one', () => {
  it('devnet r1: while its short link is being made no long link is shown (nor copied); then the short link on the claim page; the long one only when none could be made', async () => {
    const pending = Promise.withResolvers<string | null>();
    const w = wallet({ short: () => pending.promise });
    const a = await frame('test');
    fireEvent.click(await payLink());
    expect(await screen.findByTestId('embed-sent-making')).toHaveTextContent(en.v2.embed.makingLink);
    expect(screen.queryByTestId('embed-link-url')).toBeNull();
    expect(screen.queryByTestId('embed-copy')).toBeNull();
    for (const s of ['styx-claim', '/claim#']) expect(document.body.innerHTML).not.toContain(s);
    await waitFor(() => expect(w.shortLink).toHaveBeenCalledWith('claim', CLAIM));
    await act(async () => pending.resolve(SHORT));
    expect((await screen.findByTestId('embed-link-url')).textContent).toBe(`${SHOP}/r#${SECRET}`);
    a.unmount();
    // the fallback, as before: no short link could be made, the full link
    wallet({ short: () => null });
    await frame('test');
    fireEvent.click(await payLink());
    expect((await screen.findByTestId('embed-link-url')).textContent).toContain('/claim#');
  });
});

describe('the dummy lock POST of a free send', () => {
  it('one sealed lock POST per paying click either way: the dummy before a free payment, the put before a locked one, none at Loofta (off)', async () => {
    const free = wallet();
    const a = await frame('test');
    fireEvent.click(await payLink());
    await screen.findByTestId('embed-link-url');
    expect(free.calls).toEqual(['dummy', 'send', `short ${CLAIM.slice(0, 10)}`]);
    a.unmount();
    const locked = wallet();
    const b = await frame('test');
    const c = await payLink();
    lockTo('alice');
    fireEvent.click(c);
    await screen.findByTestId('embed-link-url');
    expect(locked.calls.filter((x) => x === 'dummy' || x.startsWith('lock '))).toEqual(['lock test alice']);
    b.unmount();
    const off = wallet();
    await frame('loofta');
    fireEvent.click(await payLink(LOOFTA));
    await screen.findByTestId('embed-link-url');
    expect(off.calls).toEqual(['send', `short ${CLAIM.slice(0, 10)}`]);
  });
});

describe('a locked link claimed in the frame', () => {
  async function openLocked() {
    opened.payload = LOCKED;
    const popup = { closed: false };
    const open = vi.spyOn(window, 'open').mockImplementation(() => popup as unknown as Window);
    const w = wallet();
    await frame('test');
    deliver(SHOP, parent, { type: 'styx:open', v: 2, id: ID, mode: 'claim', secret: SECRET });
    const card = await screen.findByTestId('embed-claim-locked');
    return { w, card, open, popup };
  }

  it('locked: no amount; the X sign-in opens from the frame\'s click with the lock id, salt and session key only; the box from the popup opens the claim', async () => {
    const { w, card, open, popup } = await openLocked();
    expect(card.textContent).toContain(fx.claimTitle);
    expect(card.textContent).toContain(fx.claimPrivacy);
    expect(pageText()).not.toContain('0.25');
    expect(w.claim).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('embed-x-signin'));
    expect(open).toHaveBeenCalledTimes(1);
    const url = open.mock.calls[0][0] as string;
    expect(url.startsWith('/x/login#')).toBe(true);
    const q = new URLSearchParams(url.slice(url.indexOf('#') + 1));
    expect([...q.keys()].sort()).toEqual(['i', 'l', 'p', 't']);
    expect(q.get('i')).toBe('test');
    expect(q.get('l')).toBe(Buffer.from(DRAFT.lockId).toString('base64url'));
    expect(q.get('t')).toBe(Buffer.from(DRAFT.salt).toString('base64url'));
    for (const s of [LOCKED.slice(10, 60), SECRET, CLAIM.slice(11, 60), Buffer.from(DRAFT.k2).toString('base64url')]) expect(url).not.toContain(s);
    const session = Uint8Array.from(Buffer.from(q.get('p')!, 'base64url'));
    // a box from another window or origin, or for another session, opens nothing
    const box = Buffer.from(sealK2(DRAFT.k2, session, platformCsprng)).toString('base64url');
    deliver('https://evil.example', popup, { type: 'styx-x-lock', box });
    deliver(window.location.origin, {}, { type: 'styx-x-lock', box });
    deliver(window.location.origin, popup, { type: 'styx-x-lock', box: Buffer.from(sealK2(DRAFT.k2, new Uint8Array(32).fill(3), platformCsprng)).toString('base64url') });
    expect(screen.queryByTestId('embed-claim')).toBeNull();
    deliver(window.location.origin, popup, { type: 'styx-x-lock', box });
    const claim = await screen.findByTestId('embed-claim');
    expect(claim.textContent).toContain('0.25 SOL for you');
    fireEvent.click(screen.getByTestId('embed-claim-button'));
    await screen.findByTestId('embed-claimed');
    expect(w.claim).toHaveBeenCalledWith(CLAIM);
    expect(posted().map((c) => c[0].status ?? c[0].type)).toEqual(['styx:ready', 'claimed']);
    partnerHeardStatusesOnly();
  });

  it('a frame the popup cannot reach (a storage partition, an opener cut by X): the box comes from the worker\'s pickup', async () => {
    const { w, open } = await openLocked();
    fireEvent.click(screen.getByTestId('embed-x-signin'));
    const q = new URLSearchParams((open.mock.calls[0][0] as string).split('#')[1]);
    pick.box = sealK2(DRAFT.k2, Uint8Array.from(Buffer.from(q.get('p')!, 'base64url')), platformCsprng);
    const claim = await screen.findByTestId('embed-claim', {}, { timeout: 6_000 });
    expect(pick.asked.length).toBeGreaterThan(0);
    expect(pick.asked.every((x) => /^[0-9a-f]{32}$/.test(x))).toBe(true);
    expect(claim.textContent).toContain('0.25 SOL for you');
    expect(w.claim).not.toHaveBeenCalled();
    partnerHeardStatusesOnly();
  });

  it('a damaged locked text is refused like any link that does not open', async () => {
    opened.payload = `styx-lock:${'A'.repeat(40)}`;
    wallet();
    await frame('test');
    deliver(SHOP, parent, { type: 'styx:open', v: 2, id: ID, mode: 'claim', secret: SECRET });
    await waitFor(() => expect(posted().map((c) => c[0].status ?? c[0].type)).toEqual(['styx:ready', 'refused']));
    expect(screen.queryByTestId('embed-claim-locked')).toBeNull();
  });
});

describe('the inline frame keeps one height', () => {
  it('the choice, the handle, a lock problem and the locked claim all sit inside the fixed box', async () => {
    wallet({ lock: 'unknown-account' });
    const r = await frame('test', '?layout=inline');
    const confirm = await payLink();
    lockTo('nobody_known_x');
    // framedesign-2026-10-20: the compact line keeps the lock's whole words, what X sees included
    expect(screen.getByTestId('embed-line').textContent).toBe(fx.xLine.replace('{name}', 'Test shop'));
    fireEvent.click(confirm);
    const problem = await screen.findByTestId('embed-lock-problem');
    const box = screen.getByTestId('embed-box');
    for (const el of [screen.getByTestId('embed-lock-choice'), screen.getByTestId('embed-lock-handle'), problem]) expect(box.contains(el)).toBe(true);
    // framedesign-2026-10-20: the compact block (10rem) and one row for the lock, at an integrator whose config offers it
    expect(box.style.height).toBe('12.25rem');
    r.unmount();
    opened.payload = LOCKED;
    wallet();
    await frame('test', '?layout=inline');
    deliver(SHOP, parent, { type: 'styx:open', v: 2, id: ID, mode: 'claim', secret: SECRET });
    const card = await screen.findByTestId('embed-claim-locked');
    expect(screen.getByTestId('embed-box').contains(card)).toBe(true);
  });
});

describe('the words', () => {
  it('EN and FR alike, plain, no em or en dash, and they say X sees who signs in', () => {
    expect(Object.keys(fr.xlock.frame).sort()).toEqual(Object.keys(fx).sort());
    for (const dict of [en.xlock, fr.xlock]) {
      for (const s of Object.values(dict.frame)) {
        expect(s).not.toMatch(/[–—]/);
        expect(s.length).toBeLessThanOrEqual(160);
      }
    }
    expect(fx.xLine).toContain('X sees who signs in');
    expect(fx.claimPrivacy).toContain('X sees who signs in');
    expect(fr.xlock.frame.xLine).toContain('X voit qui se connecte');
    expect(fr.xlock.frame.claimPrivacy).toContain('X voit qui se connecte');
    // the locked link's message hides the amount, as the link does
    for (const m of [fx.copyMessage, fr.xlock.frame.copyMessage]) expect(m).not.toContain('{amount}');
  });
});
