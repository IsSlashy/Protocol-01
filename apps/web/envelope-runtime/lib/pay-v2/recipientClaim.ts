import { decryptNote, encryptNote } from '@/lib/privacy/pool/noteCrypto';
import { isRecipientClaimAddress } from '@/envelope-runtime/lib/pay-v2/recipientClaimAddress';
export { isRecipientClaimAddress } from '@/envelope-runtime/lib/pay-v2/recipientClaimAddress';
import { readClaimLink, RECIPIENT_CLAIM_PREFIX as PREFIX } from '@/envelope-runtime/lib/pay-v2/claimLink';
export { isRecipientClaimFragment } from '@/envelope-runtime/lib/pay-v2/claimLink';
const maxFragmentLength = 4096;

/** Only ciphertext is eligible for share, QR and clipboard actions. */
export function isSealedEnvelopeShare(text: string): boolean {
  const prefix = PREFIX + 'p01enc1:';
  // X25519 public key, ML-KEM-768 ciphertext, nonce, tag, and the ASCII format-2 claim.
  const bytes = 32 + 1088 + 24 + 16 + ('styx-claim:'.length + 4 * (273 / 3));
  return text.length === prefix.length + 4 * Math.ceil(bytes / 3) && text.startsWith(prefix)
    && /^[A-Za-z0-9+/]+=$/.test(text.slice(prefix.length));
}

function isSettlementClaim(text: string): boolean {
  return (
    text.length < 512 && /^styx-claim:[A-Za-z0-9_-]+$/.test(text) && readClaimLink(text) !== null
  );
}

/** Pass the returned ciphertext to claimShareUrl. The sender constructed the underlying bearer claim. */
export function sealRecipientClaim(claimText: string, recipientAddress: string): string {
  if (!isSettlementClaim(claimText)) throw new Error('Invalid settlement claim.');
  if (!isRecipientClaimAddress(recipientAddress)) throw new Error('Invalid recipient address.');
  // The validated claim contains only ASCII. Allocate once in the same realm as NaCl.
  const plain = Uint8Array.from(claimText, char => char.charCodeAt(0));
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
