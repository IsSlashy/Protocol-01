/**
 * Wallet-to-relayer messages (SD 8): one padded size per shape, one fixed-size
 * acknowledgment that never reports a verification result. Shared by the
 * wallet (encode) and the relayer (decode); browser-safe.
 */
import { concat } from '../felt.js';
import { PROOF_BYTES_V48, PUBLIC_FELTS, RECORD_BYTES } from '../constants.js';
import type { Csprng } from '../rng.js';

export const SUBMISSION_VERSION = 2;
export type SubmissionMode = 'immediate' | 'discreet';
/** a cover submission (discreet option) is answered exactly like a real one */
export type SubmissionKind = 'real' | 'cover';

const HEAD = 4;
const STATEMENT_BYTES = 8 * PUBLIC_FELTS;
/** version, mode, kind, pad || statement || proof || record_1 || record_2 || recipient || claim signature (64, zero unless PK is not zero) */
export const SUBMISSION_BYTES = HEAD + STATEMENT_BYTES + PROOF_BYTES_V48 + 2 * RECORD_BYTES + 32 + 64;
export const ACK_BYTES = 64;
/** fixed delay before every acknowledgment, real or cover, accepted or refused */
export const ACK_DELAY_MS = 250;

export interface Submission {
  mode: SubmissionMode;
  kind: SubmissionKind;
  statement: Uint8Array;
  proof: Uint8Array;
  records: [Uint8Array, Uint8Array];
  recipient: Uint8Array;
  /** a claim (PK not zero): pk_B's Ed25519 signature over the statement digest; absent (zero) otherwise */
  claimSig?: Uint8Array;
}

export function encodeSubmission(s: Submission): Uint8Array {
  if (s.statement.length !== STATEMENT_BYTES) throw new Error('statement: 320 bytes');
  if (s.proof.length !== PROOF_BYTES_V48) throw new Error(`proof: ${PROOF_BYTES_V48} bytes`);
  if (s.records.some((r) => r.length !== RECORD_BYTES)) throw new Error('record: 1,344 bytes');
  if (s.recipient.length !== 32) throw new Error('recipient: 32 bytes');
  const sig = s.claimSig ?? new Uint8Array(64);
  if (sig.length !== 64) throw new Error('claim signature: 64 bytes');
  const head = Uint8Array.of(SUBMISSION_VERSION, s.mode === 'discreet' ? 1 : 0, s.kind === 'cover' ? 1 : 0, 0);
  const out = concat(head, s.statement, s.proof, s.records[0], s.records[1], s.recipient, sig);
  if (out.length !== SUBMISSION_BYTES) throw new Error('submission size');
  return out;
}

export function decodeSubmission(b: Uint8Array): Submission {
  if (b.length !== SUBMISSION_BYTES) throw new Error('submission size');
  if (b[0] !== SUBMISSION_VERSION) throw new Error('submission version');
  let o = HEAD;
  const take = (n: number) => { const x = b.slice(o, o + n); o += n; return x; };
  const statement = take(STATEMENT_BYTES);
  const proof = take(PROOF_BYTES_V48);
  const r1 = take(RECORD_BYTES);
  const r2 = take(RECORD_BYTES);
  const recipient = take(32);
  const sig = take(64);
  const out: Submission = { mode: b[1] === 1 ? 'discreet' : 'immediate', kind: b[2] === 1 ? 'cover' : 'real', statement, proof, records: [r1, r2], recipient };
  if (sig.some((x) => x !== 0)) out.claimSig = sig;
  return out;
}

/** A cover submission: same size, random content, answered like a real one. */
export function coverSubmission(rng: Csprng): Uint8Array {
  const b = new Uint8Array(SUBMISSION_BYTES);
  rng.fill(b);
  b[0] = SUBMISSION_VERSION; b[1] = 1; b[2] = 1; b[3] = 0;
  return b;
}
