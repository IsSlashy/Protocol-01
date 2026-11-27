/**
 * The wallet guard (principal goal (b), SPEC-DELTA 9 exit-guard row, D-V12).
 *
 * Hard rule, every send, the v1 path included: before a payment the wallet
 * computes what the receiver could link from the amount and the exact second it
 * will see, against every combination of the sender's own recent deposits (the
 * 5-minute maturity included) and the crowd that entered the pool since. Below
 * the threshold the verdict is 'hold' (never sent silently) or 'discreet' (only
 * when a later landing inside the discreet window clears it, and only after the
 * user sees the line).
 *
 * Inputs, and only these: bulk-synced pool data (every deposit's address, door,
 * time and tree; every exit's recipient, amount and time) and the wallet's own
 * local record. No per-address query anywhere. Every figure is an upper bound
 * (flooding by many wallets inflates it); it counts distinct funding addresses,
 * never notes. Pure: no I/O.
 *
 * privacy-2026-11 fix 6 (plan review P9): a receiver could seed the crowd with
 * wallets of its own, all funded from one address (capital locked, not lost).
 * The mirror windows now carry each deposit wallet's first funder (read once by
 * the mirror, public data); the guard groups the wallets linked by a first
 * funder and counts each group once, the sender's group being the sender. A
 * wallet whose first funder is unknown (a window built before, a lookup that
 * failed) is its own group, as before. Every figure stays an upper bound: one
 * hop only, so wallets each funded through a fresh intermediate, or from an
 * exchange, still count apart.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { EXIT_CROWD_MIN, EXIT_CROWD_SPREAD, GUARD_THRESHOLD, GUARD_WINDOW_SECONDS, mintedValue, OWN_EXIT_COUNT_MAX, type PoolParams } from './constants';
import type { HoldView } from './hold';

export interface PoolDeposit {
  address: string;
  door: bigint;
  /** unix seconds of the landing */
  time: number;
  /** tree index the deposit leaf went to */
  g: number;
  /** privacy-2026-11 fix 6: the first funder of `address`, from the mirror window (absent: unknown) */
  funder?: string;
  /** run2 F2: the deposit's leaf index in its tree (absent: not known, the deposit is then placed by its time) */
  idx?: number;
}
/**
 * run2 F2 (reports/run2-t6.md item 4): the checkpoint row a payment's proof names. Its leaf count is the payment's
 * public bound (B_DEP): only the deposits below it can have funded the payment, and every receiver reads that.
 */
export interface GuardRow { tree: number; count: number; unixTs: number }
export interface PoolExit { recipient: string; amount: bigint; time: number }

export interface GuardInput {
  kind: 'internal' | 'exit' | 'v1';
  /** what the receiver sees: the payee note's value, the exit's v_out, or the v1 denomination */
  amount: bigint;
  /** lower bound of the landing second the receiver will see (unix seconds) */
  landingTime: number;
  /** earliest landing of the discreet send (t_lo + E), when the discreet option exists */
  discreetEarliestLanding?: number;
  /** tree the VJS names */
  g: number;
  /**
   * run2 F2: the row the proof names (or would name now). When given, a deposit at or past its count is in no crowd,
   * whatever its age: the payment's public bound excludes it. Absent (a caller with no row): every mature deposit
   * counts, as before.
   */
  row?: GuardRow;
  params: PoolParams;
  /** exit recipient or a stable id of the private payee (local record only) */
  recipient?: string;
  own: {
    addresses: string[];
    deposits: PoolDeposit[];
    exits: PoolExit[];
    /** declared exchange inflows to one-time addresses */
    inflows: { time: number; amount: bigint }[];
    payees: { id: string; time: number }[];
    /** WP10f item 3: landing times of the payments this wallet received (local record only) */
    received?: { time: number }[];
    /**
     * merge-2026-11-08 repair: the wallets that funded the user's one-time deposit addresses, as the wallet read them
     * after each funding (local record only). The windows carry only the first funder; a top-up from another wallet
     * ties the address to that wallet as well, one hop back.
     */
    links?: { address: string; funder: string }[];
    /** merge-2026-11-08 repair: own deposit addresses whose funders could not be read (fix3's list): any funder, any group */
    fundersUnknown?: string[];
    /**
     * merge-2026-11-08 repair (review, session 3): every wallet the local record names as a funder of one of the user's
     * deposit addresses, the connected wallet's funders included (read at each deposit, WP10d point 54). A receiver who
     * reads every funder one hop back puts a deposit under each of them, so two deposit addresses with a funder in common
     * show their sum there. Used only to decide when the sum check runs one hop back: whoever paid the connected wallet
     * is not the sender, so the crowd keeps fix 6's groups.
     */
    fundedBy?: { address: string; funder: string }[];
  };
  pool: { deposits: PoolDeposit[]; exits: PoolExit[] };
  /** point 82: an exit that is the user's OWN withdrawal (the exit-crowd check is for it only; a send never waits) */
  ownWithdrawal?: boolean;
  /**
   * WP10f item 3: a wallet secret (never sent anywhere) from which the exit-crowd target is drawn, once per received
   * payment. The wallet always passes it; without it the target is the bare minimum (EXIT_CROWD_MIN).
   */
  releaseKey?: Uint8Array;
  /**
   * D49: for the user's OWN withdrawal, the secret number of other wallet groups the 'timing' check waits for since
   * the user's latest deposit `d` (one of own.deposits), in place of the fixed threshold a reader could count back.
   * The wallet always gives it (hold.ownExitDraw, from a wallet secret and the deposit's X); a caller with none gets
   * the public threshold, as before. Never read for a payment to someone else. What it returns appears nowhere in the
   * verdict: not in a reason, not in the wait.
   */
  ownExitCount?: (d: PoolDeposit) => number;
}

