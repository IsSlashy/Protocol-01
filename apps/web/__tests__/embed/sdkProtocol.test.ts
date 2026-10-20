import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { INTEGRATORS, integratorProblem, looftaDemoIntegrator, testIntegrator } from '@/lib/embed/integratorList.mjs';
import { claimPageBase, integratorById, integrators, isIntegratorOrigin } from '@/lib/embed/integrators';
import { acceptAmountUpdate, acceptRequest, frameIntegrator, parentAllowed, parseAmountUpdate, parseRequest, readyMessage, sizeMessage, statusMessage } from '@/lib/embed/protocol';
import { acceptFund, acceptFunded, acceptPair, acceptPaired, acceptWallet, fundedMessage, fundMessage, pairMessage, pairUrl, readPairFragment, walletMessage } from '@/lib/embed/pairing';
import { act, renderHook } from '@testing-library/react';
import { CONFIRM_MIN_MS, COVERED_MS, gateCore, PERSPECTIVE_HINT, useConfirmGate } from '@/lib/embed/confirmGate';
import { intentUrl, readIntentFragment } from '@/lib/embed/intent';

/**
 * sdkv2-2026-10-17: the SDK v2's integrator list, the frame's message checks, the pairing with /app, the confirm gate
 * and the public loader. The frame itself (what a partner page ever receives) is tested in EmbedFrame.test.tsx.
 */

const LOOFTA = 'https://www.loofta.com';
const loofta = () => integratorById('loofta')!;
const SECRET = 'A'.repeat(42) + 'E';
const LINK = { type: 'styx:open', v: 2, id: 'abcdef0123456789', mode: 'link', amount: '0.5' };
const CLAIM = { type: 'styx:open', v: 2, id: 'abcdef0123456789', mode: 'claim', secret: SECRET };
const SEND = { type: 'styx:open', v: 2, id: 'abcdef0123456789', mode: 'send', amount: '0.5', to: 'R'.repeat(311) };
const WORDS = Array.from({ length: 24 }, () => 'abandon');
const NONCE = '0123456789abcdef0123456789abcdef';

