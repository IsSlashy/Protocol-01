import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import en from '@/i18n/en';
import { base64url } from '../../../../../packages/pool-core/src/notes';
import { pkceChallenge, X_SCOPES, XLOCK_BOX_BYTES, type XAppInfo, type XLockOutcome } from '../../../../../packages/pool-core/src/xlock';
import type { XLockClient } from '../../../../../packages/pool-core/src/transport/xlock';

/**
 * The X sign-in popup of a locked link (founder 2026-10-17). /x/login: the page's ask from the fragment, wiped; X's
 * authorize page with a PKCE S256 challenge of a verifier kept in this tab only; only X's host, only this site's
 * callback. /x/callback: X's code wiped from the address bar at once, the state checked, the code and the verifier
 * sealed to the worker once; a released box goes to the opener (same origin) and nowhere else.
 */

const p = en.xlock.popup;
const ASK = { i: 'loofta', l: base64url(new Uint8Array(16).fill(1)), t: base64url(new Uint8Array(32).fill(2)), p: base64url(new Uint8Array(32).fill(3)) };
const askHash = `#${new URLSearchParams(ASK).toString()}`;

function stub(o: { app?: Partial<XAppInfo> | null; outcome?: XLockOutcome } = {}) {
  const claims: Parameters<XLockClient['claim']>[0][] = [];
  const app = o.app === null ? null : { clientId: 'loofta-client', redirectUri: `${window.location.origin}/x/callback`, authorizeUrl: 'https://x.com/i/oauth2/authorize', ...o.app };
  const box = new Uint8Array(XLOCK_BOX_BYTES).fill(9);
  const client = async () => ({
    app: async (id: string) => (id === 'loofta' ? app : null),
    claim: async (c: Parameters<XLockClient['claim']>[0]) => { claims.push(c); const outcome = o.outcome ?? 'released'; return { outcome, box: outcome === 'released' ? box : null }; },
  }) as unknown as XLockClient;
  return { client, claims, box };
}

async function mount(mode: 'login' | 'callback', s: ReturnType<typeof stub>) {
  const nav = vi.fn();
  const { default: XPopup } = await import('@/components/xlock/XPopup');
  const view = render(<XPopup mode={mode} client={s.client} nav={nav} />);
  await act(async () => {});
  await act(async () => {});
  return { view, nav };
}

