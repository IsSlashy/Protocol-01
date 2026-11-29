/**
 * The X lock (founder 2026-10-17): "only @alice can claim" a link payment. Browser-safe.
 *
 * A link payment is a bearer link: whoever reads it can claim it (claim.ts). The lock narrows that to one X account.
 * The link's one-time key K is split, K = K1 xor K2: K1 travels in the link's short-link blob (shortLink.ts), K2 sits in
 * the worker's lock store (server/xlock.ts) beside a SALTED hash of the receiver's X user id, never the handle, so a
 * renamed or recycled handle cannot claim. The salt travels in the blob too, so the store at rest names nobody. The
 * amount and the note's opening are sealed again under a key derived from K1 and K2, so a leaked link shows neither the
 * amount nor anything claimable.
 *
 * Why K1 and K2 and not the short link's secret s and K2 (the 2026-10-16 study, xhandle.md section 2): s commits to its
 * payload (verify3 F1, s = SHA-256(label | r | payload)), so a payload sealed under a key from s is circular. K1 sits
 * under s's seal, so the property holds: the worker (K2 and the sealed blob, never s) opens nothing, a holder of s
 * without K2 opens nothing.
 *
 * At claim the receiver signs in with X (OAuth 2.0 PKCE, tweet.read and users.read, no offline.access) through the
 * integrator's X app, the worker checks the salted hash of /2/users/me's id and releases K2 ONCE, sealed to the claiming
 * page's one-time session key (X25519, like the OHTTP layer it rides in), then deletes the record.
 */
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concat, fromHex, toHex, utf8 } from '../../src/felt';
import { base64url, fromBase64url } from './notes';
import { platformCsprng, randomBytes, type Csprng } from '../../src/rng';

export const XLOCK_VERSION = 1;
/** the long text a locked link's short link holds (in place of "styx-claim:...") */
export const XLOCK_PREFIX = 'styx-lock:';
/** the inner path of a lock put, cancel or claim, sealed to the gateway like a submission (transport/xlock.ts) */
export const XLOCK_PATH = '/api/v2/xlock';
/** sealed reads the gateway answers itself (server/handlers.ts): an integrator's public X app data, a released K2 */
export const XLOCK_APP_METHOD = 'styxXApp';
export const XLOCK_PICKUP_METHOD = 'styxXPickup';
/**
 * A lock record lives 9 days from its put: a link payment can be claimed 7 days past its maturity (claim.ts
 * CLAIM_LIFETIME_SLOTS, 1,512,000 slots), which is 8.75 days at 500 ms a slot. Past t_exp the link cannot claim, so a
 * K2 kept longer opens nothing; the sweep removes it.
 */
export const XLOCK_TTL_SECONDS = 9 * 86_400;
/** an integrator id (apps/web lib/embed/integratorList.mjs: lower case, at most 32 characters), zero-padded */
export const INTEGRATOR_BYTES = 32;
export const LOCK_ID_BYTES = 16;
const SALT_BYTES = 32;
const K_BYTES = 32;
const SESSION_BYTES = 32;
const NONCE_BYTES = 24;
const TAG_BYTES = 16;
const MAX_HANDLE = 15;
const MAX_VERIFIER = 128;
const MAX_CODE = 1_024;
/** one body size for every lock op (zeros after the op's fields); the sealed route pads it like a submission anyway */
export const XLOCK_BODY_BYTES = 1_280;
/** the session box: an ephemeral X25519 key, then K2 sealed (XChaCha20-Poly1305) */
export const XLOCK_BOX_BYTES = 32 + K_BYTES + TAG_BYTES;
/** a claim's answer: outcome | box (zeros when nothing is released) | zeros */
export const XLOCK_CLAIM_ANSWER_BYTES = 128;

const ID_RE = /^(?!v\d+$|pair$)[a-z][a-z0-9-]{1,31}$/;
const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
const USER_ID_RE = /^[0-9]{1,20}$/;
const B64U = /^[A-Za-z0-9_-]+$/;

const label = (l: string) => utf8(`P01/v2/x-lock/${l}`);

