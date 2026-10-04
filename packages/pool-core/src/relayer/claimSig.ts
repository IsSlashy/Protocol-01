/**
 * The relayer's check of a claim before any upload (Node only): when PK is not
 * zero, the submission carries pk_B's Ed25519 signature over the statement
 * digest, the one WP8's pool program verifies through the Ed25519 precompile
 * in the same transaction. A missing or wrong signature never uploads.
 */
import { createPublicKey, verify } from 'node:crypto';
import { pkFromLimbs, decodeStatement } from '../vjs.js';
import type { Submission } from './submission.js';

const ED_SPKI = Buffer.from('302a300506032b6570032100', 'hex');

export function ed25519Verify(pk: Uint8Array, msg: Uint8Array, sig: Uint8Array): boolean {
  try {
    return verify(null, msg, createPublicKey({ key: Buffer.concat([ED_SPKI, Buffer.from(pk)]), format: 'der', type: 'spki' }), sig);
  } catch {
    return false;
  }
}

/** true when the submission is not a claim, or carries a valid signature of its PK over `digest(sub)`. */
export function claimSigOk(sub: Submission, digest: (s: Submission) => Uint8Array): boolean {
  const pkl = decodeStatement(sub.statement).pk;
  if (pkl.every((b) => b === 0)) return !sub.claimSig;
  const pk = pkFromLimbs(pkl);
  if (!pk || !sub.claimSig) return false;
  return ed25519Verify(pk, digest(sub), sub.claimSig);
}