let posted: { data: unknown; origin: string }[] = [];
beforeEach(() => {
  posted = [];
  window.sessionStorage.clear();
  // the claim page of this site that opened the popup (/r or the SDK frame): same origin, still open
  Object.defineProperty(window, 'opener', { configurable: true, value: { closed: false, location: { origin: window.location.origin }, postMessage: (data: unknown, origin: string) => posted.push({ data, origin }) } });
  vi.spyOn(window, 'close').mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('/x/login', () => {
  it('wipes the fragment, keeps the ask in this tab, and goes to X\'s authorize page with a PKCE S256 challenge, the two scopes and this site\'s callback', async () => {
    window.history.replaceState(null, '', `/x/login${askHash}`);
    const s = stub();
    const { nav } = await mount('login', s);
    expect(window.location.hash).toBe('');
    expect(window.location.pathname).toBe('/x/login');
    expect(nav).toHaveBeenCalledTimes(1);
    const u = new URL(nav.mock.calls[0][0] as string);
    expect(u.origin + u.pathname).toBe('https://x.com/i/oauth2/authorize');
    const kept = JSON.parse(window.sessionStorage.getItem('styx-x-lock')!);
    expect(kept.ask).toEqual({ integrator: 'loofta', lockId: ASK.l, salt: ASK.t, session: ASK.p });
    expect(Object.fromEntries(u.searchParams)).toEqual({
      response_type: 'code', client_id: 'loofta-client', redirect_uri: `${window.location.origin}/x/callback`, scope: X_SCOPES,
      state: kept.state, code_challenge: pkceChallenge(kept.verifier), code_challenge_method: 'S256',
    });
    // nothing of the ask rides to X (X knows the integrator: it is its app)
    for (const v of [ASK.l, ASK.t, ASK.p]) expect(u.toString()).not.toContain(v);
  });

  it('refuses an app whose callback is not this site\'s, an authorize page that is not X\'s, and an integrator with no app', async () => {
    for (const app of [{ redirectUri: 'https://elsewhere.example/x/callback' }, { authorizeUrl: 'https://evil.example/i/oauth2/authorize' }, null]) {
      window.history.replaceState(null, '', `/x/login${askHash}`);
      const { nav } = await mount('login', stub({ app }));
      expect(nav).not.toHaveBeenCalled();
      expect(screen.getByText(p.noApp)).toBeInTheDocument();
      cleanup();
    }
  });

  it('with no ask in the fragment nor in this tab: expired, nothing sent', async () => {
    window.history.replaceState(null, '', '/x/login');
    const { nav } = await mount('login', stub());
    expect(nav).not.toHaveBeenCalled();
    expect(screen.getByText(p.expired)).toBeInTheDocument();
  });
});

describe('/x/login only from a claim page of this site (verify10 F2)', () => {
  const crossOrigin = { closed: false, get location(): never { throw new DOMException('Blocked a frame with origin', 'SecurityError'); }, postMessage: () => {} };
  for (const [what, opener] of [
    ['no opener (the URL opened in a tab of its own)', null],
    ['an opener of another site (an attacker page that opened it)', crossOrigin],
    ['an opener of this site that was closed', { closed: true, location: { origin: window.location.origin }, postMessage: () => {} }],
    ['an opener whose origin is another', { closed: false, location: { origin: 'https://evil.example' }, postMessage: () => {} }],
  ] as const) {
    it(`an attacker-built URL with ${what}: no sign-in starts, nothing is kept, nothing can be released; said plainly`, async () => {
      Object.defineProperty(window, 'opener', { configurable: true, value: opener });
      window.history.replaceState(null, '', `/x/login${askHash}`);
      const s = stub();
      const { nav } = await mount('login', s);
      expect(nav).not.toHaveBeenCalled();
      expect(window.sessionStorage.getItem('styx-x-lock')).toBeNull();
      expect(window.location.hash).toBe('');
      expect(screen.getByText(p.noOpener)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: p.tryAgain })).toBeNull();
      // no verifier or state was drawn, so no callback of this tab can claim: a code that arrives is refused here
      cleanup();
      window.history.replaceState(null, '', '/x/callback?state=s&code=c');
      await mount('callback', s);
      expect(s.claims).toHaveLength(0);
      expect(posted).toEqual([]);
    });
  }

  it('the real path: Try again after the pages of X cut the opener still starts a sign-in, from the request this tab stored', async () => {
    window.history.replaceState(null, '', `/x/login${askHash}`);
    const s = stub({ outcome: 'wrong-account' });
    const first = await mount('login', s);
    expect(first.nav).toHaveBeenCalledTimes(1);
    const kept = JSON.parse(window.sessionStorage.getItem('styx-x-lock')!);
    cleanup();
    // X's pages (Cross-Origin-Opener-Policy) leave the callback with no opener
    Object.defineProperty(window, 'opener', { configurable: true, value: null });
    window.history.replaceState(null, '', `/x/callback?state=${kept.state}&code=the-code`);
    const { nav } = await mount('callback', s);
    expect(s.claims).toHaveLength(1);
    expect(screen.getByText(p.wrong)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: p.tryAgain }));
    await act(async () => {});
    await act(async () => {});
    expect(nav).toHaveBeenCalledTimes(1);
    expect(new URL(nav.mock.calls[0][0] as string).origin).toBe('https://x.com');
  });
});

