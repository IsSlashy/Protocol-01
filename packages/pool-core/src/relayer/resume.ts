/**
 * run2 lane relayer, D25 (founder 2026-11-08; lane ext4-2, "There is a way to cover the worst case"): a restarted
 * worker resumes a flow inside its live lease instead of releasing the lease and starting again. After a kill the
 * lease, its bitmap of written chunks, its verified receipts or its aggregate stay on the chain until the lease
 * expires; the resumed flow skips the chunks the bitmap shows, the receipts already verified and the aggregation
 * if it is done. No program or constant change: the same buffer and the same lease nonce finish the flow they started.
 *
 * A lease is one job's when every chunk its bitmap shows holds that job's bytes (the proof starts with its salt and
 * commitments, so two proofs never share a chunk). An empty bitmap names no job: that lease is released, as before.
 * Buffer layout: v2/compact-v2/src/envelope.rs (BUF_CHUNK_BITMAP 40, BUF_PROOF 64; receipt RCPT_STATE 41, 1 = verified).
 */
import { CHUNK_BYTES, CHUNKS } from '../constants';
import { readU64le } from '../felt';
import { chunkBytes } from '../chain/ix';

export const BUF_CHUNK_BITMAP = 40;
export const BUF_PROOF = 64;
export const RCPT_STATE = 41;
/** every chunk written (verifier finalize requires it on a leased buffer: S::CHUNKS_FULL) */
export const CHUNKS_FULL = (1n << BigInt(CHUNKS)) - 1n;
/**
 * A lease with fewer slots than this before its expiry is released and leased again rather than resumed: the
 * precheck headroom (service.ts headroomSlots, default 150: the WP10b devnet flow p99, 54 slots, with a margin of
 * almost 3), so a resumed flow does not run into vp_expire_lease.
 */
export const RESUME_MIN_SLOTS = 150;
/** how long a restarted worker keeps a lease for the job it found in it before releasing it (the job was refused) */
export const RESUME_HOLD_MS = 60_000;

/** the chunk bitmap of an operator buffer's data */
export function writtenChunks(buffer: Uint8Array): bigint {
  return readU64le(buffer, BUF_CHUNK_BITMAP);
}

export const isWritten = (bitmap: bigint, c: number): boolean => ((bitmap >> BigInt(c)) & 1n) === 1n;

/** whether the buffer's written chunks (at least one) are all `payload`'s: the lease holds that job's flow */
export function holdsPayload(buffer: Uint8Array, payload: Uint8Array): boolean {
  const bitmap = writtenChunks(buffer);
  if (bitmap === 0n || bitmap > CHUNKS_FULL) return false;
  for (let c = 0; c < CHUNKS; c++) {
    if (!isWritten(bitmap, c)) continue;
    const want = chunkBytes(payload, c);
    const at = BUF_PROOF + CHUNK_BYTES * c;
    if (buffer.length < at + want.length) return false;
    for (let i = 0; i < want.length; i++) if (buffer[at + i] !== want[i]) return false;
  }
  return true;
}

/** what a resumed flow skips: the chunks written, the receipts verified (trusted only once every chunk is written), the aggregation */
export interface ResumeState { written: bigint; verified: boolean[]; aggregated: boolean }

/** the verified receipts of a lease, from the receipts' data in order (null: no account) */
export function verifiedOf(receipts: readonly (Uint8Array | null)[]): boolean[] {
  return receipts.map((d) => !!d && d.length > RCPT_STATE && d[RCPT_STATE] === 1);
}