describe('the integrator list (config, not code)', () => {
  it('every entry holds the rules; Loofta is the first, one exact origin, its own return URL and claim page', () => {
    for (const i of integrators()) expect(integratorProblem(i), i.id).toBeNull();
    expect(INTEGRATORS[0]).toMatchObject({ id: 'loofta', name: 'Loofta', origins: [LOOFTA], returnUrl: `${LOOFTA}/`, claimOrigin: LOOFTA });
    // the hosted concept demo (framedesign-2026-10-20 item 3): its own registrable domain, one exact https origin, no X lock
    const hosted = INTEGRATORS.find((i) => i.id === 'loofta-concept')!;
    expect(hosted).toMatchObject({ name: 'Loofta demo', origins: ['https://styx-loofta-concept.vercel.app'], returnUrl: 'https://styx-loofta-concept.vercel.app/', claimOrigin: 'https://styx-loofta-concept.vercel.app', xLock: false });
    expect(new URL(hosted.origins[0]).hostname.endsWith('styx.cash')).toBe(false);
    expect(integratorProblem(hosted)).toBeNull();
    expect(claimPageBase(loofta(), 'https://styx.cash')).toBe(`${LOOFTA}/r`);
    expect(claimPageBase(null, 'https://styx.cash')).toBe('https://styx.cash/r');
  });

  it('refuses every look-alike origin: another scheme, port, host, suffix, path, a trailing slash, case games, non-strings', () => {
    const i = loofta();
    expect(isIntegratorOrigin(i, LOOFTA)).toBe(true);
    for (const o of ['http://www.loofta.com', 'https://www.loofta.com:444', 'https://loofta.xyz', 'https://www.loofta.com.evil.example', 'https://evilwww.loofta.com', 'https://www.loofta.com/', 'https://www.loofta.com/r', 'HTTPS://PAY.LOOFTA.XYZ', 'null', '', null, undefined, 42, {}]) {
      expect(isIntegratorOrigin(i, o), String(o)).toBe(false);
    }
  });

  it('founder 2026-10-18: Loofta frames from https://www.loofta.com alone; https://pay.loofta.com and https://loofta.com are refused', () => {
    const i = loofta();
    expect(i.origins).toEqual(['https://www.loofta.com']);
    for (const o of ['https://pay.loofta.com', 'https://loofta.com']) {
      expect(isIntegratorOrigin(i, o), o).toBe(false);
      expect(acceptRequest({ origin: o, source: window, data: LINK }, { parent: window, integrator: i }), o).toBeNull();
      expect(parentAllowed(i, [o]), o).toBe(false);
    }
    expect(acceptRequest({ origin: LOOFTA, source: window, data: LINK }, { parent: window, integrator: i })).toEqual({ id: LINK.id, mode: 'link', amount: '0.5' });
    expect(i.returnUrl).toBe('https://www.loofta.com/');
    expect(claimPageBase(i, 'https://styx.cash')).toBe('https://www.loofta.com/r');
  });

  it('a return URL or a claim page off the integrator own origins, a bad colour or a remote logo: refused', () => {
    const base = { ...loofta() };
    expect(integratorProblem({ ...base, returnUrl: 'https://evil.example/' })).toBe('returnUrl');
    expect(integratorProblem({ ...base, returnUrl: 'https://www.loofta.com/#x' })).toBe('returnUrl');
    expect(integratorProblem({ ...base, returnUrl: 'https://u:p@www.loofta.com/' })).toBe('returnUrl');
    expect(integratorProblem({ ...base, claimOrigin: 'https://evil.example' })).toBe('claimOrigin');
    expect(integratorProblem({ ...base, origins: ['https://www.loofta.com/'] })).toBe('origins');
    expect(integratorProblem({ ...base, origins: ['http://www.loofta.com'] })).toBe('origins');
    expect(integratorProblem({ ...base, theme: { ...base.theme, accent: 'red' } })).toBe('theme');
    expect(integratorProblem({ ...base, logo: 'https://www.loofta.com/logo.svg' })).toBe('logo');
    expect(integratorProblem({ ...base, logo: '/embed/logos/loofta.svg' })).toBeNull();
    for (const id of ['v2', 'V2', 'pair', 'Loofta', '1x', 'a', 'x'.repeat(33), 'a/b']) expect(integratorProblem({ ...base, id }), id).toBe('id');
  });

  it('the test partner comes from the build only, loopback origins only', () => {
    expect(testIntegrator('')).toBeNull();
    expect(testIntegrator('https://evil.example, http://192.168.1.2:80')).toBeNull();
    expect(testIntegrator('http://localhost:3320, https://evil.example')).toMatchObject({ id: 'test', origins: ['http://localhost:3320'], claimOrigin: 'http://localhost:3320' });
    expect(integrators('http://localhost:3320').map((i) => i.id)).toEqual(['loofta', 'loofta-concept', 'test']);
    expect(integratorById('test', '')).toBeNull();
  });

  it('a theme names only a face the frame ships, a whole radius from 0 to 32 px and a true or false fill', () => {
    const base = looftaDemoIntegrator('http://localhost:3330')!;
    const withTheme = (extra: object) => ({ ...base, theme: { ...base.theme, ...extra } });
    expect(integratorProblem(withTheme({ font: undefined, radius: undefined, fill: undefined }))).toBeNull();
    expect(integratorProblem(withTheme({ radius: 0 }))).toBeNull();
    expect(integratorProblem(withTheme({ radius: 32 }))).toBeNull();
    for (const font of ['Manrope', 'comic-sans', 'https://www.loofta.com/font.woff2', '', 1]) expect(integratorProblem(withTheme({ font })), String(font)).toBe('theme');
    for (const radius of [-1, 33, 2.5, '18', '18px', NaN]) expect(integratorProblem(withTheme({ radius })), String(radius)).toBe('theme');
    for (const fill of ['yes', 1, null]) expect(integratorProblem(withTheme({ fill })), String(fill)).toBe('theme');
  });

  it('the Loofta concept demo comes from the build only, loopback origins only, never a real Loofta origin', () => {
    expect(looftaDemoIntegrator('')).toBeNull();
    expect(looftaDemoIntegrator('https://www.loofta.com, https://pay.loofta.com, https://pay.loofta.xyz, http://192.168.1.2:3330')).toBeNull();
    const d = looftaDemoIntegrator('http://localhost:3330, https://www.loofta.com')!;
    expect(d).toMatchObject({ id: 'loofta-demo', name: 'Loofta', origins: ['http://localhost:3330'], returnUrl: 'http://localhost:3330/', claimOrigin: 'http://localhost:3330' });
    expect(integratorProblem(d)).toBeNull();
    expect(d.theme).toEqual({ accent: '#ff5a1a', background: '#0f0f12', text: '#f4f2ec', font: 'manrope', radius: 18, fill: true });
    expect(d.logo).toBe('/embed/logos/loofta-demo.svg');
    expect(integrators('', 'http://localhost:3330').map((i) => i.id)).toEqual(['loofta', 'loofta-concept', 'loofta-demo']);
    expect(integrators('http://localhost:3320', 'http://localhost:3330').map((i) => i.id)).toEqual(['loofta', 'loofta-concept', 'test', 'loofta-demo']);
  });
});

describe('the request a frame takes', () => {
  it('two exact shapes, nothing more', () => {
    expect(parseRequest(LINK)).toEqual({ id: LINK.id, mode: 'link', amount: '0.5' });
    expect(parseRequest(CLAIM)).toEqual({ id: CLAIM.id, mode: 'claim', secret: SECRET });
    expect(parseRequest(SEND)).toEqual({ id: SEND.id, mode: 'send', amount: '0.5', to: SEND.to });
    for (const bad of [{ ...SEND, to: '' }, { ...SEND, to: 'a b' }, { ...SEND, to: 'x'.repeat(2049) }, { ...SEND, to: 5 }, { ...SEND, secret: SECRET }, { ...SEND, amount: '0' }]) {
      expect(parseRequest(bad), JSON.stringify(bad).slice(0, 80)).toBeNull();
    }
    const bad = [
      { ...LINK, v: 1 },
      { ...LINK, type: 'styx:send' },
      { ...LINK, mode: 'send' },
      { ...LINK, to: 'someone' },
      { ...LINK, secret: SECRET },
      { ...LINK, amount: '0' },
      { ...LINK, amount: '100' },
      { ...LINK, amount: '0.0000000001' },
      { ...LINK, amount: 0.5 },
      { ...LINK, id: 'short' },
      { ...CLAIM, secret: SECRET + 'A' },
      { ...CLAIM, secret: `https://styx.cash/r#${SECRET}` },
      { ...CLAIM, amount: '1' },
      null,
      [LINK],
      'styx:open',
    ];
    for (const b of bad) expect(parseRequest(b), JSON.stringify(b)).toBeNull();
  });

  it('only from the parent, only from the integrator own origins, only when framed', () => {
    const parent = {};
    const i = loofta();
    expect(acceptRequest({ origin: LOOFTA, source: parent, data: LINK }, { parent, integrator: i })).not.toBeNull();
    expect(acceptRequest({ origin: LOOFTA, source: {}, data: LINK }, { parent, integrator: i })).toBeNull();
    expect(acceptRequest({ origin: 'https://evil.example', source: parent, data: LINK }, { parent, integrator: i })).toBeNull();
    expect(acceptRequest({ origin: LOOFTA, source: parent, data: LINK }, { parent, integrator: null })).toBeNull();
    expect(frameIntegrator({ id: 'loofta', framed: false })).toBeNull();
    expect(frameIntegrator({ id: 'loofta', framed: true })?.id).toBe('loofta');
    expect(frameIntegrator({ id: 'Loofta', framed: true })).toBeNull();
    expect(parentAllowed(i, ['https://evil.example'])).toBe(false);
    expect(parentAllowed(i, [LOOFTA, 'https://evil.example'])).toBe(true);
    expect(parentAllowed(i, null)).toBe(true);
  });

  it('a status carries four fields, from a closed list', () => {
    expect(readyMessage()).toEqual({ type: 'styx:ready', v: 2 });
    for (const s of ['sent', 'claimed', 'cancelled', 'refused', 'failed', 'closed'] as const) {
      expect(statusMessage('abcdef0123456789', s)).toEqual({ type: 'styx:status', v: 2, id: 'abcdef0123456789', status: s });
    }
    expect(statusMessage('abcdef0123456789', 'balance 9 SOL' as never).status).toBe('failed');
  });
});

