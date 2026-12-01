/**
 * Static X-Wing addresses (SD 4.1 key tree, 4.3 record row "Static address
 * (advanced)"): address d carries (d, o_d, xw_d public key), o_d =
 * S_258(nk || d || beta_d). A payment to it is an ordinary okind 0 note whose
 * psi and r the payer draws fresh per attempt; its record carries
 * tag = SHA3-256("P01/v2/tag" || ss || nf_1 || u8(j))[0..16], ss the X-Wing
 * combined secret, and the payload (version 1, v 8, d 4, psi 64, r 64,
 * memo 51) under k = HKDF-SHA256(ss, salt = pool account, "P01/v2/rec" ||
 * cm_j || u8(j)). The words alone detect it (xw_d derives from ms); spending
 * needs beta_d from a backup in everlasting mode (M19 (iii)).
 */
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js';
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { sha3_256 } from '@noble/hashes/sha3.js';
import { concat, u32le, u64le, utf8 } from '../../src/felt';
import { xwingSeed } from './keys';
import { base64url, fromBase64url } from './notes';
import { randomBytes, type Csprng } from '../../src/rng';
import { BODY_BYTES, KEM_BYTES, TAG_BYTES } from './records';
import { RECORD_BYTES } from './constants';

/**
 * The version byte this runtime writes (review F7, 2026-11-30): 2 names the fixed-envelope pool. The classic wallet
 * reads version 1 only, so it refuses an envelope address instead of paying it into the classic pool, which this
 * wallet never scans. Version 1 is the byte both runtimes wrote before: still read here, so an envelope address
 * shared before 2026-11-30 stays payable (it cannot be told from a classic one).
 */
export const STATIC_VERSION = 2;
export const LEGACY_STATIC_VERSION = 1;
export const STATIC_PK_BYTES = 1_216;
/** version 1, d 4, o_d 32, X-Wing public key 1,216 */
export const STATIC_RAW_BYTES = 1 + 4 + 32 + STATIC_PK_BYTES;
const PAYLOAD_BYTES = 1 + 8 + 4 + 64 + 64 + 51;

export interface StaticAddress { d: number; o: Uint8Array; pk: Uint8Array }

export function staticKeys(ms: Uint8Array, d: number): { pk: Uint8Array; sk: Uint8Array } {
  const k = ml_kem768_x25519.keygen(xwingSeed(ms, d));
  return { pk: k.publicKey, sk: k.secretKey };
}

export function encodeStatic(a: StaticAddress): string {
  const raw = concat(Uint8Array.of(STATIC_VERSION), u32le(a.d), a.o, a.pk);
  if (raw.length !== STATIC_RAW_BYTES) throw new Error('static address: 1,253 bytes');
  return base64url(raw);
}

export function decodeStatic(text: string): StaticAddress {
  const raw = fromBase64url(text.trim());
  if (raw.length !== STATIC_RAW_BYTES || (raw[0] !== STATIC_VERSION && raw[0] !== LEGACY_STATIC_VERSION)) throw new Error('not a Styx static address');
  return { d: new DataView(raw.buffer, raw.byteOffset).getUint32(1, true), o: raw.slice(5, 37), pk: raw.slice(37) };
}

const tagOf = (ss: Uint8Array, nf1: Uint8Array, j: number) => sha3_256(concat(utf8('P01/v2/tag'), ss, nf1, Uint8Array.of(j))).slice(0, TAG_BYTES);
const keyOf = (ss: Uint8Array, pool: Uint8Array, cm: Uint8Array, j: number) => hkdf(sha256, ss, pool, concat(utf8('P01/v2/rec'), cm, Uint8Array.of(j)), 32);
// one key per (ss, cm_j, j): a fixed nonce is never reused under one key
const NONCE = new Uint8Array(12);

export function buildStaticRecord(
  a: StaticAddress, o: { nf1: Uint8Array; j: number; cm: Uint8Array; pool: Uint8Array; v: bigint; psi: Uint8Array; r: Uint8Array }, rng: Csprng,
): Uint8Array {
  if (o.psi.length !== 64 || o.r.length !== 64) throw new Error('static record: psi and r are 64 bytes');
  const { cipherText, sharedSecret } = ml_kem768_x25519.encapsulate(a.pk, randomBytes(rng, 64));
  if (cipherText.length !== KEM_BYTES) throw new Error('X-Wing ciphertext size');
  const payload = concat(Uint8Array.of(1), u64le(o.v), u32le(a.d), o.psi, o.r, new Uint8Array(51));
  const body = chacha20poly1305(keyOf(sharedSecret, o.pool, o.cm, o.j), NONCE).encrypt(payload);
  if (body.length !== BODY_BYTES || payload.length !== PAYLOAD_BYTES) throw new Error('static record body size');
  const rec = concat(tagOf(sharedSecret, o.nf1, o.j), cipherText, body);
  if (rec.length !== RECORD_BYTES) throw new Error('record size');
  return rec;
}

/** Payee side: open record j of a landed VJS with the secret key of address d; null when it is not for it. */
export function openStaticRecord(
  rec: Uint8Array, sk: Uint8Array, o: { nf1: Uint8Array; j: number; cm: Uint8Array; pool: Uint8Array },
): { v: bigint; d: number; psi: Uint8Array; r: Uint8Array } | null {
  if (rec.length !== RECORD_BYTES) return null;
  // A record is chain data that anyone writes. One whose X25519 part is a low-order point (all zero is enough) makes the
  // decapsulation throw: it is not for this address, and it never stops a scan (v1-code finding, 2026-11-30)
  let ss: Uint8Array;
  try { ss = ml_kem768_x25519.decapsulate(rec.subarray(TAG_BYTES, TAG_BYTES + KEM_BYTES), sk); } catch { return null; }
  const t = tagOf(ss, o.nf1, o.j);
  for (let k = 0; k < TAG_BYTES; k++) if (t[k] !== rec[k]) return null;
  let p: Uint8Array;
  try { p = chacha20poly1305(keyOf(ss, o.pool, o.cm, o.j), NONCE).decrypt(rec.subarray(TAG_BYTES + KEM_BYTES)); } catch { return null; }
  if (p[0] !== 1) return null;
  const dv = new DataView(p.buffer, p.byteOffset);
  return { v: dv.getBigUint64(1, true), d: dv.getUint32(9, true), psi: p.slice(13, 77), r: p.slice(77, 141) };
}
