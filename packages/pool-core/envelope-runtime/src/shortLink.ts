/**
 * Short links (founder 2026-10-16: "the share link to receive is far too long"). Browser-safe.
 *
 * https://<site>/r#<s>: s is 32 bytes (43 base64url characters) and sits after the "#" only, so no request line, log,
 * CDN or chat preview fetcher ever sees it. From s, HKDF-SHA256 with distinct labels gives the storage id (16 bytes)
 * and the key (32 bytes, a 256-bit symmetric key: Grover leaves 128 bits). The worker stores, under the id, the long
 * link's text sealed with XChaCha20-Poly1305 and padded to ONE size (SHORT_LINK_PAYLOAD_BYTES): the measured payloads
 * are 319 bytes (a request), 375 (a claim link) and 1,679 (a Styx address), so two classes would tell an address from
 * the rest, and the read answers one size anyway (server/links.ts).
 *
 * s and the owner token come from the wallet, never from s alone (shortLinkSecrets): a Styx address link is shared in
 * public, and a token any holder of s could derive would let any holder delete it, or overwrite it with their own
 * address. The worker keeps a blob write-once; only the owner token renews, replaces or deletes it. Derived from the
 * 24-word secret and the payload, both are recomputed on any device of the wallet: nothing new is stored or backed up,
 * and a Styx address keeps one short link.
 *
 * s also commits to its payload (verify3-2026-10-16): s = SHA-256(label | r | payload), r from the wallet, sealed in the
 * blob, checked by the opener. Write-once holds only while the record lives: once it expires (an owner who stopped
 * renewing), is deleted (a paid request) or the volume is lost, any holder of a public link could put a blob of its own
 * under the same id, sealed with the same key, and a payer would open the holder's address. Now such a blob opens to
 * nothing: another payload would need a second preimage of s.
 */
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concat, eqBytes, toHex, u32le, utf8 } from '../../src/felt';
import { base64url, fromBase64url } from './notes';
import { randomBytes, type Csprng } from '../../src/rng';

export type ShortLinkKind = 'address' | 'request' | 'claim';

export const SHORT_LINK_PATH = '/r';
export const SHORT_LINK_VERSION = 1;
export const SHORT_LINK_SECRET_BYTES = 32;
export const SHORT_LINK_ID_BYTES = 16;
export const SHORT_LINK_OWNER_BYTES = 32;
/** the one plaintext size: a u16le length, r (shortLinkSecrets), the payload, zeros */
export const SHORT_LINK_PAYLOAD_BYTES = 2_048;
const NONCE_BYTES = 24;
const TAG_BYTES = 16;
/** version | nonce | XChaCha20-Poly1305 of the padded payload */
export const SHORT_LINK_BLOB_BYTES = 1 + NONCE_BYTES + SHORT_LINK_PAYLOAD_BYTES + TAG_BYTES;

/**
 * One lifetime for every link, whatever its kind, so neither a put nor its expiry tells the worker what a link holds
 * (team-lead 2026-10-16): 400 days from the last put of its owner. The wallet renews its Styx address's link and
 * deletes a request's or a claim's once it is done (paid; claimed or taken back); the worker's sweep removes the rest.
 */
export const SHORT_LINK_TTL_SECONDS = 400 * 86_400;

/** the inner path of a put or a delete, sealed to the gateway like a submission (transport/ohttp.ts) */
export const LINK_PATH = '/api/v2/link';
/** the sealed read the gateway answers itself (server/handlers.ts handleOhttpRead), never the RPC */
export const LINK_GET_METHOD = 'styxLinkGet';
/** op | id | owner token | blob: one size for a put and a delete (a delete's blob is zeros) */
export const LINK_BODY_BYTES = 1 + SHORT_LINK_ID_BYTES + SHORT_LINK_OWNER_BYTES + SHORT_LINK_BLOB_BYTES;
const OP_PUT = 1;
const OP_DELETE = 2;

export type LinkOutcome = 'stored' | 'renewed' | 'deleted' | 'missing' | 'taken' | 'full' | 'busy' | 'refused';
const OUTCOMES: readonly LinkOutcome[] = ['refused', 'stored', 'renewed', 'deleted', 'missing', 'taken', 'full', 'busy'];
export const linkOutcomeCode = (o: LinkOutcome): number => OUTCOMES.indexOf(o);
export const linkOutcomeOf = (code: number): LinkOutcome => OUTCOMES[code] ?? 'refused';