describe('the pairing with /app', () => {
  it('the tab carries the ask after the "#" only, for a known integrator', () => {
    expect(pairUrl('https://styx.cash', 'loofta', NONCE)).toBe(`https://styx.cash/embed/pair#pair=loofta.${NONCE}`);
    // framedesign-2026-10-20: the same tab asked for the user's wallet (a withdrawal), its purpose after the "#" too
    expect(pairUrl('https://styx.cash', 'loofta', NONCE, 'wallet')).toBe(`https://styx.cash/embed/pair#wallet=loofta.${NONCE}`);
    expect(readPairFragment(`#wallet=loofta.${NONCE}`)).toMatchObject({ nonce: NONCE, purpose: 'wallet' });
    expect(readPairFragment(`#pair=loofta.${NONCE}`)?.purpose).toBeUndefined();
    {
      const tab = {};
      const ctx = { tab, origin: 'https://styx.cash', nonce: NONCE };
      const ADDR = '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU';
      const ok = { origin: 'https://styx.cash', source: tab, data: walletMessage(NONCE, ADDR, 'funder') };
      expect(acceptWallet(ok, ctx)).toEqual({ address: ADDR, selfLink: 'funder' });
      expect(acceptWallet({ ...ok, data: walletMessage(NONCE, ADDR, null) }, ctx)).toEqual({ address: ADDR, selfLink: null });
      for (const bad of [
        { ...ok, origin: 'https://www.loofta.com' },
        { ...ok, source: {} },
        { ...ok, data: { ...walletMessage(NONCE, ADDR, null), nonce: NONCE.replace('0', '1') } },
        { ...ok, data: { ...walletMessage(NONCE, ADDR, null), extra: 1 } },
        { ...ok, data: walletMessage(NONCE, 'not a key', null) },
        { ...ok, data: { ...walletMessage(NONCE, ADDR, null), selfLink: 'mine' } },
        { ...ok, data: { ...walletMessage(NONCE, ADDR, null), type: 'styx:pair' } },
      ])
        expect(acceptWallet(bad as never, ctx)).toBeNull();
    }
    {
      // lisavideo f2: the tab's "funded", from the tab this frame opened alone, for this nonce, in the exact shape
      const tab = {};
      const ctx = { tab, origin: 'https://styx.cash', nonce: NONCE };
      const ok = { origin: 'https://styx.cash', source: tab, data: fundedMessage(NONCE) };
      expect(fundedMessage(NONCE)).toEqual({ type: 'styx:funded', v: 1, nonce: NONCE });
      expect(acceptFunded(ok, ctx)).toBe(true);
      for (const bad of [
        { ...ok, origin: 'https://www.loofta.com' },
        { ...ok, source: {} },
        { ...ok, data: { ...fundedMessage(NONCE), nonce: NONCE.replace('0', '1') } },
        { ...ok, data: { ...fundedMessage(NONCE), extra: 1 } },
        { ...ok, data: { ...fundedMessage(NONCE), type: 'styx:paired' } },
        { ...ok, data: { ...fundedMessage(NONCE), v: 2 } },
      ])
        expect(acceptFunded(bad as never, ctx)).toBe(false);
    }
    expect(readPairFragment(`#pair=loofta.${NONCE}`)?.integrator.id).toBe('loofta');
    for (const h of [`#pair=evil.${NONCE}`, `#pair=loofta.${NONCE}x`, `#pair=loofta.${NONCE.toUpperCase()}`, `pair=Loofta.${NONCE}`, '#claim=x', '']) {
      expect(readPairFragment(h), h).toBeNull();
    }
  });

  it('the frame takes the words only from its tab, from its own origin, for its integrator and nonce, in the exact shape', () => {
    const tab = {};
    const ctx = { tab, origin: 'https://styx.cash', integratorId: 'loofta', nonce: NONCE };
    const msg = pairMessage({ integrator: loofta(), nonce: NONCE }, WORDS);
    expect(acceptPair({ origin: 'https://styx.cash', source: tab, data: msg }, ctx)).toEqual(WORDS);
    expect(acceptPair({ origin: LOOFTA, source: tab, data: msg }, ctx)).toBeNull();
    expect(acceptPair({ origin: 'https://styx.cash', source: {}, data: msg }, ctx)).toBeNull();
    expect(acceptPair({ origin: 'https://styx.cash', source: tab, data: { ...msg, integrator: 'test' } }, ctx)).toBeNull();
    expect(acceptPair({ origin: 'https://styx.cash', source: tab, data: { ...msg, nonce: NONCE.replace('0', '1') } }, ctx)).toBeNull();
    expect(acceptPair({ origin: 'https://styx.cash', source: tab, data: { ...msg, words: WORDS.slice(1) } }, ctx)).toBeNull();
    expect(acceptPair({ origin: 'https://styx.cash', source: tab, data: { ...msg, extra: 1 } }, ctx)).toBeNull();
    expect(acceptPair({ origin: 'https://styx.cash', source: tab, data: { ...msg, words: [...WORDS.slice(1), '<b>'] } }, ctx)).toBeNull();
  });

  it('/app takes "paired" only from its opener, its own origin and this nonce', () => {
    const opener = {};
    const ok = { type: 'styx:paired', v: 1, nonce: NONCE };
    const ctx = { opener, origin: 'https://styx.cash', nonce: NONCE };
    expect(acceptPaired({ origin: 'https://styx.cash', source: opener, data: ok }, ctx)).toBe(true);
    expect(acceptPaired({ origin: LOOFTA, source: opener, data: ok }, ctx)).toBe(false);
    expect(acceptPaired({ origin: 'https://styx.cash', source: {}, data: ok }, ctx)).toBe(false);
    expect(acceptPaired({ origin: 'https://styx.cash', source: opener, data: { ...ok, nonce: 'x' } }, ctx)).toBe(false);
  });
});