export type ReasonCode =
  | 'crowd' | 'timing' | 'top-up-sum' | 'top-up-combo' | 'exchange-inflow' | 'payee-edge' | 'recurrence' | 'fiat-clock' | 'young-note' | 'exit-crowd'
  /** the hold on money just added (hold.ts; set by the wallet, never by guardSend): a deposit in its hold, a deposit made after the request */
  | 'fresh-money' | 'after-request';

export interface GuardReason { code: ReasonCode; blocking: boolean; crowd?: number; detail: string }

export interface GuardVerdict {
  verdict: 'send' | 'discreet' | 'hold';
  /** the smallest crowd any check found, the sender included (groups of wallets linked by a first funder, fix 6) */
  crowd: number;
  threshold: number;
  reasons: GuardReason[];
  /** expected wait at the current entry rate; null when the rate is zero */
  waitSeconds: number | null;
  youngNote: boolean;
  /**
   * Point 82 (founder 2026-10-07): a send whose crowd is small leaves anyway; this says so (the receiver could match it
   * by time). Set by the wallet, never by guardSend; absent on the user's own withdrawal, which keeps its hold.
   */
  notice?: boolean;
  /**
   * Point 84: the user's own withdrawal leaves at its time limit although a check still holds it (few others withdrew
   * or entered). Set by the wallet, never by guardSend.
   */
  capped?: boolean;
  /**
   * The hold on money just added (founder D39 to D50, hold.ts): what a screen may show of it. For every payment and,
   * since D50 (2026-11-19), every payout: the user's own withdrawal to the connected wallet or to one of their
   * deposit wallets (`ownExit` 'own') is held like a payment to someone else, as an address paid before and a
   * funder already were (security review H1). Set by the wallet, never by guardSend. 'held' makes the verdict
   * 'hold' unless the user forced the send.
   */
  hold?: HoldView;
  /**
   * D60 (founder 2026-11-27): this withdrawal goes to the wallet that made every deposit of the user now in its hold
   * (or on its way), so the hold does not apply to it and `hold` is the hold of the user's other deposits alone. It
   * leaves under the exit guard and its time limit, as before D50. Set by the wallet, never by guardSend; never set
   * for a payment that is not a payout to an address, for a funder, or for an address merely paid before.
   */
  holdExempt?: 'deposit-wallet';
  /** D39: the user forced a held payment after the explicit confirmation; it leaves, and can be matched to the deposit */
  forced?: boolean;
  /**
   * Repair 2026-11-19 (security review H1). Set by the wallet on a payout of the own-withdrawal class (the exit guard
   * and the dilution): 'own', the connected wallet or one of the user's deposit wallets; 'linked', an address this
   * wallet paid before or the funder of a deposit wallet, which may be somebody else's. Both are under the hold on
   * money just added (D50); the name only chooses the screen's words.
   */
  ownExit?: 'own' | 'linked';
  /** with a held `hold` on a payout of the own class: the exit guard holds it too; a forced send still waits for that guard */
  exitHeld?: boolean;
}

