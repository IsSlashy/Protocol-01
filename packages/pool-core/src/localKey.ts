/**
 * The local key of the plug-and-play private balance (easy.ts), on its own so an app can derive it without loading the
 * wallet core. It only seals the device's copy of the master secret; it is never a protocol secret, and the 24 words
 * do not depend on it (SPEC-DELTA 4.1). Founder decision 80 (2026-10-07): its own signature over its own message,
 * separate from any other signature the app asks for.
 */
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8 } from './felt';

/**
 * The fixed, human-readable message the connected wallet signs once per session for the local key (decision 80): it
 * says what signing it does, and that it moves no funds.
 */
export function unlockMessage(o: { domain: string; address: string }): string {
  return [
    'Styx: open your private balance',
    '',
    'Signing this message makes the key that opens your private balance on this device. That balance is kept encrypted in this browser, and only this signature opens it.',
    '',
    'Signing sends no transaction, moves no funds and costs nothing.',
    '',
    `Only sign this on ${o.domain}.`,
    '',
    `Domain: ${o.domain}`,
    `Wallet: ${o.address}`,
    'Version: 1',
  ].join('\n');
}

/**
 * The local key from a deterministic Ed25519 signature of a fixed message: HKDF-SHA256 with its own label and the
 * wallet address. Use a signature only this domain asks for (unlockMessage, or the app's own derivation message).
 */
export function localKeyFromSignature(signature: Uint8Array, address: string): Uint8Array {
  if (signature.length < 64) throw new Error('local key: a 64-byte signature');
  return hkdf(sha256, signature, utf8('P01/v2/local-key'), utf8(address), 32);
}
