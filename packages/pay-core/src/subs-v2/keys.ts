// Receipt key (SLH-DSA-SHA2-128f), its fingerprint, and the X-Wing sealed envelope opening
// (X-Wing KEM, HKDF-SHA256, AES-256-GCM through WebCrypto).
import { slh_dsa_sha2_128f } from '@noble/post-quantum/slh-dsa.js';
import { XWing } from '@noble/post-quantum/hybrid.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { blake3 } from '@noble/hashes/blake3.js';
import { bytesToHex, concat, randomBytes, sha256, utf8ToBytes } from './codec';

export interface KeyPair {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

export const receiptKeygen = (seed?: Uint8Array): KeyPair => slh_dsa_sha2_128f.keygen(seed);
export const signWith = (sk: Uint8Array, msg: Uint8Array): Uint8Array => slh_dsa_sha2_128f.sign(msg, sk);
export const verifyWith = (pk: Uint8Array, msg: Uint8Array, sig: Uint8Array): boolean => {
  try {
    return slh_dsa_sha2_128f.verify(sig, msg, pk);
  } catch {
    return false;
  }
};

/** SHA-256 of the receipt public key, shown as 16 groups of 4 hex digits */
export function fingerprint(receiptPk: Uint8Array): string {
  const h = bytesToHex(sha256(receiptPk));
  return h.match(/.{4}/g)!.join(' ');
}
export const normFingerprint = (s: string): string => s.toLowerCase().replace(/[^0-9a-f]/g, '');

export const xwingKeygen = (): KeyPair => XWing.keygen();

export const b3hex = (x: Uint8Array): string => bytesToHex(blake3(x));

const SEAL_INFO = utf8ToBytes('P01/v2/env-open');

async function aesKey(ss: Uint8Array, ct: Uint8Array): Promise<CryptoKey> {
  const k = hkdf(sha256, ss, ct.subarray(0, 32), SEAL_INFO, 32);
  return globalThis.crypto.subtle.importKey('raw', k as BufferSource, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/** seal: kem ciphertext (1120 B) || iv (12) || AES-GCM(plaintext) */
export async function seal(serverPk: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
  const { cipherText, sharedSecret } = XWing.encapsulate(serverPk);
  const iv = randomBytes(12);
  const key = await aesKey(sharedSecret, cipherText);
  const ct = new Uint8Array(
    await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, plaintext as BufferSource),
  );
  return concat(cipherText, iv, ct);
}

export async function open(serverSk: Uint8Array, sealed: Uint8Array): Promise<Uint8Array | null> {
  const kemLen = 1120;
  if (sealed.length < kemLen + 12 + 16) return null;
  const kemCt = sealed.subarray(0, kemLen);
  const iv = sealed.subarray(kemLen, kemLen + 12);
  try {
    const ss = XWing.decapsulate(kemCt, serverSk);
    const key = await aesKey(ss, kemCt);
    const pt = await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      key,
      sealed.subarray(kemLen + 12) as BufferSource,
    );
    return new Uint8Array(pt);
  } catch {
    return null;
  }
}
