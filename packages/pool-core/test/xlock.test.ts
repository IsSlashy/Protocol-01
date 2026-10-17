/**
 * The X lock (founder 2026-10-17): "only @alice can claim". The link key K = K1 xor K2, K1 in the short link's blob, K2
 * and a salted hash of the receiver's X user id in the worker's lock store; the amount and the note's opening sealed
 * under a key from K1 and K2; K2 released once, after an X login whose /2/users/me id matches, sealed to the claiming
 * page's session key. X is a MOCK here (test/xMock.ts): no real X credentials exist yet.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createGateway, keyConfigPin } from '../src/ohttp/index.js';
import { createRelayerHttpServer } from '../src/server/node.js';
import { createLinkStore } from '../src/server/links.js';
import { createReadGuard } from '../src/server/read.js';
import { createXClient, createXLockStore, handleXLockPost, LOCK_RECORD_BYTES, xAppsFromEnv, type XLockStore } from '../src/server/xlock.js';
import { createPowGate, solvePow } from '../src/pow.js';
import { powFetch } from '../src/transport/pow.js';
import { ohttpReader } from '../src/transport/ohttpRead.js';
import { ohttpRelayer } from '../src/transport/ohttp.js';
import { sealedLinkPoster, sealedLinkReader, shortLinkClient } from '../src/transport/shortLink.js';
import { sealedXLockPoster, xLockClient } from '../src/transport/xlock.js';
import type { FetchLike } from '../src/transport/http.js';
import type { Relayer } from '../src/relayer/index.js';
import { ACK_BYTES, ACK_DELAY_MS, SUBMISSION_BYTES } from '../src/relayer/submission.js';
import { MemoryStore } from '../src/vault.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { concat, toHex, u64le, utf8 } from '../src/felt.js';
import { decodeClaimLink, encodeClaimLink, newLinkKey } from '../src/claim.js';
import {
  openShortLink, sealShortLink, shortLinkKeys, shortLinkPayload, shortLinkSecrets, shortLinkUrl, shortLinkWalletKey, SHORT_LINK_BLOB_BYTES,
} from '../src/shortLink.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  decodeClaimAnswer, decodeLockBody, encodeLockCancel, encodeLockClaim, encodeLockPut, isLockedPayload, lockClaimLink,
  newLockDraft, newLockSession, normalizeHandle, openK2, pickupIdOf, pkceChallenge, pkceVerifier, readLockedLink,
  sealK2, unlockClaimLink, xAuthorizeUrl, xIdTag, xLockOwner, xLockOwnerTag, xLockWalletKey, XLOCK_BODY_BYTES,
  XLOCK_BOX_BYTES, XLOCK_CLAIM_ANSWER_BYTES, XLOCK_TTL_SECONDS, type LockDraft, type LockedView,
} from '../src/xlock.js';
import { startMockX, type MockX } from './xMock.js';

const rng = platformCsprng;
const rb = (n: number) => randomBytes(rng, n);
const REDIRECT = 'https://styx.cash/x/callback';
const APP = { clientId: 'loofta-client-id', clientSecret: 'loofta-client-secret', bearer: 'loofta-app-bearer', redirectUris: [REDIRECT] };
const OTHER = { clientId: 'other-client-id', clientSecret: 'other-client-secret', bearer: 'other-app-bearer', redirectUris: [REDIRECT] };
const ALICE_ID = '1449048327000000001';
const MALLORY_ID = '1449048327000000002';
const MS = new Uint8Array(32).fill(7);
const WALLET = xLockWalletKey(MS);
const ownerOf = (lockId: Uint8Array) => xLockOwner(WALLET, lockId);

/** a format-2 claim link with random fields and a real one-time key, like the wallet's (claim.ts) */
function claimLink(v = 1_234_567n): string {
  const { key } = newLinkKey(rb);
  return encodeClaimLink({ v, psi: rb(64), r: rb(64), oRef: rb(32), tExp: 98_765_432n, key, cm: rb(32), rho: rb(32) });
}

/** does `hay` hold any 8-byte window of `needle` */
function holds(hay: Uint8Array, needle: Uint8Array, w = 8): boolean {
  const h = Buffer.from(hay);
  for (let i = 0; i + w <= needle.length; i++) if (h.indexOf(Buffer.from(needle.subarray(i, i + w))) >= 0) return true;
  return false;
}

let mock: MockX | null = null;
let server: Server | null = null;
afterEach(async () => {
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = null;
  if (mock) await mock.close();
  mock = null;
});