export type XLockOutcome =
  | 'refused' | 'stored' | 'deleted' | 'released' | 'missing' | 'taken' | 'wrong-account' | 'unknown-account'
  | 'x-refused' | 'full' | 'busy' | 'no-app';
const OUTCOMES: readonly XLockOutcome[] = ['refused', 'stored', 'deleted', 'released', 'missing', 'taken', 'wrong-account', 'unknown-account', 'x-refused', 'full', 'busy', 'no-app'];
export const xLockOutcomeCode = (o: XLockOutcome): number => OUTCOMES.indexOf(o);
export const xLockOutcomeOf = (code: number): XLockOutcome => OUTCOMES[code] ?? 'refused';

/** an integrator id as the frame config has it, else null */
export function integratorIdOk(id: unknown): id is string {
  return typeof id === 'string' && ID_RE.test(id);
}

/** "@Alice" or "alice" to the lookup form ("alice"), else null (X usernames: 1 to 15 of [A-Za-z0-9_]) */
export function normalizeHandle(h: string): string | null {
  const t = h.trim().replace(/^@/, '');
  return HANDLE_RE.test(t) ? t.toLowerCase() : null;
}

/** an X user id as /2/users/me and /2/users/by/username give it (a decimal string) */
export const xUserIdOk = (id: unknown): id is string => typeof id === 'string' && USER_ID_RE.test(id);

/** what the store keeps of the receiver: HMAC(salt, id); the salt is only in the link, so the store names nobody */
export function xIdTag(salt: Uint8Array, userId: string): Uint8Array {
  if (salt.length !== SALT_BYTES || !xUserIdOk(userId)) throw new Error('x lock: id tag');
  return hmac(sha256, salt, concat(label('x-id'), utf8(userId)));
}

/** the wallet's lock key (wallet/core.ts xLockOwner): HKDF of the 24-word secret, its own label */
export function xLockWalletKey(ms: Uint8Array): Uint8Array {
  if (ms.length !== 32) throw new Error('ms: 32 bytes');
  return hkdf(sha256, ms, new Uint8Array(0), label('wallet'), 32);
}

/** the owner token of one lock: only the sender's wallet cancels it, from any of its devices */
export function xLockOwner(walletKey: Uint8Array, lockId: Uint8Array): Uint8Array {
  if (lockId.length !== LOCK_ID_BYTES) throw new Error('x lock: lock id');
  return hmac(sha256, walletKey, concat(label('owner'), lockId));
}

/** what the store keeps of an owner token */
export const xLockOwnerTag = (owner: Uint8Array): Uint8Array => sha256(concat(label('owner-tag'), owner));

function padId(id: string): Uint8Array {
  if (!integratorIdOk(id)) throw new Error('x lock: integrator id');
  const out = new Uint8Array(INTEGRATOR_BYTES);
  out.set(utf8(id));
  return out;
}
function readId(b: Uint8Array): string | null {
  const end = b.indexOf(0);
  const raw = b.subarray(0, end < 0 ? b.length : end);
  if (end >= 0 && b.subarray(end).some((x) => x !== 0)) return null;
  const id = new TextDecoder().decode(raw);
  return integratorIdOk(id) ? id : null;
}
export const integratorBytes = padId;
export const integratorOf = readId;

/** The sender's side of one lock, drawn on its device before it pays: the store gets K2, the salt and the handle. */
export interface LockDraft { integrator: string; lockId: Uint8Array; salt: Uint8Array; k2: Uint8Array }

export function newLockDraft(integrator: string, rng: Csprng): LockDraft {
  padId(integrator);
  return { integrator, lockId: randomBytes(rng, LOCK_ID_BYTES), salt: randomBytes(rng, SALT_BYTES), k2: randomBytes(rng, K_BYTES) };
}

/* ---------------- the locked link (inside the short link's blob) ---------------- */

