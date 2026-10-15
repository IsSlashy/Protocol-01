/**
 * fix/maturity-display 2026-10-15: the wait the wallet SHOWS for a maturing deposit (display only: no rule, no guard and
 * no send reads it), on the model the speed study measured (reports speedstudy.md section 1 and M-B, speedstudy-after.md
 * sections 2 and 7). A fresh deposit becomes spendable once
 *   1. a checkpoint row holds it: the program allows a row E slots after the previous one, and the crank writes it a few
 *      slots after its deposit is flushed and that slot has come;
 *   2. the mirror window that holds the row is complete: windows are E slots on a fixed grid, served once their last
 *      slot is finalized;
 *   3. the page fetches that window and wakes the send.
 * The 2026-10-15 release showed only step 1 (about 1 min shown for about 3 min on devnet). Browser-safe, pure.
 */

/** the crank writes a row 4 to 16 slots after the program allows it (measured, speedstudy 2026-10-15 M-B) */
export const CRANK_LAG_SLOTS = 10;
/** deposit landed to crank flush: 3.1 s median, p90 4.6 s (speedstudy and speedstudy-after 2026-10-15) */
export const FLUSH_SECONDS = 5;
/** window end to the page's GET of it 5.8 s median, then 1.7 s to "Leaving now" (speedstudy-after 2026-10-15) */
export const WINDOW_TO_READY_SECONDS = 8;
/** a range narrower than this is shown as one figure */
export const RANGE_MIN_SECONDS = 60;

const mod = (x: bigint, m: bigint) => ((x % m) + m) % m;

/**
 * Where the mirror's grid starts (its first slot, epoch e = slots first + eE to first + (e+1)E - 1): every synced
 * window's slots lie inside its epoch, so first is at least hi - (e+1)E + 1 and at most lo - eE for each. The range
 * [lo, hi] it leaves, or null when the windows hold no slot or disagree.
 */
export function gridFirstSlot(windows: readonly { epoch: bigint; lo: bigint; hi: bigint }[], epochSlots: number): { lo: bigint; hi: bigint } | null {
  const E = BigInt(epochSlots);
  if (windows.length === 0 || E <= 0n) return null;
  let lo: bigint | null = null;
  let hi: bigint | null = null;
  for (const w of windows) {
    const a = w.hi - (w.epoch + 1n) * E + 1n;
    const b = w.lo - w.epoch * E;
    if (lo === null || a > lo) lo = a;
    if (hi === null || b < hi) hi = b;
  }
  return lo !== null && hi !== null && lo <= hi ? { lo, hi } : null;
}

export interface MaturityInput {
  /** unix seconds now */
  now: number;
  /** the deposit's block time (unix seconds); 0 when unknown */
  landedAt: number;
  /** the latest synced checkpoint row (it does not hold the deposit), or null */
  checkpoint: { slot: bigint; unixTs: number } | null;
  /** the epochs synced so far (replica.nextEpoch): the windows before it are complete */
  syncedEpochs: bigint;
  epochSlots: number;
  /** the chain's slot time (chain/poolChain.ts observedSlotMs), or the nominal one */
  slotMs: number;
  /** gridFirstSlot of the synced windows */
  grid: { lo: bigint; hi: bigint } | null;
  /** P(8), seconds: a floor from the deposit's own time */
  chainMaturitySeconds: number;
}

/**
 * The seconds left to show, never below the model's latest case, and the earliest case when the two are a minute or
 * more apart (the grid is not known well enough: the screens show a range).
 */
export function maturityShown(i: MaturityInput): { seconds: number; minSeconds?: number } {
  const E = BigInt(i.epochSlots);
  const s = i.slotMs / 1000;
  const anchor = i.checkpoint ?? { slot: 0n, unixTs: i.landedAt || i.now };
  const timeOf = (slot: bigint) => anchor.unixTs + Number(slot - anchor.slot) * s;
  const slotOf = (t: number) => anchor.slot + BigInt(Math.round((t - anchor.unixTs) / s));
  // 1. the row that holds the deposit: E after the last row, not before the deposit's flush, plus the crank's lag;
  // never inside a window already synced (it would be synced: the note would be ready)
  const flushed = slotOf((i.landedAt || i.now) + FLUSH_SECONDS);
  let row = (i.checkpoint && i.checkpoint.slot + E > flushed ? i.checkpoint.slot + E : flushed) + BigInt(CRANK_LAG_SLOTS);
  const narrow = i.checkpoint && i.grid && i.grid.hi - i.grid.lo < E ? i.grid : null;
  if (narrow && narrow.lo + i.syncedEpochs * E > row) row = narrow.lo + i.syncedEpochs * E;
  // 2. the end of the window that holds it: on the grid when it is known, anywhere in the next E slots otherwise
  const endAt = (first: bigint) => row + mod(first - 1n - row, E);
  let early = row;
  let late = row + E - 1n;
  if (narrow) {
    const a = endAt(narrow.lo);
    const b = endAt(narrow.hi);
    if (b - a === narrow.hi - narrow.lo) { early = a; late = b; }
  }
  // 3. the page fetches it and wakes; P(8) is a floor from the deposit
  const floor = (i.landedAt || i.now) + i.chainMaturitySeconds;
  const lateAt = Math.max(timeOf(late) + WINDOW_TO_READY_SECONDS, floor);
  const earlyAt = Math.max(timeOf(early) + WINDOW_TO_READY_SECONDS, floor);
  const seconds = Math.max(0, Math.ceil(lateAt - i.now));
  const minSeconds = Math.max(0, Math.floor(earlyAt - i.now));
  return seconds - minSeconds >= RANGE_MIN_SECONDS ? { seconds, minSeconds } : { seconds };
}