async function world(o: { now?: () => number; opsPerHour?: number; xCallsPerDay?: number; maxLocks?: number } = {}) {
  mock = await startMockX({ apps: [APP, OTHER], users: [['alice', ALICE_ID], ['mallory', MALLORY_ID]] });
  const kv = new MemoryStore();
  const locks = createXLockStore({
    store: kv, x: createXClient({ apiBase: mock.base }), redirectUri: REDIRECT, authorizeUrl: `${mock.base}/i/oauth2/authorize`,
    apps: new Map([['loofta', { clientId: APP.clientId, clientSecret: APP.clientSecret, bearer: APP.bearer }], ['other', { clientId: OTHER.clientId, clientSecret: OTHER.clientSecret, bearer: OTHER.bearer }]]),
    now: o.now, opsPerHour: o.opsPerHour, xCallsPerDay: o.xCallsPerDay, maxLocks: o.maxLocks,
  });
  await locks.load();
  return { kv, locks, mock: mock! };
}

/** the sender's lock put straight to the store; the draft to seal with */
async function put(locks: XLockStore, handle = '@Alice', integrator = 'loofta'): Promise<{ outcome: string; draft: LockDraft }> {
  const draft = newLockDraft(integrator, rng);
  const { outcome } = await locks.apply(encodeLockPut({ draft, owner: ownerOf(draft.lockId), handle }));
  return { outcome, draft };
}

/** what the claiming page and its popup do: a session, a code X gives `handle`, the claim */
async function claimAs(w: { locks: XLockStore; mock: MockX }, view: LockedView, handle: string, o: { verifier?: string; badVerifier?: boolean; ageMs?: number; integrator?: string } = {}) {
  const session = newLockSession(rng);
  const verifier = o.verifier ?? pkceVerifier(rng);
  const code = w.mock.codeFor({ handle, clientId: APP.clientId, redirectUri: REDIRECT, challenge: pkceChallenge(verifier), ageMs: o.ageMs });
  const { outcome, answer } = await w.locks.apply(encodeLockClaim({ integrator: o.integrator ?? view.integrator, lockId: view.lockId, salt: view.salt, session: session.pub, verifier: o.badVerifier ? pkceVerifier(rng) : verifier, code }));
  const a = decodeClaimAnswer(answer);
  expect(a.outcome).toBe(outcome);
  return { outcome, box: a.box, session };
}