/** a format-2 claim link (claim.ts): 1 | v 8 | psi 64 | r 64 | oRef 32 | tExp 8 | key 32 | cm 32 | rho 32 */
const LINK_BYTES = 273;
const KEY_AT = 1 + 8 + 64 + 64 + 32 + 8;
/** the claim link without its format byte and its key: the amount and the note's opening */
const INNER_BYTES = LINK_BYTES - 1 - K_BYTES;
const HEAD = 1 + INTEGRATOR_BYTES + LOCK_ID_BYTES + SALT_BYTES + K_BYTES;
/** version | integrator | lock id | salt | K1 | nonce | sealed inner */
export const XLOCK_PAYLOAD_BYTES = HEAD + NONCE_BYTES + INNER_BYTES + TAG_BYTES;

const xor = (a: Uint8Array, b: Uint8Array) => a.map((x, i) => x ^ b[i]);

function innerKey(k1: Uint8Array, k2: Uint8Array, head: Uint8Array): Uint8Array {
  return hkdf(sha256, concat(k1, k2), head.subarray(1 + INTEGRATOR_BYTES, 1 + INTEGRATOR_BYTES + LOCK_ID_BYTES), concat(label('inner'), head.subarray(0, 1 + INTEGRATOR_BYTES)), 32);
}
const innerAad = (head: Uint8Array) => concat(label('inner-aad'), head);

function linkBytes(text: string): Uint8Array {
  if (!text.startsWith('styx-claim:')) throw new Error('x lock: not a claim link');
  const b = fromBase64url(text.slice(11));
  if (b.length !== LINK_BYTES || b[0] !== 2) throw new Error('x lock: claim link');
  return b;
}

/**
 * The text a locked link's short link holds: K1 = K xor K2 and the salt in the clear (for a holder of s), the amount
 * and the note's opening sealed under a key from K1 and K2. The claim link's own key K appears nowhere in it.
 *
 * xlock2-2026-10-18: the same claim link and draft always give the same text, so "Copy the link again" re-seals it
 * from the draft the vault keeps and finds the same short link (its id comes from the text). The nonce is a MAC of the
 * sealed bytes under the inner key (a synthetic nonce): one text per (key, opening), and two attempts of one payment
 * (one K, so one key, but another note) never share a nonce.
 */
export function lockClaimLink(linkText: string, d: LockDraft): string {
  const b = linkBytes(linkText);
  if (d.lockId.length !== LOCK_ID_BYTES || d.salt.length !== SALT_BYTES || d.k2.length !== K_BYTES) throw new Error('x lock: draft');
  const k1 = xor(b.subarray(KEY_AT, KEY_AT + K_BYTES), d.k2);
  const head = concat(Uint8Array.of(XLOCK_VERSION), padId(d.integrator), d.lockId, d.salt, k1);
  const inner = concat(b.subarray(1, KEY_AT), b.subarray(KEY_AT + K_BYTES));
  const key = innerKey(k1, d.k2, head);
  const nonce = hmac(sha256, key, concat(label('nonce'), head, inner)).subarray(0, NONCE_BYTES);
  const sealed = xchacha20poly1305(key, nonce, innerAad(head)).encrypt(inner);
  return `${XLOCK_PREFIX}${base64url(concat(head, nonce, sealed))}`;
}

/** xlock2: a draft as the link payment's vault entry keeps it (hex), so the locked text can be sealed again */
export function lockDraftData(d: LockDraft): { xlI: string; xlL: string; xlS: string; xlK: string } {
  padId(d.integrator);
  if (d.lockId.length !== LOCK_ID_BYTES || d.salt.length !== SALT_BYTES || d.k2.length !== K_BYTES) throw new Error('x lock: draft');
  return { xlI: d.integrator, xlL: toHex(d.lockId), xlS: toHex(d.salt), xlK: toHex(d.k2) };
}

/** the draft a vault entry keeps, or null when the entry holds none (a free link) or a damaged one */
export function lockDraftOf(data: Record<string, string | undefined>): LockDraft | null {
  const { xlI, xlL, xlS, xlK } = data;
  if (!integratorIdOk(xlI) || !/^[0-9a-f]{32}$/.test(xlL ?? '') || !/^[0-9a-f]{64}$/.test(xlS ?? '') || !/^[0-9a-f]{64}$/.test(xlK ?? '')) return null;
  return { integrator: xlI, lockId: fromHex(xlL!), salt: fromHex(xlS!), k2: fromHex(xlK!) };
}