const YOUNG_SECONDS = 3_600;

/** a uniform draw in [0, n] from the wallet secret and a tag (sha256, first 6 bytes; the bias is below 2^-40) */
function draw(key: Uint8Array, tag: string, n: number): number {
  const h = sha256(new Uint8Array([...key, ...new TextEncoder().encode(tag)]));
  let x = 0;
  for (let i = 0; i < 6; i++) x = x * 256 + h[i];
  return x % (n + 1);
}

/**
 * WP10f item 3: the number of withdrawals to other wallets an own withdrawal waits for after the latest received
 * payment, uniform in [EXIT_CROWD_MIN, EXIT_CROWD_MIN + EXIT_CROWD_SPREAD]. Stable across rechecks and restarts (no
 * state), unknown to anyone without the wallet secret.
 */
export function exitCrowdTarget(key: Uint8Array | undefined, receivedAt: number): number {
  if (!key) return EXIT_CROWD_MIN;
  return EXIT_CROWD_MIN + draw(key, `p01-exit-release:${receivedAt}`, EXIT_CROWD_SPREAD);
}
const MAX_OWN_SUBSET_DEPOSITS = 12;

/** R(x): the smallest cover of x by at most two doors (SD 9), or null. */
export function coverR(x: bigint, doors: readonly bigint[]): bigint | null {
  let best: bigint | null = null;
  const consider = (s: bigint) => { if (s >= x && (best === null || s < best)) best = s; };
  for (let i = 0; i < doors.length; i++) {
    consider(doors[i]);
    for (let j = i; j < doors.length; j++) consider(doors[i] + doors[j]);
  }
  return best;
}

/**
 * A deposit sum that gives the amount away: R(a + F), or a sum that pays a + F
 * with a change below V_min (abandoned, so no change note hides the rest).
 */
export function sumMatches(sum: bigint, amount: bigint, p: PoolParams): boolean {
  const need = amount + p.F;
  const r = coverR(need, p.doors);
  return sum === r || (sum >= need && sum < need + p.V_min);
}

/**
 * privacy-2026-11 fix 6 (P9): the crowd's unit. Wallets linked by a first funder (a wallet and its first funder, two
 * wallets with one first funder, and so on along those links) form one group; `key` names a wallet's group and `own`
 * says whether it is the sender's (any of `ownAddresses` in it). Without a known funder a wallet is its own group.
 * `links` (merge-2026-11-08 repair): more wallet-funder links, the funders the wallet read for its own one-time
 * deposit addresses (GuardInput.own.links).
 */
export function crowdGroups(deposits: Iterable<PoolDeposit>, ownAddresses: Iterable<string>, links: Iterable<{ address: string; funder: string }> = []): { key(address: string): string; own(address: string): boolean } {
  const up = new Map<string, string>();
  const key = (a: string): string => {
    let r = a;
    for (let n = up.get(r); n !== undefined && n !== r; n = up.get(r)) r = n;
    for (let x = a; x !== r; ) { const n = up.get(x)!; up.set(x, r); x = n; }
    return r;
  };
  const join = (x: string, f: string | undefined) => {
    if (!f || f === x) return;
    const a = key(x);
    const b = key(f);
    if (a !== b) up.set(a < b ? b : a, a < b ? a : b);
  };
  for (const d of deposits) join(d.address, d.funder);
  for (const l of links) join(l.address, l.funder);
  const mine = new Set([...ownAddresses].map(key));
  return { key, own: (a) => mine.has(key(a)) };
}

function mature(d: PoolDeposit, T: number, p: PoolParams): boolean {
  return d.time <= T - p.maturitySeconds;
}

/** run2 F2: the deposit is below the row's bound (by its leaf index; by its time when the index is not known) */
export function belowRow(d: PoolDeposit, row: GuardRow): boolean {
  if (d.g !== row.tree) return d.g < row.tree;
  return d.idx !== undefined ? d.idx < row.count : d.time <= row.unixTs;
}

