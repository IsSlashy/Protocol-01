import { decryptNote, encryptNote } from '../privacy/pool/noteCrypto';
import { readClaimLink } from './claimLink';

const PREFIX = 'styx-sealed-claim:';
const maxFragmentLength = 4096;

function isSettlementClaim(text: string): boolean {
  return (
    text.length < 512 && /^styx-claim:[A-Za-z0-9_-]+$/.test(text) && readClaimLink(text) !== null
  );
}

/** Recognize the fragment before passing any payment data to a URL shortener or claim parser. */
export function isRecipientClaimFragment(text: string): boolean {
  return text.startsWith(PREFIX);
}

/** Pass the returned ciphertext to claimShareUrl. The sender constructed the underlying bearer claim. */
export function sealRecipientClaim(claimText: string, recipientAddress: string): string {
  if (!isSettlementClaim(claimText)) throw new Error('Invalid settlement claim.');
  const plain = new TextEncoder().encode(claimText);
  try {
    return PREFIX + encryptNote(recipientAddress, plain);
  } finally {
    plain.fill(0);
  }
}

/** Called inside the V1 identity worker. Only return authenticated, recognized claims to the wallet. */
export function openRecipientClaim(fragment: string, seed: Uint8Array): string | null {
  if (fragment.length > maxFragmentLength || !fragment.startsWith(PREFIX + 'p01enc1:')) return null;
  let plain: Uint8Array | undefined;
  try {
    plain = decryptNote(seed, fragment.slice(PREFIX.length));
    const text = new TextDecoder('utf-8', { fatal: true }).decode(plain);
    return isSettlementClaim(text) ? text : null;
  } catch {
    return null;
  } finally {
    plain?.fill(0);
  }
}
