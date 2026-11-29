import { decryptNote, encryptNote } from '../privacy/pool/noteCrypto';
import { isRecipientClaimAddress } from './recipientClaimAddress';
export { isRecipientClaimAddress } from './recipientClaimAddress';
import { readClaimLink, RECIPIENT_CLAIM_PREFIX as PREFIX } from './claimLink';
export { isRecipientClaimFragment } from './claimLink';
const maxFragmentLength = 4096;

function isSettlementClaim(text: string): boolean {
  return (
    text.length < 512 && /^styx-claim:[A-Za-z0-9_-]+$/.test(text) && readClaimLink(text) !== null
  );
}

/** Pass the returned ciphertext to claimShareUrl. The sender constructed the underlying bearer claim. */
export function sealRecipientClaim(claimText: string, recipientAddress: string): string {
  if (!isSettlementClaim(claimText)) throw new Error('Invalid settlement claim.');
  if (!isRecipientClaimAddress(recipientAddress)) throw new Error('Invalid recipient address.');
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