/** per-address subset sums by DP over the door unit (every door is a multiple of the gcd) */
function gcdAll(xs: readonly bigint[]): bigint {
  const g2 = (a: bigint, b: bigint): bigint => (b === 0n ? a : g2(b, a % b));
  return xs.reduce((a, b) => g2(a, b), 0n) || 1n;
}

function addressHasMatchingSubset(doors: bigint[], amount: bigint, p: PoolParams, unit: bigint): boolean {
  const need = amount + p.F;
  const hi = need + p.V_min; // exclusive upper bound of the near-exact range
  const r = coverR(need, p.doors);
  const cap = (r !== null && r > hi ? r : hi) / unit + 1n;
  if (cap > 100_000n) return false;
  const n = Number(cap);
  const reach = new Uint8Array(n + 1);
  reach[0] = 1;
  for (const d of doors) {
    const u = Number(d / unit);
    for (let s = n; s >= u; s--) if (reach[s - u]) reach[s] = 1;
  }
  for (let s = 1; s <= n; s++) if (reach[s] && sumMatches(BigInt(s) * unit, amount, p)) return true;
  return false;
}

type Groups = ReturnType<typeof crowdGroups>;

/** merge-2026-11-08 repair: a deposit seen one hop back, under the first funder of its wallet (its own address when unknown) */
const firstFunderOf = (d: PoolDeposit): string => (d.funder && d.funder !== d.address ? d.funder : d.address);

/**
 * Distinct groups (outside the sender's) holding an address with a matching subset of its deposits in [from, to].
 * `unitOf` (merge-2026-11-08 repair): whom a deposit is put under, its address by default; firstFunderOf puts it under
 * its first funder, as the receiver who looks one hop back does.
 */
function perAddressMatchers(deps: PoolDeposit[], from: number, to: number, amount: bigint, p: PoolParams, groups: Groups, cap: number, unitOf: (d: PoolDeposit) => string = (d) => d.address): number {
  const unit = gcdAll(p.doors);
  const by = new Map<string, bigint[]>();
  for (const d of deps) {
    if (d.time < from || d.time > to || groups.own(d.address)) continue;
    const k = unitOf(d);
    const a = by.get(k) ?? [];
    a.push(d.door);
    by.set(k, a);
  }
  const found = new Set<string>();
  for (const [address, doors] of by) {
    if (addressHasMatchingSubset(doors, amount, p, unit)) found.add(groups.key(address));
    if (found.size >= cap) break;
  }
  return found.size;
}

/**
 * Distinct groups (outside the sender's) of the addresses that take part in a
 * combination of exactly `size` deposits (any addresses) with time span at most
 * `span`, inside [from, to], whose sum matches.
 */
function comboMatchers(deps: PoolDeposit[], size: number, span: number, from: number, to: number, amount: bigint, p: PoolParams, groups: Groups, cap: number): number {
  const xs = deps.filter((d) => d.time >= from && d.time <= to).sort((a, b) => a.time - b.time);
  const found = new Set<string>();
  const add = (ds: PoolDeposit[]) => { for (const d of ds) if (!groups.own(d.address)) found.add(groups.key(d.address)); };
  const n = xs.length;
  const byDoor = new Map<bigint, number[]>();
  xs.forEach((d, i) => byDoor.set(d.door, [...(byDoor.get(d.door) ?? []), i]));
  const doorVals = [...byDoor.keys()];
  for (let i = 0; i < n && found.size < cap; i++) {
    for (let j = i + 1; j < n && xs[j].time - xs[i].time <= span; j++) {
      const s2 = xs[i].door + xs[j].door;
      if (size === 2) {
        if (sumMatches(s2, amount, p)) add([xs[i], xs[j]]);
        continue;
      }
      for (const dv of doorVals) {
        if (!sumMatches(s2 + dv, amount, p)) continue;
        for (const k of byDoor.get(dv)!) if (k > j && xs[k].time - xs[i].time <= span) add([xs[i], xs[j], xs[k]]);
      }
    }
  }
  return found.size;
}

function sigFigures(lamports: bigint): number {
  let s = lamports.toString().replace(/0+$/, '');
  return s.length;
}

interface Eval { crowd: number; reasons: GuardReason[] }

