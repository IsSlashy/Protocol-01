/**
 * privacy-2026-11 fix 10: the least a link payment carries, and what its claim credits.
 *
 * A link payment is a claim note. Its claim (the holder's, rb 0) and its take-back (the payer's, rb 1) are each a
 * merge of that one note (vjs.ts planVjs, payee 'merge'): the pool transaction pays the fee F and keeps the rest,
 * v - F, as a note of the claimer only when it is at least V_min; under V_min the rest is abandoned to the vault
 * through delta (SD 9, "change below V_min"). A link of v < V_min + F therefore credits nothing to whoever claims it,
 * and the fee and the rest are lost.
 *
 * So the core refuses to make a link below linkMinimum, and refuses to claim or take back a link whose merge would
 * credit nothing (mergeCredit 0): nothing is proved or sent, the note stays where it is.
 *
 * This module imports nothing but the constants, so a page that shows a link (the /claim page) can read it without the
 * rest of the core.
 */
import { EXIT_GRID, F, V_EXIT, V_MIN, type PoolParams } from './constants';

/** what the merge of one note of value `v` credits: v - F when that is at least V_min, else 0 (abandoned or unpaid) */
export function mergeCredit(v: bigint, p: Pick<PoolParams, 'F' | 'V_min'>): bigint {
  return v - p.F >= p.V_min ? v - p.F : 0n;
}

/**
 * The least a link payment carries: its claim must credit a note (at least V_min after F), and that note must be able
 * to leave by itself as one exit (at least V_exit after F again); rounded up to the exit grid. At launch V_min equals
 * V_exit + F (2,250,000 = 1,600,000 + 650,000 lamports), so the floor is V_min + F = 2,900,000 lamports (0.0029 SOL).
 */
export function linkMinimum(p: Pick<PoolParams, 'F' | 'V_min' | 'V_exit'>): bigint {
  const credit = p.V_min > p.V_exit + p.F ? p.V_min : p.V_exit + p.F;
  const m = credit + p.F;
  return ((m + EXIT_GRID - 1n) / EXIT_GRID) * EXIT_GRID;
}

/** the launch values (constants.ts DEFAULT_POOL_PARAMS), for a page with no pool config read; /app reads the pool's */
export const LAUNCH_FLOORS: Pick<PoolParams, 'F' | 'V_min' | 'V_exit'> = { F, V_min: V_MIN, V_exit: V_EXIT };