const label = (l: string) => utf8(`P01/v2/short-link/${l}`);

/** the wallet's short-link key (wallet/core.ts shortLinkSecrets): HKDF of the 24-word secret (keys.ts hk), its own label */
export function shortLinkWalletKey(ms: Uint8Array): Uint8Array {
  if (ms.length !== 32) throw new Error('ms: 32 bytes');
  return hkdf(sha256, ms, new Uint8Array(0), label('wallet'), 32);
}

/** what s commits to: r (32 bytes, so the split is fixed) and the payload */
const commitment = (r: Uint8Array, p: Uint8Array) => sha256(concat(label('s'), r, p));

/**
 * s, the owner token and r (the opening of s, sealed in the blob) of one payload: the same on every device of the
 * wallet, unrelated without its key. r is no secret from a holder; the owner token is.
 * `counter` (verify3 F16): a Styx address gets a NEW short link, not the old one put again, when its old one may be
 * gone: counter n > 0 keys r and the owner token with n, so the new id cannot be computed from the old public link.
 * Counter 0 is the derivation every link had before (links already shared keep opening).
 */
export function shortLinkSecrets(walletKey: Uint8Array, payload: string, counter = 0): { s: Uint8Array; owner: Uint8Array; r: Uint8Array } {
  if (!Number.isSafeInteger(counter) || counter < 0 || counter > 0xffff_ffff) throw new Error('short link: counter');
  const p = utf8(payload);
  const n = counter === 0 ? new Uint8Array(0) : concat(label('counter'), u32le(counter));
  const r = hmac(sha256, walletKey, concat(label('r'), n, p));
  return { s: commitment(r, p), owner: hmac(sha256, walletKey, concat(label('owner'), n, p)), r };
}

/** the storage id and the key of s (HKDF-SHA256, empty salt, one label each) */
export function shortLinkKeys(s: Uint8Array): { id: Uint8Array; key: Uint8Array } {
  if (s.length !== SHORT_LINK_SECRET_BYTES) throw new Error('short link: 32-byte secret');
  return { id: hkdf(sha256, s, new Uint8Array(0), label('id'), SHORT_LINK_ID_BYTES), key: hkdf(sha256, s, new Uint8Array(0), label('key'), 32) };
}

/** what the worker keeps of an owner token: its SHA-256 */
export const ownerTag = (owner: Uint8Array): Uint8Array => sha256(concat(label('owner-tag'), owner));

const aad = (id: Uint8Array) => concat(label('blob'), Uint8Array.of(SHORT_LINK_VERSION), id);

const R_BYTES = 32;
/** u16le length | r */
const HEAD_BYTES = 2 + R_BYTES;

/** The long link's text sealed under s with r, the opening of s (shortLinkSecrets), padded to the one size. */
export function sealShortLink(s: Uint8Array, payload: string, rng: Csprng, r: Uint8Array): Uint8Array {
  const p = utf8(payload);
  if (p.length === 0 || p.length > SHORT_LINK_PAYLOAD_BYTES - HEAD_BYTES) throw new Error('short link: payload size');
  if (r.length !== R_BYTES) throw new Error('short link: r');
  const { id, key } = shortLinkKeys(s);
  const padded = new Uint8Array(SHORT_LINK_PAYLOAD_BYTES);
  padded[0] = p.length & 0xff;
  padded[1] = p.length >> 8;
  padded.set(r, 2);
  padded.set(p, HEAD_BYTES);
  const nonce = randomBytes(rng, NONCE_BYTES);
  return concat(Uint8Array.of(SHORT_LINK_VERSION), nonce, xchacha20poly1305(key, nonce, aad(id)).encrypt(padded));
}

/**
 * The text a blob holds, or null: another link's blob, a tampered one, a wrong size, a missing link's filler, or a blob
 * whose payload s does not commit to (put by a holder of s under a vanished link's id).
 */