describe('sdkux-2026-10-17: the inline frame height and the funding ask', () => {
  it('the inline frame height message is a whole number of px from 0 to 2000 and nothing else', () => {
    expect(sizeMessage(321.2)).toEqual({ type: 'styx:size', v: 2, height: 322 });
    expect(sizeMessage(-4)).toEqual({ type: 'styx:size', v: 2, height: 0 });
    expect(sizeMessage(Number.NaN)).toEqual({ type: 'styx:size', v: 2, height: 0 });
    expect(sizeMessage(1e9)).toEqual({ type: 'styx:size', v: 2, height: 2000 });
  });

  it('the funding ask: an open request and the least to add (lamports, at most 10 SOL), in the exact shape; or nothing to pay', () => {
    const opener = {};
    const ctx = { opener, origin: 'https://styx.cash', nonce: NONCE };
    const REQ = 'R'.repeat(311);
    const from = (data: unknown, origin = 'https://styx.cash', source: unknown = opener) => acceptFund({ origin, source, data }, ctx);
    const ask = fundMessage(NONCE, { request: REQ, min: 3_150_000n });
    expect(ask).toEqual({ type: 'styx:fund', v: 1, nonce: NONCE, request: REQ, min: '3150000' });
    expect(from(ask)).toEqual({ request: REQ, min: 3_150_000n });
    expect(fundMessage(NONCE, null)).toEqual({ type: 'styx:fund', v: 1, nonce: NONCE, request: null, min: null });
    expect(from(fundMessage(NONCE, null))).toBeNull();
    expect(from(fundMessage(NONCE, { request: REQ, min: 10_000_000_000n }))).toEqual({ request: REQ, min: 10_000_000_000n });
    for (const bad of [
      { ...ask, min: '0' },
      { ...ask, min: '0315' },
      { ...ask, min: '3.15' },
      { ...ask, min: '10000000001' },
      { ...ask, min: 3_150_000 },
      { ...ask, min: null },
      { ...ask, request: null },
      { ...ask, request: 'x' },
      { ...ask, extra: 1 },
      { type: 'styx:fund', v: 1, nonce: NONCE, request: REQ },
      { ...ask, nonce: NONCE.replace('0', '1') },
    ]) expect(from(bad), JSON.stringify(bad)).toBeUndefined();
    expect(from(ask, LOOFTA)).toBeUndefined();
    expect(from(ask, 'https://styx.cash', {})).toBeUndefined();
  });
});

describe('team lead 2026-10-17: the same payment on styx.cash when the page keeps the frame from paying', () => {
  const REQ = 'R'.repeat(311);
  it('/app#intent=..., all after the "#", read back in the exact shape only', () => {
    const link = intentUrl('https://styx.cash', { mode: 'link', amount: '0.25' });
    expect(link).toBe('https://styx.cash/app#intent=link&amount=0.25');
    expect(new URL(link).search).toBe('');
    expect(readIntentFragment(new URL(link).hash)).toEqual({ mode: 'link', amount: '0.25' });
    const send = intentUrl('https://styx.cash', { mode: 'send', amount: '0.5', to: REQ });
    expect(new URL(send).search).toBe('');
    expect(readIntentFragment(new URL(send).hash)).toEqual({ mode: 'send', amount: '0.5', to: REQ });
    for (const bad of ['', '#intent=link', '#intent=link&amount=0', '#intent=link&amount=abc', '#intent=link&amount=100', `#intent=link&amount=0.2&to=${REQ}`, '#intent=send&amount=0.2', '#intent=send&amount=0.2&to=short', '#intent=pay&amount=0.2', '#intent=link&amount=0.2&x=1', '#request=abc']) {
      expect(readIntentFragment(bad), bad).toBeNull();
    }
  });
});