describe('the split key and the locked link', () => {
  it('K = K1 xor K2: the locked text gives back the exact claim link with K2, and holds neither K, the amount nor the opening', () => {
    const text = claimLink(5_000_000n);
    const link = decodeClaimLink(text);
    const draft = newLockDraft('loofta', rng);
    const locked = lockClaimLink(text, draft, rng);
    expect(isLockedPayload(locked)).toBe(true);
    const view = readLockedLink(locked)!;
    expect(view.integrator).toBe('loofta');
    expect(toHex(view.lockId)).toBe(toHex(draft.lockId));
    expect(toHex(view.salt)).toBe(toHex(draft.salt));
    expect(toHex(view.k1.map((x, i) => x ^ draft.k2[i]))).toBe(toHex(link.key!));
    expect(unlockClaimLink(view, draft.k2)).toBe(text);
    // what a holder of the short link alone sees: no K, no amount, no opening, no cm, no K2
    const raw = utf8(locked);
    const bytes = Buffer.from(locked.slice(10), 'base64url');
    for (const secret of [link.key!, link.psi, link.r, link.oRef, link.cm, link.rho, draft.k2, u64le(link.v)]) {
      expect(holds(bytes, secret)).toBe(false);
      expect(holds(raw, utf8(toHex(secret)))).toBe(false);
    }
    expect(holds(bytes, link.key!.map((x, i) => x ^ view.k1[i]))).toBe(false);
  });

  it('a wrong K2, a changed byte anywhere or a K2 of another lock opens nothing', () => {
    const text = claimLink();
    const draft = newLockDraft('loofta', rng);
    const locked = lockClaimLink(text, draft, rng);
    const view = readLockedLink(locked)!;
    expect(unlockClaimLink(view, rb(32))).toBeNull();
    expect(unlockClaimLink(view, newLockDraft('loofta', rng).k2)).toBeNull();
    const b = Buffer.from(locked.slice(10), 'base64url');
    for (const at of [1, 40, 60, 100, 140, 170, b.length - 1]) {
      const t = Buffer.from(b);
      t[at] ^= 1;
      const v = readLockedLink(`styx-lock:${t.toString('base64url')}`);
      if (v) expect(unlockClaimLink(v, draft.k2)).toBeNull();
    }
    expect(readLockedLink(`styx-lock:${b.subarray(0, -1).toString('base64url')}`)).toBeNull();
    expect(readLockedLink(text)).toBeNull();
  });

  it('a locked link and a free link: the same blob size, the same put size, the same 63-character short link', () => {
    const wk = shortLinkWalletKey(MS);
    const free = claimLink();
    const locked = lockClaimLink(claimLink(), newLockDraft('loofta', rng), rng);
    const sizes = new Set<number>();
    for (const payload of [shortLinkPayload('claim', free), shortLinkPayload('claim', locked)]) {
      const { s, r } = shortLinkSecrets(wk, payload);
      const blob = sealShortLink(s, payload, rng, r);
      sizes.add(blob.length);
      expect(openShortLink(s, blob)).toBe(payload);
      expect(shortLinkUrl('https://styx.cash', s)).toHaveLength(63);
    }
    expect([...sizes]).toEqual([SHORT_LINK_BLOB_BYTES]);
  });

  it('the session box: K2 opens only with the page\'s session key; filler and another session\'s key open nothing', () => {
    const k2 = rb(32);
    const a = newLockSession(rng);
    const b = newLockSession(rng);
    const box = sealK2(k2, a.pub, rng);
    expect(box).toHaveLength(XLOCK_BOX_BYTES);
    expect(toHex(openK2(box, a.sk)!)).toBe(toHex(k2));
    expect(openK2(box, b.sk)).toBeNull();
    expect(openK2(rb(XLOCK_BOX_BYTES), a.sk)).toBeNull();
    expect(holds(box, k2)).toBe(false);
    expect(pickupIdOf(a.pub)).toMatch(/^[0-9a-f]{32}$/);
    expect(pickupIdOf(a.pub)).not.toBe(pickupIdOf(b.pub));
  });

  it('the authorize URL: X\'s page only (a loopback mock only when allowed), tweet.read and users.read, no offline.access, PKCE S256', () => {
    const app = { clientId: 'abc', redirectUri: REDIRECT, authorizeUrl: 'https://x.com/i/oauth2/authorize' };
    const u = new URL(xAuthorizeUrl(app, { state: 'st', challenge: 'ch' })!);
    expect(u.origin + u.pathname).toBe('https://x.com/i/oauth2/authorize');
    expect(Object.fromEntries(u.searchParams)).toEqual({ response_type: 'code', client_id: 'abc', redirect_uri: REDIRECT, scope: 'tweet.read users.read', state: 'st', code_challenge: 'ch', code_challenge_method: 'S256' });
    expect(u.toString()).not.toMatch(/offline/);
    expect(xAuthorizeUrl({ ...app, authorizeUrl: 'https://evil.example/i/oauth2/authorize' }, { state: 's', challenge: 'c' })).toBeNull();
    expect(xAuthorizeUrl({ ...app, authorizeUrl: 'http://127.0.0.1:9/i/oauth2/authorize' }, { state: 's', challenge: 'c' })).toBeNull();
    expect(xAuthorizeUrl({ ...app, authorizeUrl: 'http://127.0.0.1:9/i/oauth2/authorize' }, { state: 's', challenge: 'c', allowLoopback: true })).not.toBeNull();
    expect(xAuthorizeUrl({ ...app, clientId: 'a&b=c' }, { state: 's', challenge: 'c' })).toBeNull();
  });

  it('handles and bodies: @Alice is looked up as alice; malformed bodies decode to nothing; every body one size', () => {
    expect(normalizeHandle('@Alice_01')).toBe('alice_01');
    for (const bad of ['', '@', 'a b', 'x'.repeat(16), 'al!ce', '@@alice']) expect(normalizeHandle(bad)).toBeNull();
    const draft = newLockDraft('loofta', rng);
    const bodies = [
      encodeLockPut({ draft, owner: ownerOf(draft.lockId), handle: 'alice' }),
      encodeLockCancel({ lockId: draft.lockId, owner: ownerOf(draft.lockId) }),
      encodeLockClaim({ integrator: 'loofta', lockId: draft.lockId, salt: draft.salt, session: rb(32), verifier: pkceVerifier(rng), code: 'c'.repeat(90) }),
    ];
    expect(new Set(bodies.map((b) => b.length))).toEqual(new Set([XLOCK_BODY_BYTES]));
    for (const b of bodies) expect(decodeLockBody(b)).not.toBeNull();
    const t = bodies[0].slice();
    t[t.length - 1] = 1;
    expect(decodeLockBody(t)).toBeNull();
    expect(decodeLockBody(bodies[0].subarray(1))).toBeNull();
    const op9 = bodies[0].slice();
    op9[0] = 9;
    expect(decodeLockBody(op9)).toBeNull();
    expect(() => newLockDraft('Loofta', rng)).toThrow();
  });
});