describe('/x/callback', () => {
  function started() {
    const stored = { ask: { integrator: 'loofta', lockId: ASK.l, salt: ASK.t, session: ASK.p }, verifier: 'v'.repeat(43), state: 'the-state', at: Date.now() };
    window.sessionStorage.setItem('styx-x-lock', JSON.stringify(stored));
    return stored;
  }

  it('wipes the code at once, checks the state, claims once with the kept verifier, posts the box to the opener only (this origin), and a reload sends nothing', async () => {
    const stored = started();
    window.history.replaceState(null, '', '/x/callback?state=the-state&code=the-code');
    const s = stub();
    await mount('callback', s);
    expect(window.location.search).toBe('');
    expect(window.location.pathname).toBe('/x/callback');
    expect(s.claims).toHaveLength(1);
    const c = s.claims[0];
    expect(c.code).toBe('the-code');
    expect(c.verifier).toBe(stored.verifier);
    expect(c.view.integrator).toBe('loofta');
    expect(base64url(c.view.lockId)).toBe(ASK.l);
    expect(base64url(c.view.salt)).toBe(ASK.t);
    expect(base64url(c.session)).toBe(ASK.p);
    expect(posted).toEqual([{ data: { type: 'styx-x-lock', box: base64url(s.box) }, origin: window.location.origin }]);
    expect(screen.getByText(p.done)).toBeInTheDocument();
    expect(window.sessionStorage.getItem('styx-x-lock')).toBeNull();
    cleanup();
    window.history.replaceState(null, '', '/x/callback?state=the-state&code=the-code');
    await mount('callback', s);
    expect(s.claims).toHaveLength(1);
    expect(screen.getByText(p.expired)).toBeInTheDocument();
  });

  it('a state that does not match: expired, no claim; X\'s "access denied": cancelled, no claim', async () => {
    started();
    window.history.replaceState(null, '', '/x/callback?state=another&code=the-code');
    const s = stub();
    await mount('callback', s);
    expect(s.claims).toHaveLength(0);
    expect(screen.getByText(p.expired)).toBeInTheDocument();
    cleanup();
    started();
    window.history.replaceState(null, '', '/x/callback?state=the-state&error=access_denied');
    await mount('callback', s);
    expect(s.claims).toHaveLength(0);
    expect(screen.getByText(p.cancelled)).toBeInTheDocument();
  });

  it('a wrong account: said, nothing posted, and Try again starts a NEW sign-in (a new verifier and state)', async () => {
    const stored = started();
    window.history.replaceState(null, '', '/x/callback?state=the-state&code=the-code');
    const s = stub({ outcome: 'wrong-account' });
    const { nav } = await mount('callback', s);
    expect(screen.getByText(p.wrong)).toBeInTheDocument();
    expect(posted).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: p.tryAgain }));
    await act(async () => {});
    await act(async () => {});
    expect(nav).toHaveBeenCalledTimes(1);
    const kept = JSON.parse(window.sessionStorage.getItem('styx-x-lock')!);
    expect(kept.verifier).not.toBe(stored.verifier);
    expect(kept.state).not.toBe(stored.state);
    expect(new URL(nav.mock.calls[0][0] as string).searchParams.get('code_challenge')).toBe(pkceChallenge(kept.verifier));
  });

  it('after an outcome that keeps the window (a wrong account), a reload of the callback with the same code sends nothing again', async () => {
    started();
    window.history.replaceState(null, '', '/x/callback?state=the-state&code=the-code');
    const s = stub({ outcome: 'wrong-account' });
    await mount('callback', s);
    expect(s.claims).toHaveLength(1);
    cleanup();
    window.history.replaceState(null, '', '/x/callback?state=the-state&code=the-code');
    await mount('callback', s);
    expect(s.claims).toHaveLength(1);
    expect(screen.getByText(p.expired)).toBeInTheDocument();
  });

  it('every outcome has its words', async () => {
    for (const [outcome, line] of [['missing', p.missing], ['x-refused', p.xRefused], ['busy', p.busy], ['no-app', p.noApp]] as const) {
      started();
      window.history.replaceState(null, '', '/x/callback?state=the-state&code=c');
      await mount('callback', stub({ outcome }));
      expect(screen.getByText(line)).toBeInTheDocument();
      expect(posted).toEqual([]);
      cleanup();
    }
  });
});