function evaluate(inp: GuardInput, T: number): Eval {
  const p = inp.params;
  // WP10e point 64: constants of the core, the same for everyone; no caller can loosen them
  const threshold = GUARD_THRESHOLD;
  const window = GUARD_WINDOW_SECONDS;
  const ownSet = new Set(inp.own.addresses);
  for (const d of inp.own.deposits) ownSet.add(d.address);
  // fix 6: the crowd counts groups of wallets linked by a first funder; the sender's group is the sender (with the
  // funders the wallet read for its one-time addresses, merge-2026-11-08 repair)
  const groups = crowdGroups(inp.pool.deposits, ownSet, inp.own.links ?? []);
  const unknown = new Set(inp.own.fundersUnknown ?? []);
  // merge-2026-11-08 repair (review): a landed deposit address of the user's whose funders could not be read may have
  // been funded from two of the sender's groups (a one-time address topped up from a second wallet), and then joins
  // them one hop back, inside the subset or not. An address still waiting for its funding is no deposit wallet yet
  const bridged = inp.own.deposits.some((d) => unknown.has(d.address));
  // merge-2026-11-08 repair (review, session 3): the sender's deposit addresses as a receiver reading every funder one
  // hop back joins them (fix 6's groups plus every funder the record names, own.fundedBy); for the sum check only
  const reach = inp.own.fundedBy?.length ? crowdGroups(inp.pool.deposits, ownSet, [...(inp.own.links ?? []), ...inp.own.fundedBy]) : groups;
  // run2 F2: counted at the proof's row: mature at the landing AND below the row's bound (what no receiver can exclude)
  const row = inp.row;
  const inTree = inp.pool.deposits.filter((d) => d.g === inp.g && mature(d, T, p) && (!row || belowRow(d, row)));
  const reasons: GuardReason[] = [];
  let crowd = Number.POSITIVE_INFINITY;
  const note = (r: GuardReason) => { reasons.push(r); if (r.crowd !== undefined) crowd = Math.min(crowd, r.crowd); };

  // (1) the funder set: distinct other addresses whose mature deposits in the tree, in the window, could have
  // funded this payment (their sum covers the amount plus the fee; founder point 57: a funder too small to pay it
  // hides nothing)
  const need = inp.amount + p.F;
  const funded = new Map<string, bigint>();
  // (what a deposit could fund is its minted value: the door less the treasury fee)
  for (const d of inTree) if (d.time >= T - window && !groups.own(d.address)) funded.set(d.address, (funded.get(d.address) ?? 0n) + mintedValue(d.door, p.depositFeeBps));
  const eligible = new Set([...funded].filter(([, s]) => s >= need).map(([a]) => a));
  const crowdN = new Set([...eligible].map(groups.key)).size + 1;
  note({ code: 'crowd', blocking: crowdN < threshold, crowd: crowdN, detail: `${crowdN} wallet groups (one per first funder) with mature notes in tree ${inp.g} that could pay this amount` });

  // (2) timing: eligible funders who entered since the sender's latest mature deposit in this tree
  // every own deposit landed by T counts, mature or not: a note is spendable once a checkpoint holds it, which can be
  // sooner than maturitySeconds, and the receiver weighs every deposit spendable at the landing it sees (WP10d item 3,
  // live finding 2026-10-06: a payment 169 s after its own deposits passed with no timing check)
  const ownMature = inp.own.deposits.filter((d) => d.g === inp.g && d.time <= T);
  if (ownMature.length) {
    const tS = Math.max(...ownMature.map((d) => d.time));
    const since = new Set(inTree.filter((d) => d.time >= tS && eligible.has(d.address)).map((d) => groups.key(d.address)));
    // D49: the user's own withdrawal waits for a secret count of others (the largest when several deposits share the
    // latest second), never for the public threshold; every other payment keeps the threshold (its notice)
    const others = inp.ownWithdrawal && inp.ownExitCount ? Math.max(...ownMature.filter((d) => d.time === tS).map((d) => inp.ownExitCount!(d))) : threshold - 1;
    note({ code: 'timing', blocking: since.size < others, crowd: since.size + 1, detail: `${since.size} other wallet groups who could pay this amount entered since your last deposit` });
  }

  // (3) top-up trap: any subset of the own recent deposits (whatever the addresses) whose sum matches
  const ownRecent = ownMature.filter((d) => d.time >= T - window).sort((a, b) => b.time - a.time).slice(0, MAX_OWN_SUBSET_DEPOSITS);
  const m = ownRecent.length;
  let worstSum = Number.POSITIVE_INFINITY;
  let worstCombo = Number.POSITIVE_INFINITY;
  // the one-hop count depends on the subset's first landing only (one count per own deposit at most)
  const oneHop = new Map<number, number>();
  for (let mask = 1; mask < 1 << m; mask++) {
    const U = ownRecent.filter((_, i) => mask & (1 << i));
    const sum = U.reduce((s, d) => s + d.door, 0n);
    if (!sumMatches(sum, inp.amount, p)) continue;
    const tMin = Math.min(...U.map((d) => d.time));
    const tMax = Math.max(...U.map((d) => d.time));
    const addrs = new Set(U.map((d) => d.address));
    const cap = threshold;
    if (addrs.size === 1) {
      // per-address subset: others with a matching subset in [tMin, T - maturity]
      const n = perAddressMatchers(inTree, tMin, T - p.maturitySeconds, inp.amount, p, groups, cap);
      worstSum = Math.min(worstSum, n + 1);
    }
    // merge-2026-11-08 repair (fix 6 with option d): deposits from several addresses one funder links (two one-time
    // addresses funded from one wallet, or that wallet and an address it funded) are one wallet one hop back, where the
    // receiver who puts each deposit under its first funder sees their sum at one address. When the subset lies in one
    // group (`reach`: a funder the record names in common joins them too; `bridged`: an own address whose funders could
    // not be read may join any of them), the others are put under their first funders the same way and counted by
    // group, so an address of the sender alone with the sum gives the same notice as the wallet's own deposits do
    if (bridged || new Set(U.map((d) => reach.key(d.address))).size <= 1) {
      let n = oneHop.get(tMin);
      if (n === undefined) {
        n = perAddressMatchers(inTree, tMin, T - p.maturitySeconds, inp.amount, p, groups, cap, firstFunderOf);
        oneHop.set(tMin, n);
      }
      worstSum = Math.min(worstSum, n + 1);
    }
    if (U.length <= 3 && U.length >= 2) {
      const n = comboMatchers(inTree, U.length, tMax - tMin, tMin, T - p.maturitySeconds, inp.amount, p, groups, cap);
      worstCombo = Math.min(worstCombo, n + 1);
    } else if (U.length > 3 && addrs.size > 1) {
      // a wide cross-address subset: only the deposits of the same interval hide it
      const n = new Set(inTree.filter((d) => d.time >= tMin && d.time <= tMax && !groups.own(d.address)).map((d) => groups.key(d.address))).size;
      worstCombo = Math.min(worstCombo, n + 1);
    }
    if (U.length === 1) {
      // a single deposit is both a per-address subset and a one-piece cover
      const n = perAddressMatchers(inTree, tMin, T - p.maturitySeconds, inp.amount, p, groups, cap);
      worstSum = Math.min(worstSum, n + 1);
    }
  }
  if (worstSum !== Number.POSITIVE_INFINITY)
    note({ code: 'top-up-sum', blocking: worstSum < threshold, crowd: worstSum, detail: `your recent deposits add up to this payment; ${worstSum} wallet groups show the same sum` });
  if (worstCombo !== Number.POSITIVE_INFINITY)
    note({ code: 'top-up-combo', blocking: worstCombo < threshold, crowd: worstCombo, detail: `deposits close in time add up to this payment; ${worstCombo} wallet groups take part in such sums` });

  // (4) exits and v1: payee edges and the exchange-withdrawal trap
  if (inp.kind !== 'internal' && inp.recipient !== undefined) {
    if (ownSet.has(inp.recipient)) note({ code: 'payee-edge', blocking: true, crowd: 1, detail: 'the recipient is one of your own deposit addresses' });
    if (inp.own.inflows.some((f) => inp.amount >= f.amount - p.F && inp.amount <= f.amount + p.F))
      note({ code: 'exchange-inflow', blocking: true, crowd: 1, detail: 'the amount equals an exchange withdrawal you received, within the fee' });
  }
  // (4b) WP10f item 3: the user's own withdrawal of received money waits until enough withdrawals to other wallets
  // landed since the latest payment received (the payer knows when it paid): never alone in its window
  const received = inp.own.received ?? [];
  if (inp.kind === 'exit' && inp.ownWithdrawal && received.length) {
    const tR = Math.max(...received.map((x) => x.time));
    const need = exitCrowdTarget(inp.releaseKey, tR);
    const mine = new Set([...inp.own.exits.map((x) => x.recipient), ...(inp.recipient !== undefined ? [inp.recipient] : [])]);
    const others = new Set(inp.pool.exits.filter((x) => x.time > tR && x.time <= T && !mine.has(x.recipient)).map((x) => x.recipient));
    note({ code: 'exit-crowd', blocking: others.size < need, crowd: others.size + 1, detail: `${others.size} withdrawals to other wallets landed since your latest received payment` });
  }
  // (5) recurrence and the fiat clock: shown, not blocking
  if (inp.recipient !== undefined && (inp.own.payees.some((x) => x.id === inp.recipient) || inp.own.exits.some((x) => x.recipient === inp.recipient)))
    reasons.push({ code: 'recurrence', blocking: false, detail: 'you paid this payee before: it can tell the payments come from one person' });
  if (inp.kind === 'exit' && sigFigures(inp.amount) > 6)
    reasons.push({ code: 'fiat-clock', blocking: false, detail: 'the amount has more significant figures than needed' });
  return { crowd: crowd === Number.POSITIVE_INFINITY ? 0 : crowd, reasons };
}