describe('team lead 2026-10-17: the partner amount update', () => {
  const REQ = { id: 'abcdef0123456789', mode: 'link' as const, amount: '0.5' };
  const ok = { type: 'styx:amount', v: 2, id: REQ.id, amount: '0.7' };
  it('one exact shape, for the request the frame took, with the request own amount rules', () => {
    expect(parseAmountUpdate(ok, REQ.id)).toBe('0.7');
    for (const bad of [
      { ...ok, id: 'zzzzzzzzzzzzzzzz' },
      { ...ok, v: 1 },
      { ...ok, type: 'styx:open' },
      { ...ok, extra: 1 },
      { ...ok, amount: '0' },
      { ...ok, amount: '0.000' },
      { ...ok, amount: '1e3' },
      { ...ok, amount: '100' },
      { ...ok, amount: '0.1234567891' },
      { ...ok, amount: 0.7 },
      { type: 'styx:amount', v: 2, id: REQ.id },
      null,
      [ok],
    ]) expect(parseAmountUpdate(bad, REQ.id), JSON.stringify(bad)).toBeNull();
  });

  it('only from the parent window and the origin whose request the frame took; never for a claim', () => {
    const parent = {};
    const ctx = { parent, partner: LOOFTA, request: REQ };
    expect(acceptAmountUpdate({ origin: LOOFTA, source: parent, data: ok }, ctx)).toBe('0.7');
    expect(acceptAmountUpdate({ origin: 'https://evil.example', source: parent, data: ok }, ctx)).toBeNull();
    expect(acceptAmountUpdate({ origin: LOOFTA, source: {}, data: ok }, ctx)).toBeNull();
    expect(acceptAmountUpdate({ origin: LOOFTA, source: parent, data: ok }, { ...ctx, partner: null })).toBeNull();
    expect(acceptAmountUpdate({ origin: LOOFTA, source: parent, data: ok }, { ...ctx, request: null })).toBeNull();
    expect(acceptAmountUpdate({ origin: LOOFTA, source: parent, data: ok }, { ...ctx, request: { id: REQ.id, mode: 'claim', secret: SECRET } })).toBeNull();
    expect(acceptAmountUpdate({ origin: LOOFTA, source: parent, data: ok }, { ...ctx, request: { ...REQ, mode: 'send', to: 'R'.repeat(311) } })).toBe('0.7');
  });
});

describe('the confirm gate', () => {
  let now = 0;
  const gate = () => gateCore({ minMs: CONFIRM_MIN_MS, now: () => now });
  beforeEach(() => {
    now = 1_000_000;
  });

  it('arms only after the frame has been shown and focused for the minimum time', () => {
    const g = gate();
    expect(CONFIRM_MIN_MS).toBeGreaterThanOrEqual(1_000);
    g.seen(true);
    now += CONFIRM_MIN_MS - 1;
    expect(g.armed()).toBe(false);
    g.press();
    expect(g.accepts()).toBe(false);
    now += 1;
    expect(g.armed()).toBe(true);
  });

  it('a press made before it armed does not count (the double click of double-clickjacking)', () => {
    const g = gate();
    g.seen(true);
    g.press();
    now += CONFIRM_MIN_MS + 5;
    expect(g.accepts()).toBe(false);
    g.press();
    expect(g.accepts()).toBe(true);
    expect(g.accepts()).toBe(false);
  });

  it('a blur, a hidden frame or a covered one disarms it and drops the press; it arms again only after a full new wait', () => {
    const g = gate();
    g.seen(true);
    now += CONFIRM_MIN_MS;
    g.press();
    g.seen(false);
    expect(g.accepts()).toBe(false);
    g.seen(true);
    now += CONFIRM_MIN_MS / 2;
    g.press();
    expect(g.accepts()).toBe(false);
    now += CONFIRM_MIN_MS / 2;
    g.press();
    expect(g.accepts()).toBe(true);
  });
});

