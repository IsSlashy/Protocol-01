/**
 * WP10d link checks the wallet runs on its own record before an exit, a claim or a request payment (founder points
 * 54, 58 and 59). Pure, no I/O: the inputs are the wallet's local record and the bulk-synced pool data. Nothing
 * here leaves the device.
 */
import { crowdGroups, type PoolDeposit } from './guard';
import { GUARD_THRESHOLD, mintedValue, V_EXIT, type PoolParams } from './constants';

/* ---------------- self-link (point 54) ---------------- */

export interface SelfLinkInput {
  /** the user's own deposit wallets (every deposit entry's address) */
  depositWallets: readonly string[];
  /** wallets that funded those deposit wallets, read at deposit time from the deposit wallet's own history */
  funders: readonly string[];
  /** fix3: deposit wallets whose funders could not be read at deposit time (absent: none) */
  fundersUnknown?: readonly string[];
}

export interface SelfLink {
  kind: 'own-deposit-wallet' | 'funder' | 'funders-unknown';
  address: string;
  /** funders-unknown: the deposit wallets whose funders could not be read */
  wallets?: string[];
}

/**
 * The destination is one of the user's own deposit wallets or a wallet that funded one: a direct link on chain.
 * fix3: when the funders of a deposit wallet could not be read, nothing says the destination is not one of them:
 * 'funders-unknown', which the screens state and the user confirms, never a silent pass.
 */
export function selfLinkOf(destination: string, own: SelfLinkInput): SelfLink | null {
  if (own.depositWallets.includes(destination)) return { kind: 'own-deposit-wallet', address: destination };
  if (own.funders.includes(destination)) return { kind: 'funder', address: destination };
  if (own.fundersUnknown?.length) return { kind: 'funders-unknown', address: destination, wallets: [...own.fundersUnknown] };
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
  /** fixed envelopes: the face of the one note the payment spends; only deposits of that face count (GuardInput.face) */
  face?: bigint;
}

export interface RequestTimeWarning {
  /** own deposits that landed after the request could have been created */
  ownDepositsAfter: number;
  /** other wallets that deposited enough to pay this amount since then (fix 6: wallets linked by a first funder count once) */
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
  // privacy-2026-11 fix 6 (P9): counted as the guard counts, one per group of wallets linked by a first funder
  const groups = crowdGroups(i.poolDeposits, own);
  const after = i.ownDeposits.filter((d) => d.time >= from && d.time <= i.now && (i.face === undefined || d.door === i.face));
  if (after.length === 0) return null;
  const need = i.amount + i.params.F;
  // others whose minted notes (door minus the deposit fee, as in the guard) could pay it in the same span as the payer (from the request, lookback included, to now)
  const sums = new Map<string, bigint>();
  for (const d of i.poolDeposits) if (d.time >= from && d.time <= i.now && !groups.own(d.address)) sums.set(d.address, (sums.get(d.address) ?? 0n) + (d.noteValue ?? mintedValue(d.door, i.params.depositFeeBps)));
  const othersSince = i.face !== undefined
    ? new Set(i.poolDeposits.filter((d) => d.time >= from && d.time <= i.now && !groups.own(d.address) && d.door === i.face).map((d) => groups.key(d.address))).size
    : new Set([...sums].filter(([, s]) => s >= need).map(([a]) => groups.key(a))).size;
  // WP10e point 64: the guard's threshold, a constant of the core
  if (othersSince + 1 >= GUARD_THRESHOLD) return null;
  return { ownDepositsAfter: after.length, othersSince, threshold: GUARD_THRESHOLD };
}

/* ---------------- exit dilution (point 58) ---------------- */

/**
 * The span over which the first standard part of a diluted exit leaves, at a uniform random moment (drawn from the
 * CSPRNG). A constant of the core, the same for everyone (founder point 64: no privacy setting). Founder point 65
 * (2026-10-07): 2 h, chosen against the measured trade-off. Measured with the forensic case of
 * test/wp10d.linkChecks.test.ts (2026-10-07, logs/v2f-wp10d): the time attacker who knows the payment time picks the
 * exit wallet at rank 1 in 199 of 300 trials at 1 h (chance 59, 60 other users), 141 at 2 h, 113 at 3 h, 95 at 4 h
 * and 56 at 6 h (chance 44). At 2 h it beats chance; WP10e re-measures it (logs/v2f-wp10e). The user may still
 * force an exact exit at once, after the warning.
 */
export const EXIT_SPREAD_SECONDS = 2 * 3_600;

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

/* ---------------- the shifted exit (WP10e item 4, founder point 66) ---------------- */

/** exits are exact on the 0.0001 SOL grid (D-V7) */
export const EXIT_GRID = 100_000n;
/** the largest single exit part: the note cap (D-V6, 10 SOL) */
export const EXIT_PART_CAP = 10_000_000_000n;
/**
 * The shift range, in basis points of the asked amount: a constant of the core, the same for everyone (point 64).
 * Chosen by measurement (test/wp10e.exitShift.test.ts, logs/v2f-wp10e-repair/r08-measure.log, 2026-10-07; 300
 * trials, 2 h window, half of the users holding another received payment): no range measured (10 to 300 percent)
 * brings the payer to chance at 60 other users. At 100 percent: a1 rank 1 in 17 of 300 (chance 12), a2 in 22 (12);
 * the strongest attacker, a3 (amount range plus time window, uniform pick), expects 38.1 hits for a blind chance of
 * 8.2 at 60 users and 12.0 for 2.5 at 200 users. 150 to 300 percent only gain a little (a3 36.2 to 32.1 at 60 users)
 * for a much wider withdrawal. Control (WP10d standard parts): a1 86, a2 141, a3 149.8. A founder trade-off.
 */
