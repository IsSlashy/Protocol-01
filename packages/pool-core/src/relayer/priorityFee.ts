/**
 * Audit 2026-12-04 (R-1, item 3 of its fix): one guard on every transaction the relayer signs, whatever path built it.
 * R-1 was a path where the sender of a request chose the ComputeBudget instructions of a transaction our key pays for;
 * migrate.ts now refuses that one, and this guard bounds any other such path found later.
 *
 * The priority fee of a transaction is ceil(limit x price / 1,000,000) lamports, charged even when the transaction
 * fails. The relayer builds two ComputeBudget instructions only: SetComputeUnitLimit (tag 2, a u32) and
 * SetComputeUnitPrice (tag 3, a u64 in micro-lamports per CU). Anything else under the ComputeBudget program (the
 * deprecated RequestUnits with its additional fee, a heap frame, a loaded-data limit, a second instruction of a tag,
 * a malformed one) is refused: none of our paths writes it. A transaction with no limit is counted at the runtime's
 * largest limit, an upper bound of its default, and a named limit is counted as given (not clamped), so the guard can
 * only count high.
 *
 * Text ids only, like chain/cuLimits.ts: the web tests' stand-in for web3.js has no ComputeBudgetProgram.
 */
import type { TransactionInstruction } from '@solana/web3.js';
import { BUDGET_PROGRAM_ID } from '../chain/cuLimits';

/** the runtime's largest compute unit limit (MAX_COMPUTE_UNIT_LIMIT); a transaction that names none is counted at it */
export const MAX_TX_CU_LIMIT = 1_400_000n;

export type PriorityFeeRead = { fee: bigint } | { refused: string };

/** the priority fee in lamports these instructions can cost at most, or why they are refused */
export function priorityFeeOf(ixs: readonly TransactionInstruction[]): PriorityFeeRead {
  let limit: bigint | null = null;
  let price: bigint | null = null;
  for (const ix of ixs) {
    if (ix.programId.toBase58() !== BUDGET_PROGRAM_ID) continue;
    const d = new Uint8Array(ix.data);
    const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
    if (d.length === 5 && d[0] === 2) {
      if (limit !== null) return { refused: 'a second compute unit limit' };
      limit = BigInt(v.getUint32(1, true));
    } else if (d.length === 9 && d[0] === 3) {
      if (price !== null) return { refused: 'a second compute unit price' };
      price = v.getBigUint64(1, true);
    } else {
      return { refused: `ComputeBudget instruction ${d.length ? d[0] : 'empty'} of ${d.length} bytes` };
    }
  }
  return { fee: ((limit ?? MAX_TX_CU_LIMIT) * (price ?? 0n) + 999_999n) / 1_000_000n };
}

/** throws, before any signature, when these instructions are refused or can cost more priority fee than `ceiling` */
export function assertPriorityFee(ixs: readonly TransactionInstruction[], ceiling: bigint): void {
  const r = priorityFeeOf(ixs);
  if ('refused' in r) throw new Error(`refused to sign: ${r.refused}`);
  if (r.fee > ceiling) throw new Error(`refused to sign: priority fee ${r.fee} lamports above the ceiling ${ceiling}`);
}