/** The guard verdict. Pure. Never returns 'send' when a blocking check is under the threshold. */
export function guardSend(inp: GuardInput): GuardVerdict {
  // WP10e point 64: constants of the core, the same for everyone; no caller can loosen them
  const threshold = GUARD_THRESHOLD;
  const window = GUARD_WINDOW_SECONDS;
  const T = inp.landingTime;
  const now = evaluate(inp, T);
  const youngTimes = inp.own.deposits.filter((d) => d.g === inp.g && T - d.time < YOUNG_SECONDS);
  const youngNote = youngTimes.length > 0;
  if (youngNote) now.reasons.push({ code: 'young-note', blocking: false, crowd: now.crowd, detail: `a recent top-up: ${now.crowd} wallet groups in the crowd now; top up ahead of time next time` });
  const blocked = now.reasons.some((r) => r.blocking);
  if (!blocked) return { verdict: 'send', crowd: now.crowd, threshold, reasons: now.reasons, waitSeconds: 0, youngNote };

  // a later landing in the discreet window lets the deposits of the last minutes mature
  if (inp.discreetEarliestLanding !== undefined && inp.discreetEarliestLanding > T) {
    const later = evaluate(inp, inp.discreetEarliestLanding);
    if (!later.reasons.some((r) => r.blocking))
      return { verdict: 'discreet', crowd: later.crowd, threshold, reasons: later.reasons, waitSeconds: inp.discreetEarliestLanding - T, youngNote };
  }
  // expected wait: missing funders at the entry rate of the window (missing withdrawals at the exit rate when only the
  // exit crowd holds)
  const ex = now.reasons.find((r) => r.code === 'exit-crowd' && r.blocking);
  const onlyExit = !!ex && now.reasons.every((r) => !r.blocking || r.code === 'exit-crowd');
  const groups = crowdGroups(inp.pool.deposits, []);
  const recent = onlyExit
    ? new Set(inp.pool.exits.filter((x) => x.time >= T - window && x.time <= T).map((x) => x.recipient))
    : new Set(inp.pool.deposits.filter((d) => d.g === inp.g && d.time >= T - window && d.time <= T).map((d) => groups.key(d.address)));
  const rate = recent.size / window;
  const tR = Math.max(0, ...(inp.own.received ?? []).map((x) => x.time));
  // D49: an own withdrawal held by its secret count: the wait is given for the largest count anyone can draw (public),
  // never for the wallet's own
  const tm = inp.ownWithdrawal && inp.ownExitCount ? now.reasons.find((r) => r.code === 'timing' && r.blocking) : undefined;
  const missing = onlyExit ? Math.max(1, exitCrowdTarget(inp.releaseKey, tR) - (ex!.crowd! - 1)) : Math.max(1, threshold - now.crowd, tm ? OWN_EXIT_COUNT_MAX - (tm.crowd! - 1) : 0);
  const waitSeconds = rate > 0 ? Math.ceil(missing / rate) + (onlyExit ? 0 : inp.params.maturitySeconds) : null;
  return { verdict: 'hold', crowd: now.crowd, threshold, reasons: now.reasons, waitSeconds, youngNote };
}