/** What a holder of the short link sees of a locked link: no amount, no key, nothing claimable. */
export interface LockedView { integrator: string; lockId: Uint8Array; salt: Uint8Array; k1: Uint8Array; head: Uint8Array; nonce: Uint8Array; sealed: Uint8Array }

export const isLockedPayload = (payload: string): boolean => payload.startsWith(XLOCK_PREFIX);

export function readLockedLink(payload: string): LockedView | null {
  if (!isLockedPayload(payload)) return null;
  const t = payload.slice(XLOCK_PREFIX.length);
  if (!B64U.test(t)) return null;
  const b = fromBase64url(t);
  if (b.length !== XLOCK_PAYLOAD_BYTES || b[0] !== XLOCK_VERSION || base64url(b) !== t) return null;
  const integrator = readId(b.subarray(1, 1 + INTEGRATOR_BYTES));
  if (!integrator) return null;
  let o = 1 + INTEGRATOR_BYTES;
  const take = (n: number) => { const x = b.slice(o, o + n); o += n; return x; };
  const lockId = take(LOCK_ID_BYTES);
  const salt = take(SALT_BYTES);
  const k1 = take(K_BYTES);
  return { integrator, lockId, salt, k1, head: b.slice(0, HEAD), nonce: take(NONCE_BYTES), sealed: b.slice(o) };
}

/** The claim link ("styx-claim:...") once K2 is released, or null for a wrong K2 or a changed link. */
export function unlockClaimLink(v: LockedView, k2: Uint8Array): string | null {
  if (k2.length !== K_BYTES) return null;
  let inner: Uint8Array;
  try {
    inner = xchacha20poly1305(innerKey(v.k1, k2, v.head), v.nonce, innerAad(v.head)).decrypt(v.sealed);
  } catch {
    return null;
  }
  const at = KEY_AT - 1;
  return `styx-claim:${base64url(concat(Uint8Array.of(2), inner.subarray(0, at), xor(v.k1, k2), inner.subarray(at)))}`;
}

/* ---------------- the claiming page's one-time session ---------------- */

/** The page that holds the link draws it; K2 is released sealed to `pub`, and only `sk` (never sent) opens it. */
export function newLockSession(rng: Csprng = platformCsprng): { sk: Uint8Array; pub: Uint8Array } {
  const sk = randomBytes(rng, SESSION_BYTES);
  return { sk, pub: x25519.getPublicKey(sk) };
}

/** where the worker keeps a released box for the page to pick up (sealed read): 32 hex characters of the session key */
export const pickupIdOf = (pub: Uint8Array): string => toHex(sha256(concat(label('pickup'), pub)).subarray(0, 16));

function boxKey(shared: Uint8Array, epk: Uint8Array, pub: Uint8Array) {
  return hkdf(sha256, shared, concat(epk, pub), label('box'), 32);
}
const ZERO_NONCE = new Uint8Array(NONCE_BYTES);

/** K2 sealed to a session key (the worker's side); a fresh ephemeral key per box, so the zero nonce is never reused */
export function sealK2(k2: Uint8Array, pub: Uint8Array, rng: Csprng): Uint8Array {
  if (k2.length !== K_BYTES || pub.length !== SESSION_BYTES) throw new Error('x lock: box');
  const esk = randomBytes(rng, 32);
  const epk = x25519.getPublicKey(esk);
  const key = boxKey(x25519.getSharedSecret(esk, pub), epk, pub);
  return concat(epk, xchacha20poly1305(key, ZERO_NONCE, label('box-aad')).encrypt(k2));
}

/** K2 from a box, or null (filler, another session's box, a tampered one) */
export function openK2(box: Uint8Array, sk: Uint8Array): Uint8Array | null {
  if (box.length !== XLOCK_BOX_BYTES || sk.length !== SESSION_BYTES) return null;
  try {
    const epk = box.subarray(0, 32);
    const pub = x25519.getPublicKey(sk);
    return xchacha20poly1305(boxKey(x25519.getSharedSecret(sk, epk), epk, pub), ZERO_NONCE, label('box-aad')).decrypt(box.subarray(32));
  } catch {
    return null;
  }
}