export const EXIT_SHIFT_BPS = 10_000;

export interface ShiftedExit extends DilutedExit {
  /** what reaches the exit wallet in all (the sum of the parts) */
  total: bigint;
  /** what the exit takes from the rest of the private balance (upward shift), 0 when it shifts down */
  topUp: bigint;
}

function partsOf(total: bigint): number {
  return Number((total + EXIT_PART_CAP - 1n) / EXIT_PART_CAP) || 1;
}

/**
 * near-equal parts on the grid, each at most the note cap, largest first, adding up to `total` exactly: the remainder
 * (under n grid steps) goes one grid step to each of the first parts, never all on the first one (which could pass the
 * cap: 29.9999 SOL in 3 parts once put 10.0001 SOL in the first)
 */
function splitParts(total: bigint): bigint[] {
  const n = BigInt(partsOf(total));
  const base = ((total / n) / EXIT_GRID) * EXIT_GRID;
  const parts = Array.from({ length: Number(n) }, () => base);
  let rem = total - base * n;
  for (let k = 0; rem > 0n; k = (k + 1) % parts.length) { const step = rem < EXIT_GRID ? rem : EXIT_GRID; parts[k] += step; rem -= step; }
  return parts;
}

/**
 * The default exit (founder point 66): withdraw about `amount`, never a total that matches one received payment within
 * the fees. The total is drawn UNIFORMLY on the 0.0001 SOL grid in [amount - R, amount + min(R, headroom)] with
 * R = amount * bps / 10,000; the headroom is what the rest of the private balance (`spendable`, ready notes) can add
 * after the parts' fees, so an upward shift mixes in the payee's other received payments, and a downward shift keeps
 * the difference private for a later exit. Totals inside [r - parts*F - tolerance, r + tolerance] of any received
 * payment r are redrawn. Empty pieces when no total fits (the user keeps it private, or exits exactly after the
 * warning). `bps` is fixed by the core (EXIT_SHIFT_BPS); the parameterised form exists for the measurement only.
 */
export interface PriorExits { total: bigint; parts: number }

export function shiftedExitWith(bps: number, amount: bigint, received: readonly bigint[], spendable: bigint, F: bigint, rand: () => number = Math.random, prior: PriorExits = { total: 0n, parts: 0 }, minExit: bigint = V_EXIT): ShiftedExit {
  const none: ShiftedExit = { pieces: [], kept: amount, total: 0n, topUp: 0n };
  if (amount <= 0n) return none;
  const span = (amount * BigInt(bps)) / 10_000n;
  // never below the smallest exit the router accepts (V_exit): a smaller part would be refused at send time
  const lo = amount - span < minExit ? minExit : amount - span;
  // the largest total the balance pays with its parts' fees
  let tMax = spendable - BigInt(partsOf(spendable)) * F;
  if (tMax > 0n && partsOf(tMax) < partsOf(spendable)) tMax = spendable - BigInt(partsOf(tMax)) * F;
  const hi = amount + span < tMax ? amount + span : tMax;
  const loG = ((lo + EXIT_GRID - 1n) / EXIT_GRID) * EXIT_GRID;
  const hiG = (hi / EXIT_GRID) * EXIT_GRID;
  if (hiG < loG) return none;
  const steps = Number((hiG - loG) / EXIT_GRID) + 1;
  for (let k = 0; k < 256; k++) {
    const t = loG + BigInt(Math.min(steps - 1, Math.floor(rand() * steps))) * EXIT_GRID;
    // the payer sums what reaches one wallet: the running total there (earlier exits included) must not match either
    const run = prior.total + t;
    if (matchesReceived(run, prior.parts + partsOf(t), received, F) !== null) continue;
    if (received.some((r) => run > r && run <= r + RECEIVED_MATCH_TOLERANCE)) continue;
    if (partsOf(t) > 1 && splitParts(t).some((x) => matchesReceived(x, 1, received, F) !== null)) continue;
    // and each running total there part after part (earlier exits included): the payer sees every part land
    if (partsOf(t) > 1 && splitParts(t).slice(0, -1).some((_, k, ps) => {
      const acc = prior.total + ps.slice(0, k + 1).reduce((a, x) => a + x, 0n);
      return matchesReceived(acc, prior.parts + k + 1, received, F) !== null || received.some((r) => acc > r && acc <= r + RECEIVED_MATCH_TOLERANCE);
    })) continue;
    if (t + BigInt(partsOf(t)) * F > spendable) continue;
    return { pieces: splitParts(t), kept: t < amount ? amount - t : 0n, total: t, topUp: t > amount ? t - amount : 0n };
  }
  return none;
}

/** the default exit with the core's range (EXIT_SHIFT_BPS) */
export function shiftedExit(amount: bigint, received: readonly bigint[], spendable: bigint, F: bigint, rand: () => number = Math.random, prior?: PriorExits, minExit?: bigint): ShiftedExit {
  return shiftedExitWith(EXIT_SHIFT_BPS, amount, received, spendable, F, rand, prior, minExit);
}

export type ExactExitReason = 'not-standard' | 'equals-received';

/**
 * Why an exit of exactly `amount` is matchable (the user may still force it after a clear warning), or null. `prior`:
 * what this wallet already sent to the same exit wallet (WP10e: the payer sums by destination).
 */
export function exactExitRisk(amount: bigint, received: readonly bigint[], F: bigint, prior: PriorExits = { total: 0n, parts: 0 }): ExactExitReason | null {
  if (matchesReceived(amount, 1, received, F) !== null) return 'equals-received';
  if (prior.parts > 0 && matchesReceived(prior.total + amount, prior.parts + 1, received, F) !== null) return 'equals-received';
  if (!isStandardExit(amount)) return 'not-standard';
  return null;
}
