/**
 * WP10d link checks the wallet runs on its own record before an exit, a claim or a request payment (founder points
 * 54, 58 and 59). Pure, no I/O: the inputs are the wallet's local record and the bulk-synced pool data. Nothing
 * here leaves the device.
 */
import type { PoolDeposit } from './guard';
import { mintedValue, type PoolParams } from './constants';

/* ---------------- self-link (point 54) ---------------- */

export interface SelfLinkInput {
  /** the user's own deposit wallets (every deposit entry's address) */
  depositWallets: readonly string[];
  /** wallets that funded those deposit wallets, read at deposit time from the deposit wallet's own history */
  funders: readonly string[];
}

export interface SelfLink { kind: 'own-deposit-wallet' | 'funder'; address: string }

/** The destination is one of the user's own deposit wallets or a wallet that funded one: a direct link on chain. */
export function selfLinkOf(destination: string, own: SelfLinkInput): SelfLink | null {
  if (own.depositWallets.includes(destination)) return { kind: 'own-deposit-wallet', address: destination };
  if (own.funders.includes(destination)) return { kind: 'funder', address: destination };
  return null;
}

/* ---------------- request time (point 59, warn only) ---------------- */

/** how far before the moment the wallet first saw a request its creation may lie (the requester's clock is unknown) */
export const REQUEST_LOOKBACK_SECONDS = 3_600;

export interface RequestTimeInput {
  /** unix seconds the wallet first saw the request (pasted or opened) */
  requestSeenAt: number;
  now: number;
  amount: bigint;
  params: PoolParams;
  ownDeposits: readonly PoolDeposit[];
  ownAddresses: readonly string[];
  poolDeposits: readonly PoolDeposit[];
  threshold: number;
}

export interface RequestTimeWarning {
  /** own deposits that landed after the request could have been created */
  ownDepositsAfter: number;
  /** other wallets that deposited enough to pay this amount since then */
  othersSince: number;
  threshold: number;
}

/**
 * The requester knows when it made the request. If this payment's money arrived after that (an own deposit after
 * requestSeenAt minus the lookback) and fewer than `threshold` other wallets able to pay the amount deposited since,
 * the requester could link the payment to that deposit by time: warn and offer to wait (no forced delay).
 */
export function requestTimeCheck(i: RequestTimeInput): RequestTimeWarning | null {
  const from = i.requestSeenAt - REQUEST_LOOKBACK_SECONDS;
  const own = new Set([...i.ownAddresses, ...i.ownDeposits.map((d) => d.address)]);
  const after = i.ownDeposits.filter((d) => d.time >= from && d.time <= i.now);
  if (after.length === 0) return null;
  const need = i.amount + i.params.F;
  // others whose minted notes (door minus the deposit fee, as in the guard) could pay it in the same span as the payer (from the request, lookback included, to now)
  const sums = new Map<string, bigint>();
  for (const d of i.poolDeposits) if (d.time >= from && d.time <= i.now && !own.has(d.address)) sums.set(d.address, (sums.get(d.address) ?? 0n) + mintedValue(d.door, i.params.depositFeeBps));
  const othersSince = [...sums.values()].filter((s) => s >= need).length;
  if (othersSince + 1 >= i.threshold) return null;
  return { ownDepositsAfter: after.length, othersSince, threshold: i.threshold };
}

/* ---------------- exit dilution (point 58) ---------------- */

/**
 * The span over which the first standard part of a diluted exit leaves, at a uniform random moment (drawn from the
 * CSPRNG). Measured with the forensic case of test/wp10d.linkChecks.test.ts (2026-10-07, logs/v2f-wp10d): the time
 * attacker who knows the payment time picks the exit wallet at rank 1 in 199 of 300 trials at 1 h (chance 59, 60
 * other users), 141 at 2 h, 113 at 3 h, 95 at 4 h and 56 at 6 h (chance 44): 6 h is the first span measured near
 * chance. The user may still force an exact exit at once, after the warning.
 */
export const EXIT_SPREAD_SECONDS = 6 * 3_600;

/** the standard exit sizes: 1-2-5 times a power of ten, from 0.01 SOL to 5 SOL */
export const STANDARD_EXIT_SIZES: readonly bigint[] = [
  5_000_000_000n, 2_000_000_000n, 1_000_000_000n, 500_000_000n, 200_000_000n, 100_000_000n, 50_000_000n, 20_000_000n, 10_000_000n,
];
export const MAX_EXIT_PIECES = 3;
/** an exit total this close to a received payment, after the pieces' fees, gives that payment away */
export const RECEIVED_MATCH_TOLERANCE = 1_000_000n;

export function isStandardExit(amount: bigint): boolean {
  return STANDARD_EXIT_SIZES.includes(amount);
}