describe('the lock store and X (mock)', () => {
  it('put: the handle resolved with the integrator\'s app bearer; the record names nobody (no handle, no id, no salt, no sender); an unknown handle stores nothing', async () => {
    const w = await world();
    const { outcome, draft } = await put(w.locks, '@Alice');
    expect(outcome).toBe('stored');
    expect(w.mock.calls.filter((c) => c.path.startsWith('/2/users/by/username/'))).toEqual([{ path: '/2/users/by/username/alice', method: 'GET', auth: 'bearer-app', params: {} }]);
    const rec = (await w.kv.get(toHex(draft.lockId)))!;
    expect(rec).toHaveLength(LOCK_RECORD_BYTES);
    expect([...w.kv.m.keys()]).toEqual([toHex(draft.lockId)]);
    // the exact layout: version | expiry | owner tag | K2 | HMAC(salt, id) | integrator, nothing else
    const owner = ownerOf(draft.lockId);
    expect(toHex(rec.subarray(9, 41))).toBe(toHex(xLockOwnerTag(owner)));
    expect(toHex(rec.subarray(41, 73))).toBe(toHex(draft.k2));
    expect(toHex(rec.subarray(73, 105))).toBe(toHex(xIdTag(draft.salt, ALICE_ID)));
    for (const s of [utf8('alice'), utf8('Alice'), utf8(ALICE_ID), draft.salt, owner, WALLET, MS]) expect(holds(rec, s, 5)).toBe(false);
    // the same sender's two locks share no tag (nothing at rest ties them to one sender)
    const second = await put(w.locks, 'alice');
    const rec2 = (await w.kv.get(toHex(second.draft.lockId)))!;
    expect(holds(rec2, rec.subarray(9, 41))).toBe(false);
    expect(holds(rec2, rec.subarray(73, 105))).toBe(false);
    const unknown = await put(w.locks, '@nobody_here');
    expect(unknown.outcome).toBe('unknown-account');
    expect(w.locks.size()).toBe(2);
  });

  it('a leaked link with no X login gets nothing: no amount in what it opens, a made-up code is refused, the record stays for @alice', async () => {
    const w = await world();
    const text = claimLink(9_000_000n);
    const { draft } = await put(w.locks);
    const view = readLockedLink(lockClaimLink(text, draft, rng))!;
    expect(Object.keys(view).sort()).toEqual(['head', 'integrator', 'k1', 'lockId', 'nonce', 'salt', 'sealed']);
    const session = newLockSession(rng);
    const { outcome, answer } = await w.locks.apply(encodeLockClaim({ integrator: 'loofta', lockId: view.lockId, salt: view.salt, session: session.pub, verifier: pkceVerifier(rng), code: 'made-up-code' }));
    expect(outcome).toBe('x-refused');
    expect(answer).toHaveLength(XLOCK_CLAIM_ANSWER_BYTES);
    expect(answer.subarray(1).every((x) => x === 0)).toBe(true);
    expect(openK2(w.locks.pickup(pickupIdOf(session.pub)), session.sk)).toBeNull();
    expect(w.locks.size()).toBe(1);
    const ok = await claimAs(w, view, 'alice');
    expect(ok.outcome).toBe('released');
  });

  it('the right account: K2 released once, sealed to the page\'s session; the record deleted; the X token revoked; a replay is refused', async () => {
    const w = await world();
    const text = claimLink();
    const { draft } = await put(w.locks);
    const view = readLockedLink(lockClaimLink(text, draft, rng))!;
    const r = await claimAs(w, view, 'alice');
    expect(r.outcome).toBe('released');
    const k2 = openK2(r.box!, r.session.sk)!;
    expect(unlockClaimLink(view, k2)).toBe(text);
    // the page's own pickup gives the same box; another session's pickup gives filler of the same size
    const picked = w.locks.pickup(pickupIdOf(r.session.pub));
    expect(toHex(picked)).toBe(toHex(r.box!));
    const other = w.locks.pickup(pickupIdOf(newLockSession(rng).pub));
    expect(other).toHaveLength(XLOCK_BOX_BYTES);
    expect(toHex(other)).not.toBe(toHex(r.box!));
    expect(w.kv.m.size).toBe(0);
    expect(w.locks.size()).toBe(0);
    expect(w.mock.liveTokens()).toBe(0);
    expect(w.mock.calls.filter((c) => c.path === '/2/oauth2/revoke')).toHaveLength(1);
    // replay: the same account, a new login: nothing left to release
    const again = await claimAs(w, view, 'alice');
    expect(again.outcome).toBe('missing');
    expect(again.box).toBeNull();
  });

  it('a wrong account is refused and the record kept; the right account then claims', async () => {
    const w = await world();
    const { draft } = await put(w.locks);
    const view = readLockedLink(lockClaimLink(claimLink(), draft, rng))!;
    const wrong = await claimAs(w, view, 'mallory');
    expect(wrong.outcome).toBe('wrong-account');
    expect(wrong.box).toBeNull();
    expect(openK2(w.locks.pickup(pickupIdOf(wrong.session.pub)), wrong.session.sk)).toBeNull();
    expect(w.locks.size()).toBe(1);
    expect(w.mock.liveTokens()).toBe(0);
    expect((await claimAs(w, view, 'alice')).outcome).toBe('released');
  });

  it('a recycled handle: @alice renamed, her old handle taken by another account; the new holder is refused, the renamed account claims', async () => {
    const w = await world();
    const { draft } = await put(w.locks, '@alice');
    const view = readLockedLink(lockClaimLink(claimLink(), draft, rng))!;
    w.mock.rename('alice', 'alice_new');
    w.mock.addUser('alice', '1449048327000000099');
    expect((await claimAs(w, view, 'alice')).outcome).toBe('wrong-account');
    expect((await claimAs(w, view, 'alice_new')).outcome).toBe('released');
  });

  it('PKCE and the code: a wrong verifier, a code older than 30 s, or a lock of another integrator releases nothing', async () => {
    const w = await world();
    const { draft } = await put(w.locks);
    const view = readLockedLink(lockClaimLink(claimLink(), draft, rng))!;
    expect((await claimAs(w, view, 'alice', { badVerifier: true })).outcome).toBe('x-refused');
    expect((await claimAs(w, view, 'alice', { ageMs: 31_000 })).outcome).toBe('x-refused');
    expect((await claimAs(w, view, 'alice', { integrator: 'other' })).outcome).toBe('missing');
    expect(w.locks.size()).toBe(1);
    expect((await claimAs(w, view, 'alice')).outcome).toBe('released');
  });

  it('two claims of one lock at the same time: K2 goes out once', async () => {
    const w = await world();
    const { draft } = await put(w.locks);
    const view = readLockedLink(lockClaimLink(claimLink(), draft, rng))!;
    const both = await Promise.all([claimAs(w, view, 'alice'), claimAs(w, view, 'alice')]);
    expect(both.map((b) => b.outcome).sort()).toEqual(['busy', 'released']);
    expect(both.filter((b) => b.box).length).toBe(1);
  });

  it('cancel: only the sender\'s owner token deletes; a claim after it finds nothing', async () => {
    const w = await world();
    const { draft } = await put(w.locks);
    const view = readLockedLink(lockClaimLink(claimLink(), draft, rng))!;
    expect((await w.locks.apply(encodeLockCancel({ lockId: draft.lockId, owner: rb(32) }))).outcome).toBe('taken');
    expect((await w.locks.apply(encodeLockCancel({ lockId: draft.lockId, owner: xLockOwner(xLockWalletKey(rb(32)), draft.lockId) }))).outcome).toBe('taken');
    expect(w.locks.size()).toBe(1);
    expect((await w.locks.apply(encodeLockCancel({ lockId: draft.lockId, owner: ownerOf(draft.lockId) }))).outcome).toBe('deleted');
    expect(w.kv.m.size).toBe(0);
    expect((await w.locks.apply(encodeLockCancel({ lockId: draft.lockId, owner: ownerOf(draft.lockId) }))).outcome).toBe('missing');
    expect((await claimAs(w, view, 'alice')).outcome).toBe('missing');
  });

  it('expiry (9 days): a claim after it finds nothing; the sweep and a restart drop the record', async () => {
    let t = Date.UTC(2026, 9, 17);
    const w = await world({ now: () => t });
    const a = await put(w.locks);
    const b = await put(w.locks);
    const view = readLockedLink(lockClaimLink(claimLink(), a.draft, rng))!;
    expect(XLOCK_TTL_SECONDS).toBe(9 * 86_400);
    t += (XLOCK_TTL_SECONDS - 60) * 1000;
    expect(w.locks.size()).toBe(2);
    t += 61 * 1000;
    expect((await claimAs(w, view, 'alice')).outcome).toBe('missing');
    expect(await w.locks.sweep()).toBe(1);
    expect(w.kv.m.size).toBe(0);
    // a restart over a volume that still holds an expired record drops it at load; a live one is kept
    const kv2 = new MemoryStore();
    const first = world0(kv2, () => Date.UTC(2026, 9, 17));
    await first.load();
    expect((await first.apply(encodeLockPut({ draft: b.draft, owner: ownerOf(b.draft.lockId), handle: 'alice' }))).outcome).toBe('stored');
    expect(await world0(kv2, () => Date.UTC(2026, 9, 25)).load()).toBe(1);
    expect(await world0(kv2, () => Date.UTC(2026, 9, 27)).load()).toBe(0);
    expect(kv2.m.size).toBe(0);
  });

  it('caps: operations per hour, X calls per integrator per day, live locks; no app for an integrator', async () => {
    const w = await world({ opsPerHour: 3, xCallsPerDay: 100, maxLocks: 100 });
    for (let i = 0; i < 3; i++) expect((await put(w.locks)).outcome).toBe('stored');
    expect((await put(w.locks)).outcome).toBe('busy');
    await w.mock.close();
    mock = null;
    const d = await world({ xCallsPerDay: 2 });
    expect((await put(d.locks)).outcome).toBe('stored');
    expect((await put(d.locks)).outcome).toBe('stored');
    expect((await put(d.locks)).outcome).toBe('busy');
    expect((await put(d.locks, 'alice', 'other')).outcome).toBe('stored');
    expect((await put(d.locks, 'alice', 'nobody')).outcome).toBe('no-app');
    await d.mock.close();
    mock = null;
    const f = await world({ maxLocks: 1 });
    expect((await put(f.locks)).outcome).toBe('stored');
    expect((await put(f.locks)).outcome).toBe('full');
    expect((await f.locks.apply(rb(XLOCK_BODY_BYTES))).outcome).toBe('refused');
  });

  it('the X apps come from the environment, per integrator; an id with a missing value is left out', () => {
    const { apps, bad } = xAppsFromEnv({
      P01_V2_X_APPS: 'loofta, demo-shop,broken,Bad',
      P01_V2_X_LOOFTA_CLIENT_ID: 'a', P01_V2_X_LOOFTA_CLIENT_SECRET: 'b', P01_V2_X_LOOFTA_BEARER: 'c',
      P01_V2_X_DEMO_SHOP_CLIENT_ID: 'd', P01_V2_X_DEMO_SHOP_CLIENT_SECRET: 'e', P01_V2_X_DEMO_SHOP_BEARER: 'f',
      P01_V2_X_BROKEN_CLIENT_ID: 'g',
    });
    expect([...apps.keys()]).toEqual(['loofta', 'demo-shop']);
    expect(bad).toEqual(['broken', 'Bad']);
  });

  it('a put and a cancel answer 64 bytes after the submission delay; a claim answers its own fixed size', async () => {
    const w = await world();
    const draft = newLockDraft('loofta', rng);
    const t0 = Date.now();
    const r = await handleXLockPost(w.locks, { method: 'POST', body: encodeLockPut({ draft, owner: ownerOf(draft.lockId), handle: 'alice' }) });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(ACK_DELAY_MS - 5);
    expect(r.body).toHaveLength(ACK_BYTES);
    const c = await handleXLockPost(w.locks, { method: 'POST', body: encodeLockCancel({ lockId: rb(16), owner: rb(32) }) });
    expect(c.body).toHaveLength(ACK_BYTES);
    const k = await handleXLockPost(w.locks, { method: 'POST', body: encodeLockClaim({ integrator: 'loofta', lockId: rb(16), salt: rb(32), session: rb(32), verifier: pkceVerifier(rng), code: 'x' }) });
    expect(k.body).toHaveLength(XLOCK_CLAIM_ANSWER_BYTES);
  });
});