export function openShortLink(s: Uint8Array, blob: Uint8Array): string | null {
  if (blob.length !== SHORT_LINK_BLOB_BYTES || blob[0] !== SHORT_LINK_VERSION) return null;
  const { id, key } = shortLinkKeys(s);
  let padded: Uint8Array;
  try {
    padded = xchacha20poly1305(key, blob.subarray(1, 1 + NONCE_BYTES), aad(id)).decrypt(blob.subarray(1 + NONCE_BYTES));
  } catch {
    return null;
  }
  const n = padded[0] | (padded[1] << 8);
  if (n === 0 || n > SHORT_LINK_PAYLOAD_BYTES - HEAD_BYTES || padded.subarray(HEAD_BYTES + n).some((x) => x !== 0)) return null;
  const p = padded.subarray(HEAD_BYTES, HEAD_BYTES + n);
  if (!eqBytes(commitment(padded.subarray(2, HEAD_BYTES), p), s)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(p);
  } catch {
    return null;
  }
}

/** The text a short link stores for each kind: the fragment the long link carries (lib/pay-v2 payLink, claimLink). */
export function shortLinkPayload(kind: ShortLinkKind, text: string): string {
  return kind === 'claim' ? text : `${kind}=${text}`;
}

const B64U = /^[A-Za-z0-9_-]+$/;

/** Where an opened payload goes: /pay#request=, /pay#address= or /claim#styx-claim:, else null (never routed). */
export function shortLinkRoute(payload: string): { path: '/pay' | '/claim'; hash: string } | null {
  const m = /^(request|address)=(.+)$/.exec(payload);
  if (m) return B64U.test(m[2]) ? { path: '/pay', hash: `#${payload}` } : null;
  const c = /^styx-claim:(.+)$/.exec(payload);
  return c && B64U.test(c[1]) ? { path: '/claim', hash: `#${payload}` } : null;
}

export const shortLinkFragment = (s: Uint8Array): string => base64url(s);
export const shortLinkUrl = (origin: string, s: Uint8Array): string => `${origin}${SHORT_LINK_PATH}#${shortLinkFragment(s)}`;

/** s from "#<s>", "<s>" or a pasted https://<any site>/r#<s>; null for anything else (a canonical 43-character s only). */
export function readShortLink(text: string): Uint8Array | null {
  let t = text.trim();
  if (/^https?:\/\//i.test(t)) {
    let u: URL;
    try { u = new URL(t); } catch { return null; }
    if (!/^\/r\/?$/.test(u.pathname) || u.search) return null;
    t = u.hash;
  }
  t = t.replace(/^#/, '');
  if (!/^[A-Za-z0-9_-]{43}$/.test(t)) return null;
  const s = fromBase64url(t);
  return s.length === SHORT_LINK_SECRET_BYTES && base64url(s) === t ? s : null;
}

export interface LinkBody { op: 'put' | 'delete'; id: Uint8Array; owner: Uint8Array; blob: Uint8Array }

export function encodeLinkPut(o: { s: Uint8Array; owner: Uint8Array; blob: Uint8Array }): Uint8Array {
  if (o.owner.length !== SHORT_LINK_OWNER_BYTES || o.blob.length !== SHORT_LINK_BLOB_BYTES) throw new Error('short link: put shape');
  return concat(Uint8Array.of(OP_PUT), shortLinkKeys(o.s).id, o.owner, o.blob);
}

export function encodeLinkDelete(o: { s: Uint8Array; owner: Uint8Array }): Uint8Array {
  if (o.owner.length !== SHORT_LINK_OWNER_BYTES) throw new Error('short link: delete shape');
  const out = new Uint8Array(LINK_BODY_BYTES);
  out.set(concat(Uint8Array.of(OP_DELETE), shortLinkKeys(o.s).id, o.owner));
  return out;
}

export function decodeLinkBody(b: Uint8Array): LinkBody | null {
  if (b.length !== LINK_BODY_BYTES || (b[0] !== OP_PUT && b[0] !== OP_DELETE)) return null;
  const at = 1 + SHORT_LINK_ID_BYTES + SHORT_LINK_OWNER_BYTES;
  return {
    op: b[0] === OP_PUT ? 'put' : 'delete',
    id: b.slice(1, 1 + SHORT_LINK_ID_BYTES),
    owner: b.slice(1 + SHORT_LINK_ID_BYTES, at),
    blob: b.slice(at),
  };
}

export const linkIdHex = (s: Uint8Array): string => toHex(shortLinkKeys(s).id);