/** the exit total gives a received payment away: total in [r - pieces * F - tolerance, r] */
export function matchesReceived(total: bigint, pieces: number, received: readonly bigint[], F: bigint): bigint | null {
  for (const r of received) if (total <= r && total >= r - BigInt(pieces) * F - RECEIVED_MATCH_TOLERANCE) return r;
  return null;
}

export interface DilutedExit {
  /** standard sizes, largest first; each one is its own exit, sent discreetly at a random time in its window */
  pieces: bigint[];
  /** what stays in the private balance (below the smallest useful piece, or held back to avoid a received amount) */
  kept: bigint;
}

function greedy(budget: bigint): bigint[] {
  const pieces: bigint[] = [];
  let left = budget;
  for (const s of STANDARD_EXIT_SIZES) while (left >= s && pieces.length < MAX_EXIT_PIECES) { pieces.push(s); left -= s; }
  return pieces;
}

/** every multiset of at most MAX_EXIT_PIECES standard sizes, largest first */
function allCombos(): bigint[][] {
  const out: bigint[][] = [];
  const S = STANDARD_EXIT_SIZES;
  for (let i = 0; i < S.length; i++) {
    out.push([S[i]]);
    for (let j = i; j < S.length; j++) {
      out.push([S[i], S[j]]);
      for (let k = j; k < S.length; k++) out.push([S[i], S[j], S[k]]);
    }
  }
  return out;
}
const COMBOS = allCombos();
const sum = (xs: readonly bigint[]) => xs.reduce((a, b) => a + b, 0n);

/** the received payment this withdrawal comes from, when the amount is at least half of it and at most all of it */
export function sourcePayment(amount: bigint, received: readonly bigint[]): bigint | null {
  let best: bigint | null = null;
  for (const r of received) if (amount * 2n >= r && amount <= r && (best === null || r < best)) best = r;
  return best;
}

/**
 * Split a withdrawal of `amount` into at most MAX_EXIT_PIECES standard sizes; each part is its own exit, sent
 * discreetly, and the rest stays private.
 * - When the amount comes from a received payment X (X/2 <= amount <= X), the total is drawn UNIFORMLY among the
 *   distinct totals of the standard combinations in [X/2, min(amount, X - 3F - tolerance)]: a payer who knows X
 *   finds every exit total in that range equally likely (founder point 58).
 * - Otherwise the split is greedy, largest first.
 * In both cases no total and no part may equal a received payment within the fees. Empty when no part fits.
 */
export function dilutedExit(amount: bigint, received: readonly bigint[], F: bigint, rand: () => number = Math.random): DilutedExit {
  const clean = (ps: readonly bigint[]) => matchesReceived(sum(ps), ps.length, received, F) === null && ps.every((x) => matchesReceived(x, 1, received, F) === null);
  const X = sourcePayment(amount, received);
  if (X !== null) {
    const hiBand = X - 3n * F - RECEIVED_MATCH_TOLERANCE - 1n;
    const hi = amount < hiBand ? amount : hiBand;
    const pool = COMBOS.filter((c) => { const t = sum(c); return t * 2n >= X && t <= hi && clean(c); });
    if (pool.length > 0) {
      // uniform over the distinct TOTALS (then over the splits of that total): the total is what a payer can match
      const totals = [...new Set(pool.map((c) => String(sum(c))))];
      const t = totals[Math.min(totals.length - 1, Math.floor(rand() * totals.length))];
      const splits = pool.filter((c) => String(sum(c)) === t);
      const pick = splits[Math.min(splits.length - 1, Math.floor(rand() * splits.length))];
      return { pieces: [...pick], kept: amount - sum(pick) };
    }
  }
  let budget = amount;
  for (;;) {
    const pieces = greedy(budget);
    if (pieces.length === 0) return { pieces, kept: amount };
    const total = sum(pieces);
    if (clean(pieces)) return { pieces, kept: amount - total };
    const hitTotal = matchesReceived(total, pieces.length, received, F);
    const r = hitTotal ?? pieces.map((x) => matchesReceived(x, 1, received, F)).find((v) => v !== null)!;
    const n = hitTotal !== null ? pieces.length : 1;
    const below = r - BigInt(n) * F - RECEIVED_MATCH_TOLERANCE - 1n;
    budget = below < total ? below : total - 1n; // the total strictly drops: this ends
  }
}

export type ExactExitReason = 'not-standard' | 'equals-received';

/** Why an exit of exactly `amount` is matchable (the user may still force it after a clear warning), or null. */
export function exactExitRisk(amount: bigint, received: readonly bigint[], F: bigint): ExactExitReason | null {
  if (matchesReceived(amount, 1, received, F) !== null) return 'equals-received';
  if (!isStandardExit(amount)) return 'not-standard';
  return null;
}