function world0(kv: MemoryStore, now: () => number) {
  return createXLockStore({
    store: kv, x: createXClient({ apiBase: mock!.base }), redirectUri: REDIRECT, now,
    apps: new Map([['loofta', { clientId: APP.clientId, clientSecret: APP.clientSecret, bearer: APP.bearer }]]),
  });
}

describe('over the sealed routes (a worker over sockets, the relay as a recording fetch, X a mock)', () => {
  async function sealedWorld() {
    const w = await world();
    const gw = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
    const linkKv = new MemoryStore();
    const links = createLinkStore({ store: linkKv });
    await links.load();
    const relayer = { submit: async () => rb(64), status: () => ({ state: 'unknown' }) } as unknown as Relayer;
    const pow = createPowGate({ secret: rb(32), baseBits: 6, maxBits: 6 });
    server = createRelayerHttpServer({
      relayer, submitterKey: new Uint8Array(32), gateway: gw, ipMode: 'none', maxBodyBytes: SUBMISSION_BYTES + 4_096, requestTimeoutMs: 5_000,
      headersTimeoutMs: 2_000, maxConnections: 64, pow, links, xlock: w.locks,
      read: { upstream: async () => ({ status: 200, body: '{"jsonrpc":"2.0","id":1,"result":1}' }), guard: createReadGuard(), relayToken: null },
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    const relaySaw: { path: string; req: Uint8Array; res: Uint8Array }[] = [];
    const relay: FetchLike = async (url, init) => {
      const r = await fetch(url, { method: init?.method, body: init?.body ? init.body.slice().buffer : undefined, headers: init?.headers });
      const res = new Uint8Array(await r.arrayBuffer());
      relaySaw.push({ path: new URL(url).pathname, req: init?.body ?? new Uint8Array(0), res });
      return { ok: r.ok, status: r.status, arrayBuffer: async () => res.slice().buffer, json: async () => JSON.parse(Buffer.from(res).toString()) };
    };
    const route = (p: string) => ({ relayUrl: `${base}${p}`, keyConfig: gw.config, pin: keyConfigPin(gw.config), authority: 'styx.test' });
    const solver = async (ch: Parameters<typeof solvePow>[0], b: Uint8Array) => solvePow(ch, b).header;
    const reader = ohttpReader(route('/api/v2/ohttp-read'), relay);
    const client = xLockClient({ post: sealedXLockPoster(route('/api/v2/ohttp'), powFetch(relay, solver)), read: reader });
    const short = shortLinkClient({ origin: 'https://styx.cash', post: sealedLinkPoster(route('/api/v2/ohttp'), powFetch(relay, solver)), read: sealedLinkReader(reader) });
    const submitter = ohttpRelayer(route('/api/v2/ohttp'), powFetch(relay, solver));
    return { ...w, linkKv, base, client, short, relaySaw, submitter, noPow: xLockClient({ post: sealedXLockPoster(route('/api/v2/ohttp'), relay), read: null }) };
  }

  it('send, share, open, sign in, unlock: the relay never sees the handle, the id, K2, the salt, the code, the verifier or the link', async () => {
    const w = await sealedWorld();
    const text = claimLink();
    // the sender, before paying: the lock; after paying: the locked link in a short link
    const made = await w.client.lock({ integrator: 'loofta', handle: '@Alice', owner: ownerOf });
    expect(made.outcome).toBe('stored');
    const locked = w.client.seal(text, made.draft!);
    const secrets = shortLinkSecrets(shortLinkWalletKey(MS), shortLinkPayload('claim', locked));
    const url = await w.short.share({ kind: 'claim', text: locked, secrets });
    expect(url).toHaveLength(63);
    // the receiver's page: opens the short link, sees "locked", reads the app data, opens the popup
    const opened = await w.short.open(secrets.s);
    expect('payload' in opened && opened.payload).toBe(locked);
    const view = readLockedLink((opened as { payload: string }).payload)!;
    const app = (await w.client.app(view.integrator))!;
    expect(app).toEqual({ clientId: APP.clientId, redirectUri: REDIRECT, authorizeUrl: `${w.mock.base}/i/oauth2/authorize` });
    expect(await w.client.app('nobody')).toBeNull();
    // an unknown handle: no draft, so no locked link can be sealed for it
    expect(await w.client.lock({ integrator: 'loofta', handle: '@nobody_here', owner: ownerOf })).toEqual({ outcome: 'unknown-account', draft: null });
    const session = newLockSession(rng);
    const verifier = pkceVerifier(rng);
    const state = toHex(rb(16));
    // the popup: X's authorize page (the mock signs alice in) redirects to styx.cash/x/callback?code&state
    w.mock.loginAs('alice');
    const auth = xAuthorizeUrl(app, { state, challenge: pkceChallenge(verifier), allowLoopback: true })!;
    const res = await fetch(auth, { redirect: 'manual' });
    const back = new URL(res.headers.get('location')!);
    expect(back.origin + back.pathname).toBe(REDIRECT);
    expect(back.searchParams.get('state')).toBe(state);
    const code = back.searchParams.get('code')!;
    const claimed = await w.client.claim({ view, session: session.pub, verifier, code });
    expect(claimed.outcome).toBe('released');
    // the page picks the box up by its session (or takes it from the popup) and unlocks
    const box = (await w.client.pickup(pickupIdOf(session.pub)))!;
    expect(toHex(box)).toBe(toHex(claimed.box!));
    const k2 = openK2(box, session.sk)!;
    expect(unlockClaimLink(view, k2)).toBe(text);
    // a replay through the route: nothing
    w.mock.loginAs('alice');
    const code2 = new URL((await fetch(xAuthorizeUrl(app, { state, challenge: pkceChallenge(verifier), allowLoopback: true })!, { redirect: 'manual' })).headers.get('location')!).searchParams.get('code')!;
    expect((await w.client.claim({ view, session: session.pub, verifier, code: code2 })).outcome).toBe('missing');
    // what the relay saw: sealed bytes only
    const all = concat(...w.relaySaw.flatMap((x) => [x.req, x.res]));
    for (const s of [utf8('alice'), utf8('Alice'), utf8(ALICE_ID), made.draft!.k2, made.draft!.salt, utf8(code), utf8(verifier), utf8(locked.slice(10, 60)), utf8(text.slice(11, 60)), k2, session.pub]) {
      expect(holds(all, s, 5)).toBe(false);
    }
    // a cancel of a claimed lock: missing
    expect(await w.client.cancel({ lockId: made.draft!.lockId, owner: ownerOf(made.draft!.lockId) })).toBe('missing');
  });

  /**
   * The property the inner seal relies on (team lead 2026-10-17, accepting the key from K1 and K2 instead of S and K2):
   * the store holds K2 but not K1; a link holder gets K1 only once S opens the blob, and never gets K2 without the X
   * login; so neither can open the inner seal alone. One test per half.
   */
  async function lockedAndShared(w: Awaited<ReturnType<typeof sealedWorld>>) {
    const text = claimLink();
    const made = await w.client.lock({ integrator: 'loofta', handle: '@alice', owner: ownerOf });
    expect(made.outcome).toBe('stored');
    const locked = w.client.seal(text, made.draft!);
    const secrets = shortLinkSecrets(shortLinkWalletKey(MS), shortLinkPayload('claim', locked));
    expect(await w.short.share({ kind: 'claim', text: locked, secrets })).not.toBeNull();
    return { text, draft: made.draft!, locked, s: secrets.s };
  }

  it('the inner seal, the store\'s half: the worker holds K2 but never K1 nor the sealed inner; K2 without K1 opens nothing', async () => {
    const w = await sealedWorld();
    const { draft, locked, s } = await lockedAndShared(w);
    const view = readLockedLink(locked)!;
    // everything the worker keeps: its lock record and the short link's record
    const kept = concat(...[...w.kv.m.values()], ...[...w.linkKv.m.values()]);
    expect(holds(kept, draft.k2)).toBe(true); // anti-vacuity: the store does hold K2
    for (const x of [view.k1, view.sealed, view.nonce, utf8(locked.slice(10, 90))]) expect(holds(kept, x)).toBe(false);
    // the short link's blob is all the store has of the link, and it does not open without s
    const blob = [...w.linkKv.m.values()].find((r) => r.length > 1_000)!.slice(41);
    expect(openShortLink(rb(32), blob)).toBeNull();
    expect(openShortLink(s, blob)).toBe(locked);
    // even given the sealed inner (as if the blob were opened), K2 with any K1 but the link's own opens nothing
    for (const k1 of [new Uint8Array(32), draft.k2, rb(32), sha256(draft.k2)]) expect(unlockClaimLink({ ...view, k1 }, draft.k2)).toBeNull();
  });

  it('the inner seal, the holder\'s half: s opens the blob to K1, never to K2; K2 comes only through the X login', async () => {
    const w = await sealedWorld();
    const { text, draft, s } = await lockedAndShared(w);
    const opened = await w.short.open(s);
    const payload = (opened as { payload: string }).payload;
    const view = readLockedLink(payload)!;
    // the holder has K1 (K1 xor K2 = the link's key) and nothing of K2
    expect(toHex(view.k1.map((x, i) => x ^ draft.k2[i]))).toBe(toHex(decodeClaimLink(text).key!));
    expect(holds(utf8(payload), utf8(toHex(draft.k2)))).toBe(false);
    expect(holds(new Uint8Array(Buffer.from(payload.slice(10), 'base64url')), draft.k2)).toBe(false);
    // nothing the holder can compute opens the inner: K1, s, the short link's key, zeros, random bytes
    for (const k of [view.k1, s, shortLinkKeys(s).key, new Uint8Array(32), rb(32)]) expect(unlockClaimLink(view, k)).toBeNull();
    // without @alice's login the worker gives nothing: a made-up code is refused, and the session's pickup is filler
    const session = newLockSession(rng);
    expect((await w.client.claim({ view, session: session.pub, verifier: pkceVerifier(rng), code: 'made-up-code' })).outcome).toBe('x-refused');
    expect(openK2((await w.client.pickup(pickupIdOf(session.pub)))!, session.sk)).toBeNull();
    // with it, K2, and then the link
    const verifier = pkceVerifier(rng);
    const code = w.mock.codeFor({ handle: 'alice', clientId: APP.clientId, redirectUri: REDIRECT, challenge: pkceChallenge(verifier) });
    const r = await w.client.claim({ view, session: session.pub, verifier, code });
    expect(r.outcome).toBe('released');
    expect(unlockClaimLink(view, openK2(r.box!, session.sk)!)).toBe(text);
  });

  it('a lock put leaves and comes back at the size of a payment submission and of a short link\'s put; without its proof of work it is refused before the store', async () => {
    const w = await sealedWorld();
    await w.submitter.submit(rb(SUBMISSION_BYTES));
    const sub = w.relaySaw.at(-1)!;
    const made = await w.client.lock({ integrator: 'loofta', handle: 'alice', owner: ownerOf });
    expect(made.outcome).toBe('stored');
    const lockPut = w.relaySaw.at(-1)!;
    await w.short.share({ kind: 'claim', text: w.client.seal(claimLink(), made.draft!), secrets: shortLinkSecrets(shortLinkWalletKey(MS), shortLinkPayload('claim', w.client.seal(claimLink(), made.draft!))) });
    const linkPut = w.relaySaw.at(-1)!;
    expect(lockPut.req.length).toBe(sub.req.length);
    expect(lockPut.res.length).toBe(sub.res.length);
    expect(linkPut.req.length).toBe(sub.req.length);
    expect(linkPut.res.length).toBe(sub.res.length);
    const before = w.locks.size();
    const x = await w.noPow.lock({ integrator: 'loofta', handle: 'alice', owner: ownerOf });
    expect(x.outcome).toBe('error');
    expect(w.locks.size()).toBe(before);
    // the pickup answers one size, found or not
    const s1 = newLockSession(rng);
    await w.client.pickup(pickupIdOf(s1.pub));
    const miss = w.relaySaw.at(-1)!.res.length;
    const v = readLockedLink(w.client.seal(claimLink(), made.draft!))!;
    const vv = pkceVerifier(rng);
    await w.client.claim({ view: v, session: s1.pub, verifier: vv, code: w.mock.codeFor({ handle: 'alice', clientId: APP.clientId, redirectUri: REDIRECT, challenge: pkceChallenge(vv) }) });
    expect(await w.client.pickup(pickupIdOf(s1.pub))).not.toBeNull();
    expect(w.relaySaw.at(-1)!.res.length).toBe(miss);
  });
});