describe('the confirm gate hook in the page (verify6 mutants V1, V2)', () => {
  let now = 0;
  let focused = true;
  beforeEach(() => {
    now = 0;
    focused = true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  const pass = (ms: number) =>
    act(() => {
      now += ms;
      vi.advanceTimersByTime(ms);
    });

  it('a blur disarms it at once and drops the press made before; back in focus it waits a full second again', () => {
    const { result } = renderHook(() => useConfirmGate(CONFIRM_MIN_MS));
    expect(result.current.armed).toBe(false);
    pass(CONFIRM_MIN_MS + 20);
    expect(result.current.armed).toBe(true);
    result.current.press();
    focused = false;
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(result.current.armed).toBe(false);
    focused = true;
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(result.current.accepts()).toBe(false);
    pass(CONFIRM_MIN_MS + 20);
    expect(result.current.armed).toBe(true);
  });

  it('an amount update disarms it at once, drops the press made before, and it wakes only a full second later (rule b)', () => {
    const { result } = renderHook(() => useConfirmGate(CONFIRM_MIN_MS));
    pass(CONFIRM_MIN_MS + 20);
    expect(result.current.armed).toBe(true);
    // the bait and switch: the user's press has started, the update lands, the click follows
    result.current.press();
    act(() => result.current.disarm());
    expect(result.current.armed).toBe(false);
    expect(result.current.accepts()).toBe(false);
    // a press within the second after it does not count, even once the gate is awake again
    pass(CONFIRM_MIN_MS / 2);
    expect(result.current.armed).toBe(false);
    result.current.press();
    pass(CONFIRM_MIN_MS / 2 + 20);
    expect(result.current.armed).toBe(true);
    expect(result.current.accepts()).toBe(false);
    // a fresh press once awake is taken
    result.current.press();
    expect(result.current.accepts()).toBe(true);
  });

  it('where the browser tells (IntersectionObserver v2), a covered frame never arms, focused or not; seen whole, it arms', () => {
    let report: ((entries: unknown[]) => void) | null = null;
    // Chromium's IntersectionObserver v2: isVisible on the entry's prototype
    vi.stubGlobal('IntersectionObserverEntry', class { get isVisible() { return false; } });
    // the setup's stand-in is writable but not configurable: replaced by assignment, put back after
    const before = window.IntersectionObserver;
    window.IntersectionObserver = class {
      constructor(cb: (entries: unknown[]) => void) {
        report = cb;
      }
      observe() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver;
    onTestFinished(() => {
      window.IntersectionObserver = before;
    });
    const target = { current: document.createElement('div') };
    const { result } = renderHook(() => useConfirmGate(CONFIRM_MIN_MS, target));
    pass(CONFIRM_MIN_MS * 2);
    expect(result.current.armed).toBe(false);
    // in view but covered (isVisible false): still not armed, however long
    act(() => report!([{ isIntersecting: true, isVisible: false }]));
    pass(CONFIRM_MIN_MS * 2);
    expect(result.current.armed).toBe(false);
    result.current.press();
    expect(result.current.accepts()).toBe(false);
    // seen whole: arms after the full wait
    act(() => report!([{ isIntersecting: true, isVisible: true }]));
    pass(CONFIRM_MIN_MS + 20);
    expect(result.current.armed).toBe(true);
    // covered again: disarmed at once
    act(() => report!([{ isIntersecting: true, isVisible: false }]));
    expect(result.current.armed).toBe(false);
  });

  it('fully in view yet not visible as drawn (r1: a perspective on an ancestor): stays asleep, and the integrator is told once in the console', () => {
    let report: ((entries: unknown[]) => void) | null = null;
    vi.stubGlobal('IntersectionObserverEntry', class { get isVisible() { return false; } });
    const before = window.IntersectionObserver;
    window.IntersectionObserver = class {
      constructor(cb: (entries: unknown[]) => void) {
        report = cb;
      }
      observe() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver;
    onTestFinished(() => {
      window.IntersectionObserver = before;
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { result } = renderHook(() => useConfirmGate(CONFIRM_MIN_MS, { current: document.createElement('div') }));
    // partly in view: nothing to tell
    act(() => report!([{ isIntersecting: true, intersectionRatio: 0.5, isVisible: false }]));
    expect(warn).not.toHaveBeenCalled();
    for (let i = 0; i < 3; i++) act(() => report!([{ isIntersecting: true, intersectionRatio: 1, isVisible: false }]));
    pass(CONFIRM_MIN_MS * 3);
    expect(result.current.armed).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(PERSPECTIVE_HINT);
  });

  it('"covered" once the browser has said fully in view yet not visible for 2 s without a break; gone when it sees it', () => {
    let report: ((entries: unknown[]) => void) | null = null;
    vi.stubGlobal('IntersectionObserverEntry', class { get isVisible() { return false; } });
    const before = window.IntersectionObserver;
    window.IntersectionObserver = class {
      constructor(cb: (entries: unknown[]) => void) {
        report = cb;
      }
      observe() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver;
    onTestFinished(() => {
      window.IntersectionObserver = before;
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { result } = renderHook(() => useConfirmGate(CONFIRM_MIN_MS, { current: document.createElement('div') }));
    const hidden = { isIntersecting: true, intersectionRatio: 1, isVisible: false };
    act(() => report!([hidden]));
    pass(COVERED_MS - 100);
    expect(result.current.covered).toBe(false);
    // seen for a moment: the wait starts again
    act(() => report!([{ ...hidden, isVisible: true }]));
    act(() => report!([hidden]));
    pass(COVERED_MS - 100);
    expect(result.current.covered).toBe(false);
    pass(200);
    expect(result.current.covered).toBe(true);
    expect(result.current.armed).toBe(false);
    // partly out of view is not "covered"
    act(() => report!([{ ...hidden, intersectionRatio: 0.5 }]));
    expect(result.current.covered).toBe(false);
    act(() => report!([hidden]));
    pass(COVERED_MS + 10);
    expect(result.current.covered).toBe(true);
    act(() => report!([{ ...hidden, isVisible: true }]));
    expect(result.current.covered).toBe(false);
  });
});

describe('the public loader', () => {
  const PKG = path.resolve(__dirname, '../../../../packages/styx-sdk/styx.js');
  const PUBLIC = path.resolve(__dirname, '../../public/embed/v2/styx.js');
  const source = readFileSync(PKG, 'utf8');
  const require = createRequire(import.meta.url);
  type Outcome = { status: string };
  type Frame = Promise<Outcome> & { close(): void };
  const loader = require(PKG) as {
    payLink: (o: { integrator: string; amount: string; base?: string; container?: HTMLElement }) => Frame;
    claimLink: (o: { integrator: string; base?: string }) => Frame;
    mount: (el: HTMLElement, o: { integrator: string; amount: string; onStatus?: (o: Outcome) => void }) => { destroy(): void };
  };

  const deliver = (origin: string, source: unknown, data: unknown) => {
    const e = new Event('message');
    Object.defineProperties(e, { origin: { value: origin }, source: { value: source }, data: { value: data } });
    window.dispatchEvent(e);
  };
  const lastFrame = () => {
    const all = document.querySelectorAll('iframe');
    const f = all[all.length - 1] as HTMLIFrameElement;
    const post = vi.fn();
    Object.defineProperty(f.contentWindow!, 'postMessage', { value: post, configurable: true });
    return { f, post };
  };
  afterEach(() => {
    document.body.innerHTML = '';
    window.history.replaceState(null, '', '/');
  });

  it('is the same file in the package and on styx.cash, and holds no protocol code, storage or network call', () => {
    expect(readFileSync(PUBLIC, 'utf8')).toBe(source);
    expect(source).not.toMatch(/pool-core|pay-core|stark|prover|localStorage|indexedDB|sessionStorage|document\.cookie|signMessage|signTransaction|fetch\(|XMLHttpRequest|sendBeacon|import\s|eval\(|new Function|window\.open/);
    expect(Object.keys(loader).sort()).toEqual(['claimLink', 'mount', 'payLink', 'send']);
  });

  it('payLink frames styx.cash/embed/<id> with clipboard and share only, sends the request only to its frame and the Styx origin', async () => {
    const p = loader.payLink({ integrator: 'loofta', amount: '0.5' });
    const { f, post } = lastFrame();
    expect(f.src).toBe('https://styx.cash/embed/loofta');
    expect(f.getAttribute('allow')).toBe('clipboard-write; web-share');
    expect(f.getAttribute('sandbox')).toBeNull();
    deliver('https://evil.example', f.contentWindow, { type: 'styx:ready', v: 2 });
    deliver('https://styx.cash', {}, { type: 'styx:ready', v: 2 });
    expect(post).not.toHaveBeenCalled();
    deliver('https://styx.cash', f.contentWindow, { type: 'styx:ready', v: 2 });
    deliver('https://styx.cash', f.contentWindow, { type: 'styx:ready', v: 2 });
    expect(post).toHaveBeenCalledTimes(1);
    const [msg, target] = post.mock.calls[0];
    expect(target).toBe('https://styx.cash');
    expect(parseRequest(msg)).toEqual({ id: msg.id, mode: 'link', amount: '0.5' });
    // a status for another id, origin or window: ignored; the right one resolves, rebuilt to { status } alone
    deliver('https://styx.cash', f.contentWindow, { type: 'styx:status', v: 2, id: 'someone-else-0001', status: 'failed' });
    deliver('https://evil.example', f.contentWindow, { type: 'styx:status', v: 2, id: msg.id, status: 'failed' });
    deliver('https://styx.cash', f.contentWindow, { type: 'styx:status', v: 2, id: msg.id, status: 'sent', link: 'https://styx.cash/r#x', balance: '9' });
    await expect(p).resolves.toEqual({ status: 'sent' });
    // the frame stays for the user to share the link, until it says closed
    expect(document.querySelectorAll('iframe')).toHaveLength(1);
    deliver('https://styx.cash', f.contentWindow, { type: 'styx:status', v: 2, id: msg.id, status: 'closed' });
    expect(document.querySelectorAll('iframe')).toHaveLength(0);
  });

  it('send hands the frame the amount and the recipient, to the Styx origin alone, and resolves with the status', async () => {
    const p = (loader as unknown as { send: (o: { integrator: string; amount: string; to: string }) => Frame }).send({ integrator: 'loofta', amount: '0.5', to: 'R'.repeat(311) });
    const { f, post } = lastFrame();
    deliver('https://styx.cash', f.contentWindow, { type: 'styx:ready', v: 2 });
    const [msg, target] = post.mock.calls[0];
    expect(target).toBe('https://styx.cash');
    expect(parseRequest(msg)).toEqual({ id: msg.id, mode: 'send', amount: '0.5', to: 'R'.repeat(311) });
    deliver('https://styx.cash', f.contentWindow, { type: 'styx:status', v: 2, id: msg.id, status: 'sent' });
    await expect(p).resolves.toEqual({ status: 'sent' });
  });

  it('claimLink takes the secret from the page URL, wipes it at once, and hands it to its frame alone', async () => {
    window.history.replaceState(null, '', `/r?x=1#${SECRET}`);
    const p = loader.claimLink({ integrator: 'loofta' });
    expect(window.location.hash).toBe('');
    expect(window.location.href).not.toContain(SECRET);
    expect(window.location.search).toBe('?x=1');
    const { f, post } = lastFrame();
    expect(f.src).toBe('https://styx.cash/embed/loofta');
    expect(f.src).not.toContain(SECRET);
    deliver('https://styx.cash', f.contentWindow, { type: 'styx:ready', v: 2 });
    expect(post.mock.calls[0][0]).toMatchObject({ mode: 'claim', secret: SECRET });
    expect(post.mock.calls[0][1]).toBe('https://styx.cash');
    deliver('https://styx.cash', f.contentWindow, { type: 'styx:status', v: 2, id: post.mock.calls[0][0].id, status: 'claimed' });
    await expect(p).resolves.toEqual({ status: 'claimed' });

    // a damaged or missing secret: no frame at all
    for (const h of ['#short', '', `#${SECRET}A`, `#request=${SECRET}`]) {
      window.history.replaceState(null, '', `/r${h}`);
      document.body.innerHTML = '';
      await expect(loader.claimLink({ integrator: 'loofta' })).resolves.toEqual({ status: 'refused' });
      expect(document.querySelectorAll('iframe')).toHaveLength(0);
      expect(window.location.hash).toBe('');
    }
  });

  it('inline in a container: the compact frame, the container width, the height the frame says and nothing else (sdkux-2026-10-17)', async () => {
    const box = document.createElement('div');
    document.body.appendChild(box);
    const p = loader.payLink({ integrator: 'loofta', amount: '0.5', container: box });
    const { f, post } = lastFrame();
    expect(f.parentNode).toBe(box);
    expect(f.src).toBe('https://styx.cash/embed/loofta?layout=inline');
    expect(f.getAttribute('allow')).toBe('clipboard-write; web-share');
    expect([f.style.width, f.style.height]).toEqual(['100%', '160px']);
    // no overlay, no close button of the loader's own
    expect(document.querySelector('button[aria-label="Close"]')).toBeNull();
    deliver('https://styx.cash', f.contentWindow, { type: 'styx:size', v: 2, height: 236 });
    expect(f.style.height).toBe('236px');
    // another window or origin, another shape, a fraction, out of range, a string: ignored
    for (const [origin, source, data] of [
      ['https://evil.example', f.contentWindow, { type: 'styx:size', v: 2, height: 400 }],
      ['https://styx.cash', {}, { type: 'styx:size', v: 2, height: 400 }],
      ['https://styx.cash', f.contentWindow, { type: 'styx:size', v: 2, height: 400, link: 'https://styx.cash/r#x' }],
      ['https://styx.cash', f.contentWindow, { type: 'styx:size', v: 2, height: 400.5 }],
      ['https://styx.cash', f.contentWindow, { type: 'styx:size', v: 2, height: 2001 }],
      ['https://styx.cash', f.contentWindow, { type: 'styx:size', v: 2, height: -1 }],
      ['https://styx.cash', f.contentWindow, { type: 'styx:size', v: 2, height: '400' }],
      ['https://styx.cash', f.contentWindow, { type: 'styx:size', v: 1, height: 400 }],
    ] as [string, unknown, unknown][])
      deliver(origin, source, data);
    expect(f.style.height).toBe('236px');
    // the request still goes to its frame alone, and the status resolves as in the overlay
    deliver('https://styx.cash', f.contentWindow, { type: 'styx:ready', v: 2 });
    const [msg, target] = post.mock.calls[0];
    expect(target).toBe('https://styx.cash');
    expect(parseRequest(msg)).toEqual({ id: msg.id, mode: 'link', amount: '0.5' });
    deliver('https://styx.cash', f.contentWindow, { type: 'styx:status', v: 2, id: msg.id, status: 'sent' });
    await expect(p).resolves.toEqual({ status: 'sent' });
    p.close();
    expect(box.querySelectorAll('iframe')).toHaveLength(0);
  });

  it('setAmount (rule a): before the frame is ready it changes the request; after, one update 600 ms after the last change, to the frame alone; none after the outcome', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const p = loader.payLink({ integrator: 'loofta', amount: '0.5' }) as Frame & { setAmount(a: string): void };
      const { f, post } = lastFrame();
      p.setAmount('0.6');
      deliver('https://styx.cash', f.contentWindow, { type: 'styx:ready', v: 2 });
      const [msg] = post.mock.calls[0];
      expect(parseRequest(msg)).toEqual({ id: msg.id, mode: 'link', amount: '0.6' });
      // typing: 0.7, 0.75, 0.8 within the wait; one update with the last
      p.setAmount('0.7');
      vi.advanceTimersByTime(300);
      p.setAmount('0.75');
      vi.advanceTimersByTime(300);
      p.setAmount('0.8');
      vi.advanceTimersByTime(599);
      expect(post).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      expect(post).toHaveBeenCalledTimes(2);
      expect(post.mock.calls[1]).toEqual([{ type: 'styx:amount', v: 2, id: msg.id, amount: '0.8' }, 'https://styx.cash']);
      expect(parseAmountUpdate(post.mock.calls[1][0], msg.id)).toBe('0.8');
      // the outcome is known: nothing more leaves
      deliver('https://styx.cash', f.contentWindow, { type: 'styx:status', v: 2, id: msg.id, status: 'sent' });
      await expect(p).resolves.toEqual({ status: 'sent' });
      p.setAmount('0.9');
      vi.advanceTimersByTime(1_000);
      expect(post).toHaveBeenCalledTimes(2);
      // a claim takes no amount
      window.history.replaceState(null, '', `/r#${SECRET}`);
      const c = loader.claimLink({ integrator: 'loofta' }) as Frame & { setAmount(a: string): void };
      const cf = lastFrame();
      deliver('https://styx.cash', cf.f.contentWindow, { type: 'styx:ready', v: 2 });
      c.setAmount('1');
      vi.advanceTimersByTime(1_000);
      expect(cf.post).toHaveBeenCalledTimes(1);
      expect(cf.post.mock.calls[0][0]).toMatchObject({ mode: 'claim' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('the overlay takes no height from its frame', () => {
    loader.payLink({ integrator: 'loofta', amount: '0.5' });
    const { f } = lastFrame();
    expect(f.src).toBe('https://styx.cash/embed/loofta');
    deliver('https://styx.cash', f.contentWindow, { type: 'styx:size', v: 2, height: 236 });
    expect(f.style.height).toBe('100%');
  });

  it('an id off the integrator shape opens nothing; the overlay close says closed; mount draws one button', async () => {
    await expect(loader.payLink({ integrator: '../app', amount: '1' })).resolves.toEqual({ status: 'refused' });
    expect(document.querySelectorAll('iframe')).toHaveLength(0);
    const p = loader.payLink({ integrator: 'loofta', amount: '1' });
    (document.querySelector('button[aria-label="Close"]') as HTMLButtonElement).click();
    await expect(p).resolves.toEqual({ status: 'closed' });
    expect(document.querySelectorAll('iframe')).toHaveLength(0);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const m = loader.mount(host, { integrator: 'loofta', amount: '1' });
    loader.mount(host, { integrator: 'loofta', amount: '2' });
    expect(host.shadowRoot!.querySelectorAll('button')).toHaveLength(1);
    host.shadowRoot!.querySelector('button')!.click();
    expect(document.querySelectorAll('iframe')).toHaveLength(1);
    m.destroy();
  });
});