/* ---------------- OAuth 2.0 PKCE (the popup) ---------------- */

export const X_SCOPES = 'tweet.read users.read';

/** a PKCE code verifier: 43 base64url characters (RFC 7636: 43 to 128 of the unreserved set) */
export const pkceVerifier = (rng: Csprng = platformCsprng): string => base64url(randomBytes(rng, 32));
export const pkceChallenge = (verifier: string): string => base64url(sha256(utf8(verifier)));

/** The public data of an integrator's X app the popup needs: never its secret. */
export interface XAppInfo { clientId: string; redirectUri: string; authorizeUrl: string }

/**
 * The authorize URL the popup opens. `authorizeUrl` must be X's (https://x.com/ or https://twitter.com/) unless
 * `allowLoopback` (a local build's mock X), so a worker answer cannot send the popup anywhere else.
 */
export function xAuthorizeUrl(app: XAppInfo, o: { state: string; challenge: string; allowLoopback?: boolean }): string | null {
  let u: URL;
  try { u = new URL(app.authorizeUrl); } catch { return null; }
  const x = u.protocol === 'https:' && (u.hostname === 'x.com' || u.hostname === 'twitter.com');
  const loop = !!o.allowLoopback && u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
  if ((!x && !loop) || u.search || u.hash || !/^[A-Za-z0-9_.~-]{1,128}$/.test(app.clientId)) return null;
  const q = new URLSearchParams({
    response_type: 'code', client_id: app.clientId, redirect_uri: app.redirectUri, scope: X_SCOPES, state: o.state,
    code_challenge: o.challenge, code_challenge_method: 'S256',
  });
  return `${u.origin}${u.pathname}?${q.toString()}`;
}

/* ---------------- the sealed bodies ---------------- */

const OP_PUT = 1;
const OP_CANCEL = 2;
const OP_CLAIM = 3;
/**
 * xlock2-2026-10-18: the frame's free link payment sends one sealed lock POST too, at the click, before it pays, as a
 * locked one does: the site that relays them sees the same count of sealed POSTs either way. The worker stores nothing
 * and answers after a delay drawn from its recent lookups (server/xlock.ts).
 */
const OP_DUMMY = 4;

export type XLockBody =
  | { op: 'put'; integrator: string; lockId: Uint8Array; owner: Uint8Array; k2: Uint8Array; salt: Uint8Array; handle: string }
  | { op: 'cancel'; lockId: Uint8Array; owner: Uint8Array }
  | { op: 'claim'; integrator: string; lockId: Uint8Array; salt: Uint8Array; session: Uint8Array; verifier: string; code: string }
  | { op: 'dummy' };

function fixed(parts: Uint8Array[]): Uint8Array {
  const b = concat(...parts);
  if (b.length > XLOCK_BODY_BYTES) throw new Error('x lock: body size');
  const out = new Uint8Array(XLOCK_BODY_BYTES);
  out.set(b);
  return out;
}
function lenText(t: string, max: number, wide = false): Uint8Array {
  const b = utf8(t);
  if (b.length === 0 || b.length > max) throw new Error('x lock: field size');
  const out = new Uint8Array((wide ? 2 : 1) + max);
  if (wide) { out[0] = b.length & 0xff; out[1] = b.length >> 8; out.set(b, 2); } else { out[0] = b.length; out.set(b, 1); }
  return out;
}

export function encodeLockPut(o: { draft: LockDraft; owner: Uint8Array; handle: string }): Uint8Array {
  const h = normalizeHandle(o.handle);
  if (!h) throw new Error('x lock: handle');
  if (o.owner.length !== 32) throw new Error('x lock: owner');
  return fixed([Uint8Array.of(OP_PUT), padId(o.draft.integrator), o.draft.lockId, o.owner, o.draft.k2, o.draft.salt, lenText(h, MAX_HANDLE)]);
}

