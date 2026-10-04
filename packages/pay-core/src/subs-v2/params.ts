// Subscription parameters (SPEC-DELTA-SUBSCRIPTIONS 1.2 to 1.9), all configuration with the
// SUBS defaults. Slots are Solana slots at the nominal 400 ms (216,000 a day). The take-back
// margin assumes the five-minute epochs of 2026-09-28 (E = 750 slots, W = 1,500): the latest
// handoff that can still take an envelope back is 1,501 to 2,250 slots before t_due, so
// M_tb = 27,000 only has to exceed 2,250.
export const SLOTS_PER_DAY = 216_000;
export const SLOTS_PER_HOUR = 9_000;

export interface SubsParams {
  /** future envelopes kept ahead (S-Q1) */
  H: number;
  /** take-back margin: an envelope due less than this ahead is no longer "future" */
  M_tb: number;
  /** the creation timing: at most one creation per session unless the next is due within this */
  soonSlots: number;
  /** a missing envelope receipt this long before t_due triggers the take-back */
  receiptDeadline: number;
  /** top-up delay: uniform in [0, D], D = the slack before the next envelope is needed, at least
   *  topUpDelayMax and at most topUpDelayCap. Default 3 days (SUBS 1.4, S9): with creations drawn
   *  ahead over creationSpread the adversarial receiver test passes over 30 simulated years
   *  (log v2f-wp9subs 34); a cap of 30 days was also measured (log 35) */
  topUpDelayMax: number;
  topUpDelayCap: number;
  /** draw window, relative to t_due */
  drawMin: number;
  drawMax: number;
  /** no draw this long after a landing of the same subscription */
  drawQuiet: number;
  /** pool epoch length and window, slots (wp8 pool config) */
  E: number;
  W: number;
  /** control-chain length and skip cap */
  chainN: number;
  skipCap: number;
  newChainBelow: number;
  /** events the merchants see (registration, creation, control, take-back) of two different
   *  subscriptions of one wallet are at least this far apart, due dates included (measured: in
   *  one session they let a merchant pair the two subscriptions) */
  subsSpacing: number;
  /** a creation not due soon waits for a target uniform over this window (0: the SUBS 1.4 rule) */
  creationSpread: number;
  /** an event held back by another subscription's event waits a fresh target uniform over
   *  [subsSpacing, subsSpacing + spacingSpread], bounded by its own deadline */
  spacingSpread: number;
  /** auto-pause after this long without the service, then this long again */
  autoPauseAlert: number;
  /** access-token time to live */
  tokenTtl: number;
}

export const DEFAULT_PARAMS: SubsParams = {
  H: 3,
  M_tb: 27_000,
  soonSlots: 3 * SLOTS_PER_DAY,
  receiptDeadline: SLOTS_PER_DAY,
  topUpDelayMax: 3 * SLOTS_PER_DAY,
  topUpDelayCap: 3 * SLOTS_PER_DAY,
  drawMin: SLOTS_PER_DAY,
  drawMax: 30 * SLOTS_PER_DAY,
  drawQuiet: SLOTS_PER_DAY,
  E: 750,
  W: 1_500,
  chainN: 4_096,
  skipCap: 2,
  newChainBelow: 64,
  subsSpacing: SLOTS_PER_DAY,
  creationSpread: 14 * SLOTS_PER_DAY,
  spacingSpread: 30 * SLOTS_PER_DAY,
  autoPauseAlert: 7 * SLOTS_PER_DAY,
  tokenTtl: SLOTS_PER_HOUR,
};

/** offer defaults */
export const DEFAULT_GRACE = 9_000;
export const DEFAULT_RETENTION = 365 * SLOTS_PER_DAY;
export const NOMINAL_PERIOD = (days: number): number => days * SLOTS_PER_DAY;

/** fee and value floors of the pool (SPEC 5.1; the integration reads the live config) */
export interface PoolParams {
  F: bigint;
  V_min: bigint;
  C_note: bigint;
  E: number;
  W: number;
  a: bigint;
}
