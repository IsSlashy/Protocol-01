import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { bytesToNumberLE } from '@noble/curves/utils.js';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { parseNoteEncryptionAddress } from '@/lib/privacy/pool/noteCrypto';

/** Validate both public keys before the wallet creates a funded claim. */
export function isRecipientClaimAddress(address: string): boolean {
  if (address.length > 2048) return false;
  try {
    const { x25519Pub, kemPub } = parseNoteEncryptionAddress(address);
    if (address !== 'p01pq:' + btoa(String.fromCharCode(...x25519Pub, ...kemPub))) return false;
    if (bytesToNumberLE(x25519Pub) >= ed25519.Point.Fp.ORDER) return false;
    // The library rejects low-order points. This test scalar never secures a message.
    x25519.getSharedSecret(new Uint8Array(32), x25519Pub);
    // Noble validates the KEM public-key modulus during encapsulation.
    ml_kem768.encapsulate(kemPub).sharedSecret.fill(0);
    return true;
  } catch {
    return false;
  }
}