export function encodeLockCancel(o: { lockId: Uint8Array; owner: Uint8Array }): Uint8Array {
  if (o.lockId.length !== LOCK_ID_BYTES || o.owner.length !== 32) throw new Error('x lock: cancel');
  return fixed([Uint8Array.of(OP_CANCEL), new Uint8Array(INTEGRATOR_BYTES), o.lockId, o.owner]);
}

export function encodeLockClaim(o: { integrator: string; lockId: Uint8Array; salt: Uint8Array; session: Uint8Array; verifier: string; code: string }): Uint8Array {
  if (o.lockId.length !== LOCK_ID_BYTES || o.salt.length !== SALT_BYTES || o.session.length !== SESSION_BYTES) throw new Error('x lock: claim');
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(o.verifier)) throw new Error('x lock: verifier');
  return fixed([Uint8Array.of(OP_CLAIM), padId(o.integrator), o.lockId, o.salt, o.session, lenText(o.verifier, MAX_VERIFIER), lenText(o.code, MAX_CODE, true)]);
}

/** the free send's lock POST: its op and zeros, the size of every other */
export const encodeLockDummy = (): Uint8Array => fixed([Uint8Array.of(OP_DUMMY)]);

export function decodeLockBody(b: Uint8Array): XLockBody | null {
  if (b.length !== XLOCK_BODY_BYTES) return null;
  const op = b[0];
  if (op === OP_DUMMY) return b.subarray(1).every((x) => x === 0) ? { op: 'dummy' } : null;
  let o = 1;
  const take = (n: number) => { const x = b.slice(o, o + n); o += n; return x; };
  const text = (max: number, wide = false): string | null => {
    const n = wide ? b[o] | (b[o + 1] << 8) : b[o];
    const at = o + (wide ? 2 : 1);
    o = at + max;
    if (n === 0 || n > max) return null;
    try { return new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(at, at + n)); } catch { return null; }
  };
  const idBytes = take(INTEGRATOR_BYTES);
  const lockId = take(LOCK_ID_BYTES);
  let out: XLockBody | null = null;
  if (op === OP_PUT) {
    const integrator = readId(idBytes);
    const owner = take(32); const k2 = take(K_BYTES); const salt = take(SALT_BYTES);
    const h = text(MAX_HANDLE);
    const handle = h === null ? null : normalizeHandle(h);
    if (integrator && handle && handle === h) out = { op: 'put', integrator, lockId, owner, k2, salt, handle };
  } else if (op === OP_CANCEL) {
    const owner = take(32);
    if (idBytes.every((x) => x === 0)) out = { op: 'cancel', lockId, owner };
  } else if (op === OP_CLAIM) {
    const integrator = readId(idBytes);
    const salt = take(SALT_BYTES); const session = take(SESSION_BYTES);
    const verifier = text(MAX_VERIFIER);
    const code = text(MAX_CODE, true);
    if (integrator && verifier && /^[A-Za-z0-9._~-]{43,128}$/.test(verifier) && code && /^[\x21-\x7e]+$/.test(code)) {
      out = { op: 'claim', integrator, lockId, salt, session, verifier, code };
    }
  }
  if (!out || b.subarray(o).some((x) => x !== 0)) return null;
  return out;
}

/** the claim's answer: the outcome, and on 'released' the session box */
export function encodeClaimAnswer(outcome: XLockOutcome, box?: Uint8Array): Uint8Array {
  const out = new Uint8Array(XLOCK_CLAIM_ANSWER_BYTES);
  out[0] = xLockOutcomeCode(outcome);
  if (outcome === 'released' && box) out.set(box, 1);
  return out;
}

export function decodeClaimAnswer(b: Uint8Array): { outcome: XLockOutcome; box: Uint8Array | null } {
  if (b.length !== XLOCK_CLAIM_ANSWER_BYTES) return { outcome: 'refused', box: null };
  const outcome = xLockOutcomeOf(b[0]);
  return { outcome, box: outcome === 'released' ? b.slice(1, 1 + XLOCK_BOX_BYTES) : null };
}
