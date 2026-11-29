/**
 * One VJS flow on chain (wp6-interface 22:50): stage 0 lease or tx A, stage 1
 * the 61 write_chunk, stage 2 the 16 verify_fragment and 4 verify_phase2_part
 * (parallel), stage 3 the aggregation (D12, lane ext4-2: one aggregate_receipts
 * that reads the 20 receipts, writes the aggregate receipt and closes the 20),
 * stage 4 the pool transaction (nullifier-witness stage writes, then vp_vjs
 * naming the aggregate, whose finalize CPI closes or releases the buffer): 84
 * transactions besides the stage writes (profile V61). Every signer here is the relayer's key (or a one-time key
 * never funded from the sender's wallet): the buffer authority or lessee, the
 * phase-2 signer, the aggregation signer and the pool tx submitter sit next to the payment on chain.
 */
import { PublicKey, type TransactionInstruction } from '@solana/web3.js';
import { CHUNKS, FRAGMENTS } from '../constants';
import { bytesToFelts } from '../../../src/felt';
import { PHASE2_PARTS, aggregateOf, aggregateReceipts, chunkBytes, receiptsOf, verifyFragment, verifyPhase2Part, vpStageWrite, vpVjs, writeChunk, type PoolAccounts } from './ix';

export interface FlowInput {
  submitter: PublicKey;
  buffer: PublicKey;
  /** leased buffer: its lease record and the live nonce; per-flow when absent */
  lease?: { record: PublicKey; nonce: bigint; operator?: boolean };
  payload: Uint8Array;
  statement: Uint8Array;
  digest: Uint8Array;
  pa: PoolAccounts;
  g: number;
  recipient: PublicKey;
  /** the nullifier-witness stage payload (chain/nft.ts stagePayload) */
  stage: Uint8Array;
  /** WP10c: the two nullifier reservations of this submitter (chain/operator.ts) */
  reservations?: readonly PublicKey[];
  /** test hook: the stage write size (default STAGE_WRITE_BYTES) */
  stageWriteBytes?: number;
}

export interface FlowPlan {
  chunks: TransactionInstruction[][];
  verify: TransactionInstruction[][];
  /** D12: the one aggregation transaction, after every verify transaction landed */
  aggregate: TransactionInstruction[];
  pool: TransactionInstruction[][];
}

/** max bytes of one vp_stage_write payload (fits a legacy tx with its accounts) */
export const STAGE_WRITE_BYTES = 900;

/** the vp_stage_write transactions of a stage payload, each at its own offset (they may land in any order) */
export function stageWrites(submitter: PublicKey, stage: Uint8Array, bytes = STAGE_WRITE_BYTES): TransactionInstruction[][] {
  const out: TransactionInstruction[][] = [];
  for (let o = 0; o < stage.length; o += bytes) out.push([vpStageWrite(submitter, o, stage.slice(o, o + bytes))]);
  return out;
}

export function planFlow(f: FlowInput): FlowPlan {
  const lr = f.lease?.record;
  // WP10c: an operator buffer's chunks name no lease record (its writer is its authority; a 3,840-byte chunk leaves no room)
  const chunks = Array.from({ length: CHUNKS }, (_, c) => [writeChunk(f.submitter, f.buffer, c, chunkBytes(f.payload, c), f.lease?.operator ? undefined : lr)]);
  const receipts = receiptsOf(f.buffer, f.lease?.nonce);
  const verify: TransactionInstruction[][] = [];
  for (let k = 0; k < FRAGMENTS; k++) verify.push(verifyFragment(f.submitter, f.buffer, receipts[k], f.digest, k, lr));
  const pub = bytesToFelts(f.statement);
  for (let p = 0; p < PHASE2_PARTS; p++) verify.push(verifyPhase2Part(f.submitter, f.buffer, pub, f.submitter, p, lr, f.lease?.nonce));
  const aggregate = [aggregateReceipts(f.submitter, f.buffer, f.lease ? { record: f.lease.record, nonce: f.lease.nonce } : undefined)];
  const pool: TransactionInstruction[][] = [];
  pool.push(...stageWrites(f.submitter, f.stage, f.stageWriteBytes));
  pool.push(vpVjs({ submitter: f.submitter, pa: f.pa, g: f.g, recipient: f.recipient, buffer: f.buffer, rentTo: f.submitter, aggregate: aggregateOf(f.buffer, f.lease?.nonce), leaseRecord: lr, reservations: f.reservations }));
  return { chunks, verify, aggregate, pool };
}
