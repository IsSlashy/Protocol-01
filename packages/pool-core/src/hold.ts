/**
 * The hold on money just added (finding F12; founder D39, D43 to D49 of 2026-11-10, D50 of 2026-11-19, D59 and D60
 * of 2026-11-27).
 *
 * D50: the hold covers every way money leaves the balance, the user's own withdrawal included (to the connected
 * wallet or to one of their deposit wallets). Until then that withdrawal waited at most 8 to 12 minutes, and a reader
 * of the chain matched it to the deposit before it (simulation of 2026-11-18, reports/run2-hold.md B4). The exit
 * guard of an own withdrawal (guard.ts, its own secret count and its time limit) now decides only for money that is
 * past its hold, or forced.
 * D60: one withdrawal is exempt, the one to the wallet that made every deposit now in its hold (ownNotTiedTo below):
 * the chain ties that wallet to the deposit whatever the timing, so the hold would cost days and hide nothing.
 * D61: the funder of a deposit wallet is not such a wallet; a payout to it is held.
 * D59: no cap on the wait of old money.
 * D63, D64 (founder 2026-11-28): no switch on traffic; the time part keeps its FIXED cap (HOLD_SPREAD_SECONDS, lowered
 * only by a founder decision). A payment to someone else is never forced: the wallet queues it and sends it when its
 * hold ends. Only the user's own money (a withdrawal to an own wallet, a move) can be taken back before.
 *
 * The problem: at low traffic a receiver, or any reader of the chain, matches a payment to the deposit that came
 * just before it. The rule: after each deposit of the user, the wallet holds its payments until BOTH
 *   (count) k other wallet groups able to pay the amount added money after that deposit, k secret, 1 to 40; and
 *   (time)  a secret time has passed since the deposit, uniform in [0, HOLD_SPREAD_SECONDS).
 * k is never the fixed threshold: a payment released when a public count is reached names its sender by counting
 * back. The time is never computed from chain data: a wait that shortens when the pool looks busy is bought by a
 * receiver who deposits itself (reports/f12-floor-attack.md, simulation of 2026-11-10).
 *
 * Both draws come from a wallet secret (keys.holdKey, from the master secret) and the deposit's X, by SHA-256 under
 * two tags: the same on every device and after every reload, unknown to anyone without the words, and the same for
 * every payment, amount and retry (nothing the user repeats draws again).
 *
 * Both conditions are read at the checkpoint ROW the payment's proof names (F2): the count is the wallet groups whose
 * deposits lie after the user's and below the row's bound, the clock is the row's own time. For a deposit the chain
 * shows, the count and the time depend on the synced pool data and the secret only, not on the device's clock.
 *
 * What this file does NOT promise (repair of 2026-11-19, after the three reviews):
 *  - "Never back from ready to held" holds for the TIME alone. The COUNT is of wallet groups, and the groups are read
 *    from every deposit the wallet has synced, also beyond the row: a later deposit that shows two counted wallets to
 *    share a first funder merges them, the count drops by one, and a hold that was ready can be held again at the
 *    same row. That is the stricter reading on purpose (a reader of the chain sees that later deposit too), and the
 *    core's re-check before every hand-over refuses the payment then.
 *  - Two inputs come from the device: when a deposit not yet on chain was sent, and when a request was first seen.
 *    The wallet stamps both against the synced rows where it can (wallet/core.ts ownHold and requestFirstSeen); a
 *    device clock that is wrong while nothing is synced can still move them.
 *  - The pool data itself (each deposit's time, its fee payer and first funder, each row's time) is what the mirror
 *    served. The wallet checks the newest row's tree, count, root and slot against the chain and the accumulator; it
 *    checks no time and no fee payer. A mirror that lies on those moves this hold.
 *
 * Inputs, and only these: the bulk-synced pool data every wallet reads alike, and the wallet's local record. Pure, no
 * I/O. What may be shown is HoldView: the public count and the state. The draws and the moment a hold ends are not in
 * it and must never reach a screen, an event, a log or a request.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import {
  HOLD_AFTER_REQUEST, HOLD_MONEY_AFTER_REQUEST, HOLD_COUNT_MAX, HOLD_COUNT_MIN, HOLD_COUNT_SPREAD, HOLD_ESTIMATE_MIN_ABLE, HOLD_ESTIMATE_WINDOW_SECONDS, HOLD_SCOPE, HOLD_SPREAD_SECONDS, HOLD_UNLANDED_SECONDS, mintedValue,
  OWN_EXIT_COUNT_MIN, OWN_EXIT_COUNT_SPREAD, type PoolParams,
} from './constants';
import { belowRow, crowdGroups, type GuardRow, type PoolDeposit } from './guard';
import { REQUEST_LOOKBACK_SECONDS } from './linkChecks';

const utf8 = (s: string) => new TextEncoder().encode(s);

/** One deposit of the user as the chain shows it: its X (public), its leaf, its place in the tree and its time. */
export interface OwnHoldDeposit {
  /** the deposit's X (32 bytes, in its public log): what the draws are bound to */
  x: Uint8Array;
  /** the deposit's leaf, hex (HOLD_SCOPE 'notes': what a note's origins name) */
  leaf: string;
  g: number;
  idx: number;
  /** unix seconds of the landing (the chain's clock) */
  time: number;
  /**
   * D60: the wallet that made this deposit (the fee payer its transaction shows), when the wallet's record and the
   * synced data agree on it. Absent: not known, or a v1 note moved in (no wallet of the user made it): then no
   * destination is ever tied to this deposit
   */
  wallet?: string;
}

/** The two secret draws of one deposit. Never shown, stored or sent. */
export interface HoldDraw {
  /** other wallet groups to wait for, HOLD_COUNT_MIN to HOLD_COUNT_MAX */
  k: number;
  /** seconds to wait from the deposit's landing, 0 to HOLD_SPREAD_SECONDS - 1 */
  waitSeconds: number;
}

/** a uniform integer in [0, n) from SHA-256(tag || key || x): the first 8 bytes modulo n (bias below n / 2^64) */
function drawBelow(tag: string, key: Uint8Array, x: Uint8Array, n: number): number {
  const t = utf8(tag);
  const m = new Uint8Array(t.length + key.length + x.length);
  m.set(t, 0); m.set(key, t.length); m.set(x, t.length + key.length);
  const h = sha256(m);
  let v = 0n;
  for (let i = 0; i < 8; i++) v = (v << 8n) | BigInt(h[i]);
  return Number(v % BigInt(n));
}

/**
 * The hold of the deposit with X `x`, from the wallet's hold key. Deterministic: the same key and X always give the
 * same hold. Bound to nothing else (no amount, payee, time or counter), so no retry of the user draws another one.
 */
export function holdDraw(key: Uint8Array, x: Uint8Array): HoldDraw {
  if (key.length !== 32) throw new Error('hold key: 32 bytes');
  if (x.length !== 32) throw new Error('deposit X: 32 bytes');
  return {
    k: HOLD_COUNT_MIN + drawBelow('P01/v2/hold/count\0', key, x, HOLD_COUNT_SPREAD + 1),
    waitSeconds: drawBelow('P01/v2/hold/time\0', key, x, HOLD_SPREAD_SECONDS),
  };
}

/**
 * D49: the count the user's OWN withdrawal waits for after the deposit with X `x` (the guard's 'timing' check), 1 to
 * 40, in place of the fixed public threshold a reader could count back. From the same wallet secret as the hold, under
 * its own tag: it is not the hold's count of that deposit, and neither says anything of the other. Deterministic,
 * bound to the key and the deposit alone. Never shown, stored or sent.
 */
export function ownExitDraw(key: Uint8Array, x: Uint8Array): number {
  if (key.length !== 32) throw new Error('hold key: 32 bytes');
  if (x.length !== 32) throw new Error('deposit X: 32 bytes');
  return OWN_EXIT_COUNT_MIN + drawBelow('P01/v2/hold/own-exit-count\0', key, x, OWN_EXIT_COUNT_SPREAD + 1);
}

/* ---------------- the count: other wallet groups after a deposit, below the row ---------------- */

interface Placed { g: number; idx: number; addr: number; group: string; own: boolean }

/** The pool's deposits placed in leaf order, with each wallet's group (guard.crowdGroups) and running minted sums. */
export interface HoldPool {
  placed: Placed[];
  /** per wallet: the places (indices into `placed`) of its deposits, and the running sum of their minted values */
  byAddr: { at: number[]; sum: bigint[] }[];
}

const before = (g: number, idx: number, g2: number, idx2: number) => g < g2 || (g === g2 && idx < idx2);

/**
 * Index the pool once for the counts. A deposit with no leaf index cannot be placed and counts for nothing (the safe
 * side). `ownAddresses` and `links` are the sender's, as the guard takes them: its own wallets and the wallets one
 * first funder links to them form its group, which never counts.
 */
export function holdPool(deposits: readonly PoolDeposit[], ownAddresses: Iterable<string>, links: Iterable<{ address: string; funder: string }>, depositFeeBps: bigint | undefined): HoldPool {
  const groups = crowdGroups(deposits, ownAddresses, links);
  const ds = deposits.filter((d) => d.idx !== undefined).sort((a, b) => (a.g - b.g) || (a.idx! - b.idx!));
  const addrIx = new Map<string, number>();
  const byAddr: HoldPool['byAddr'] = [];
  const placed: Placed[] = [];
  ds.forEach((d, i) => {
    let a = addrIx.get(d.address);
    if (a === undefined) { a = byAddr.length; addrIx.set(d.address, a); byAddr.push({ at: [], sum: [] }); }
    const e = byAddr[a];
    e.at.push(i);
    e.sum.push((e.sum.length ? e.sum[e.sum.length - 1] : 0n) + mintedValue(d.door, depositFeeBps));
    placed.push({ g: d.g, idx: d.idx!, addr: a, group: groups.key(d.address), own: groups.own(d.address) });
  });
  return { placed, byAddr };
}

/** the first place in `placed` that is not before (g, idx) */
function lowerBound(placed: Placed[], g: number, idx: number): number {
  let lo = 0;
  let hi = placed.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (before(placed[mid].g, placed[mid].idx, g, idx)) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/**
 * The wallet groups, other than the sender's, that added money AFTER the deposit at (g, idx) and below the row's
 * bound, and that could pay `need` (the amount plus the fee) from their deposits below that bound: what no receiver
 * can exclude from "the one who added money and then paid". Capped at HOLD_COUNT_MAX. One per group (a first funder's
 * wallets count once); the sender's own deposits never count.
 */
export function othersAfter(pool: HoldPool, at: { g: number; idx: number }, row: GuardRow, need: bigint): number {
  const from = lowerBound(pool.placed, at.g, at.idx + 1);
  const to = lowerBound(pool.placed, row.tree, row.count);
  const seen = new Set<string>();
  const able = new Map<number, boolean>();
  for (let i = from; i < to && seen.size < HOLD_COUNT_MAX; i++) {
    const d = pool.placed[i];
    if (d.own || seen.has(d.group)) continue;
    let ok = able.get(d.addr);
    if (ok === undefined) {
      // the wallet's minted value below the row's bound, all of it (a receiver cannot tell what is already spent)
      const e = pool.byAddr[d.addr];
      let lo = 0;
      let hi = e.at.length;
      while (lo < hi) { const mid = (lo + hi) >>> 1; if (e.at[mid] < to) lo = mid + 1; else hi = mid; }
      ok = lo > 0 && e.sum[lo - 1] >= need;
      able.set(d.addr, ok);
    }
    if (ok) seen.add(d.group);
  }
  return seen.size;
}

/* ---------------- the status ---------------- */

export interface HoldInput {
  /** keys.holdKey of the wallet */
  key: Uint8Array;
  /** what the receiver sees: the payee note's value or the exit's v_out */
  amount: bigint;
  params: PoolParams;
  /** the row the proof names, or would name now (F2); absent: no row yet, every deposit of the user holds */
  row: GuardRow | undefined;
  own: {
    /** the user's deposits the chain shows */
    deposits: readonly OwnHoldDeposit[];
    /**
     * the user's deposits sent and not seen on chain yet: when each was sent (unix seconds, the device's clock).
     * `rowAfter` (repair 2026-11-19, review L2): the time of the newest row at the end of the first sync that STARTED
     * after the sending, null while no such sync ended. A caller that gives it never lets two clocks decide: the
     * deposit holds until that sync, then until a row HOLD_UNLANDED_SECONDS past the later of the two times. Absent
     * (tests, the simulations): the sending time alone, as before.
     */
    pending: readonly { sentAt: number; rowAfter?: number | null; /** D60: the wallet that signed it, as for a landed deposit */ wallet?: string }[];
    addresses: readonly string[];
    links?: readonly { address: string; funder: string }[];
  };
  /** the bulk-synced pool deposits, each with its leaf index; or the index built from them (holdPool) */
  pool: readonly PoolDeposit[] | HoldPool;
  /** D45: unix seconds the wallet first saw the payment request this payment answers, when there is one */
  requestSeenAt?: number;
  /**
   * HOLD_SCOPE 'notes' only: the leaves of the deposits the spent notes come from (noteOrigins), or 'unknown' when a
   * note's history cannot be read (then every deposit of the user holds, the safe side)
   */
  origins?: ReadonlySet<string> | 'unknown';
  /** tests and the report's comparison only: the wallet never sets these two, the constants of the core decide */
  scope?: 'balance' | 'notes';
  afterRequest?: 'never-ready' | 'as-any-deposit';
}

/** One deposit's hold, in full. Holds the draws: for the core and the tests, never for a screen. */
export interface HoldDetail {
  /** `pastRange`: the row is at least the whole time range (HOLD_SPREAD_SECONDS) past the deposit: its time is over whatever its draw */
  deposits: { deposit: OwnHoldDeposit; draw: HoldDraw; others: number; countDone: boolean; timeDone: boolean; pastRange: boolean; afterRequest: boolean; ready: boolean }[];
  /** deposits sent and not on chain yet that still hold */
  pending: number;
  /** review L4: one of those was sent after the request this payment answers (it will never be ready for it) */
  pendingAfterRequest: boolean;
  ready: boolean;
}

/**
 * What a screen may show of a hold. `others` is public chain data (anyone counts it); the state is what the user sees
 * anyway when a payment leaves. Nothing here tells the draws: not which of the two conditions holds, not how far the
 * count is from its target, not when the hold ends.
 */
export interface HoldView {
  state: 'ready' | 'held';
  /**
   * other wallet groups able to pay this amount (plus the fee) that added money after the user's newest deposit,
   * capped at `of` (`of` when the user has no deposit in play). The count depends on the amount: few wallets can pay
   * a large one, so a large payment can be held while a small one from the same balance is ready (D53)
   */
  others: number;
  /** HOLD_COUNT_MAX: the most the hold can ask for, never the count it asks for */
  of: number;
  /** the user's deposits that hold this payment now, those not yet on chain included */
  held: number;
  /** D45: a deposit was made after the request this payment answers: waiting does not make it ready for that request */
  afterRequest: boolean;
  /**
   * Part 5 (review F1): the count was taken for this amount PLUS what this balance already sent to the same address
   * (wallet/core.ts sentTo). Set by the wallet on a payout to an address it paid before; a screen then says that the
   * count is of wallets that could pay the total. Never set for a request or a link: the wallet cannot add those up
   */
  summed?: true;
  /**
   * D59 (founder 2026-11-27: no cap on the wait of old money; it gets words of its own). Present and true when the
   * payment is held although EVERY deposit of the user in play is older than the whole time range, none is on its way
   * and none came after the request: the time part is over for any draw, so what is missing is the count for this
   * amount. It tells no draw: it follows from the deposits' ages and a constant that is the same for everyone. A
   * screen then says that the amount is what holds the payment, and what sending now gives the receiver
   */
  oldMoney?: true;
}

const isIndex = (p: HoldInput['pool']): p is HoldPool => !Array.isArray(p);

export function holdDetail(i: HoldInput): HoldDetail {
  const scope = i.scope ?? HOLD_SCOPE;
  const rule = i.afterRequest ?? HOLD_AFTER_REQUEST;
  const row = i.row;
  const inPlay = scope === 'notes' && i.origins !== undefined && i.origins !== 'unknown'
    ? i.own.deposits.filter((d) => (i.origins as ReadonlySet<string>).has(d.leaf))
    : i.own.deposits;
  // a deposit sent and not on chain: it holds until a synced row is HOLD_UNLANDED_SECONDS past its sending (then it
  // never landed). Under 'notes' it funds no note yet and holds nothing
  const onItsWay = scope === 'notes' ? [] : i.own.pending.filter((p) => !row || p.rowAfter === null || row.unixTs < Math.max(p.sentAt, p.rowAfter ?? 0) + HOLD_UNLANDED_SECONDS);
  const pending = onItsWay.length;
  const need = i.amount + i.params.F;
  let pool: HoldPool | null = null;
  const requestFrom = i.requestSeenAt !== undefined && rule === 'never-ready' ? i.requestSeenAt - REQUEST_LOOKBACK_SECONDS : null;
  // review L4: a deposit on its way, sent after the request, is said to be after it from the start (not only once a
  // row shows it): the screen never offers to wait for a payment that waiting cannot make ready
  const pendingAfterRequest = requestFrom !== null && onItsWay.some((p) => p.sentAt >= requestFrom);
  const deposits = inPlay.map((d) => {
    const draw = holdDraw(i.key, d.x);
    const afterRequest = requestFrom !== null && d.time >= requestFrom;
    // a deposit the row does not hold yet: nobody is counted after it and its time has not run (as seen from the row)
    if (!row || !before(d.g, d.idx, row.tree, row.count)) return { deposit: d, draw, others: 0, countDone: false, timeDone: false, pastRange: false, afterRequest, ready: false };
    pool ??= isIndex(i.pool) ? i.pool : holdPool(i.pool, [...i.own.addresses], i.own.links ?? [], i.params.depositFeeBps);
    const others = othersAfter(pool, d, row, need);
    const countDone = others >= draw.k;
    const timeDone = row.unixTs >= d.time + draw.waitSeconds;
    return { deposit: d, draw, others, countDone, timeDone, pastRange: row.unixTs >= d.time + HOLD_SPREAD_SECONDS, afterRequest, ready: countDone && timeDone && !afterRequest };
  });
  return { deposits, pending, pendingAfterRequest, ready: pending === 0 && deposits.every((d) => d.ready) };
}

/**
 * D60 (founder 2026-11-27): the user's deposits that are NOT tied to `destination` by the address graph. A deposit is
 * tied to a destination when the destination is the wallet that made it: the chain shows that wallet on the deposit
 * and on the withdrawal, whatever the time between the two, so holding that withdrawal hides nothing. The hold of a
 * withdrawal to `destination` is computed on what this returns: it is exempt exactly when every deposit in its hold,
 * or on its way, is tied to it; one deposit that is not holds the whole withdrawal.
 *
 * D61 (founder 2026-11-27): the wallet that FUNDED the deposit wallet is NOT tied and stays held like any payee. A
 * receiver can make itself the first funder of a wallet nobody funded yet with one small transfer, and would then be
 * paid outside the hold (test/firstFunderMade.test.ts; reports/run2-hold.md part 5). D60 is this function and
 * nothing more: the wallet that made the deposit.
 */
export function ownNotTiedTo(own: HoldInput['own'], destination: string): HoldInput['own'] {
  const tied = (w: string | undefined) => w !== undefined && w === destination;
  return { ...own, deposits: own.deposits.filter((d) => !tied(d.wallet)), pending: own.pending.filter((p) => !tied(p.wallet)) };
}

/** The hold of a payment as a screen may show it. */
export function holdStatus(i: HoldInput): HoldView {
  return holdView(holdDetail(i));
}

/** What a screen may show of a hold computed in full: the state and the public count, never a draw. */
export function holdView(d: HoldDetail): HoldView {
  // the count shown is the one after the user's newest deposit in play (the smallest), held or not: public either way
  const others = d.deposits.length ? Math.min(...d.deposits.map((x) => x.others)) : d.pending ? 0 : HOLD_COUNT_MAX;
  const afterRequest = d.pendingAfterRequest || d.deposits.some((x) => x.afterRequest);
  // D59: old money, said only when it is certain whatever the draws (every deposit in play past the whole range)
  const oldMoney = !d.ready && d.pending === 0 && !afterRequest && d.deposits.length > 0 && d.deposits.every((x) => x.pastRange);
  return {
    state: d.ready ? 'ready' : 'held',
    others: d.pending ? 0 : others,
    of: HOLD_COUNT_MAX,
    held: d.pending + d.deposits.filter((x) => !x.ready).length,
    afterRequest,
    ...(oldMoney ? { oldMoney: true as const } : {}),
  };
}

/* ---------------- D63: the arrival estimate of a queued payment (display only) ---------------- */

/** What a screen may say of when a queued payment leaves. `days`: null when there is no estimate. */
export interface HoldEstimate {
  /** whole days from the row: the payment should leave within about this many; at least the time cap in days */
  days: number | null;
  /** the wallet groups able to pay the amount that added money in the window before the row (public, anyone counts it) */
  able: number;
}

/**
 * D63 (founder 2026-11-28): "an arrival estimate" for a payment the wallet queues. It must not show the secret draws to
 * a person looking at the screen, nor the user's deposit, so it is built from PUBLIC data that does not depend on the
 * user at all: the constants, the amount, and the pool's deposits below the row. Inputs, and only these: no key, no own
 * deposit, no own address, no link the wallet read for its own wallets, no count since the user's deposit. Anyone who
 * knows the amount and reads the chain computes the same figure at the same row.
 *
 * The rule: `able` is the number of wallet groups (by the public first funder, guard.crowdGroups with no own address)
 * with a deposit below the row in the last HOLD_ESTIMATE_WINDOW_SECONDS and able to pay `need` from all their deposits
 * below the row. From any moment, a hold needs at most HOLD_COUNT_MAX more such groups and at most
 * HOLD_SPREAD_SECONDS more time, whatever its draws and whenever the deposit was made. At the window's rate the groups
 * take HOLD_COUNT_MAX x window / able; so `days` = the larger of that and the time cap, rounded up to whole days. An
 * ESTIMATE, not a bound: arrivals vary, a group may split or merge, and traffic changes. Under HOLD_ESTIMATE_MIN_ABLE
 * groups it gives none (null): a rate read from one to four arrivals says nothing.
 *
 * Display only: the hold never reads it (holdDetail takes no part of it), and no wait changes with it. The time cap
 * stays fixed (constants.HOLD_SPREAD_SECONDS, D63).
 */
export function holdEstimate(deposits: readonly PoolDeposit[], row: GuardRow | undefined, need: bigint, depositFeeBps: bigint | undefined): HoldEstimate {
  if (!row) return { days: null, able: 0 };
  const groups = crowdGroups(deposits, [], []);
  const from = row.unixTs - HOLD_ESTIMATE_WINDOW_SECONDS;
  const sum = new Map<string, bigint>();
  const recent = new Set<string>();
  for (const d of deposits) {
    if (!belowRow(d, row)) continue;
    sum.set(d.address, (sum.get(d.address) ?? 0n) + mintedValue(d.door, depositFeeBps));
    if (d.time > from) recent.add(d.address);
  }
  const able = new Set<string>();
  for (const a of recent) if ((sum.get(a) ?? 0n) >= need) able.add(groups.key(a));
  const n = able.size;
  if (n < HOLD_ESTIMATE_MIN_ABLE) return { days: null, able: n };
  const day = 86_400;
  const cap = Math.ceil(HOLD_SPREAD_SECONDS / day);
  const count = Math.ceil((HOLD_COUNT_MAX * HOLD_ESTIMATE_WINDOW_SECONDS) / (n * day));
  return { days: Math.max(cap, count), able: n };
}

/* ---------------- D65: a request paid with money added after it (the one decision point) ---------------- */

/** What a screen, or the web queue, knows when it would pay a request. */
export interface RequestFunding {
  /**
   * The payment answers a request this device was shown: a payment request, a partner's checkout or funding tab. A
   * move between the user's own balances is NOT one: the caller made that request itself (ownRequest, never seen).
   */
  request: boolean;
  /** It would first add money to this balance: a deposit planned for this very payment (the Send card's one go, the
   *  frame's funding tab). */
  addsMoney?: boolean;
  /** The hold says money in play was added after the request was first seen (HoldView.afterRequest). */
  afterRequest?: boolean;
}

export type RequestFundingVerdict = { verdict: 'pay' } | { verdict: 'refuse'; reason: 'money-after-request' };

/**
 * D65 (founder 2026-11-28, OPEN; constants.HOLD_MONEY_AFTER_REQUEST says the whole case, with its figures): may this
 * payment to a request be offered, queued or funded, when money added after the request would pay it? D47 makes
 * such money never ready for that request and D64 sends nothing to someone else before its hold ends, so today the
 * answer is 'refuse' (reading (a), the interim): no queue, no deposit for it, and the screen says that to pay a
 * request privately the money must already be in the balance before the request.
 * Every screen and the web queue ask HERE, and only here; the coming solution changes this function and the constant,
 * not the screens. Pure, no I/O. With the request rule 'as-any-deposit' (D45's other reading, the legacy test setups)
 * money added after a request pays it like any money, so nothing is refused.
 */
export function requestFunding(x: RequestFunding): RequestFundingVerdict {
  if (!x.request || HOLD_AFTER_REQUEST !== 'never-ready') return { verdict: 'pay' };
  if (!x.addsMoney && !x.afterRequest) return { verdict: 'pay' };
  switch (HOLD_MONEY_AFTER_REQUEST) {
    case 'refuse':
      return { verdict: 'refuse', reason: 'money-after-request' };
  }
}

/* ---------------- HOLD_SCOPE 'notes': where a note's money comes from ---------------- */

export interface OriginNote {
  /** the note's commitment (leaf), hex */
  cm: string;
  /** its nullifier, hex, once the wallet knows it */
  nf?: string;
  /** a deposit note (its leaf is the deposit's) */
  deposit: boolean;
}

/**
 * The deposits a note's money comes from, by the leaves of those deposits: a deposit note is its own origin; a note a
 * payment made (a change, a merge) has the origins of the own notes that payment spent; a note someone else paid has
 * none. 'unknown' when the payment that made the note is not in the synced data, or when an own note has no nullifier
 * recorded (its spending could not be recognised): the caller then holds on every deposit of the user.
 */
export function noteOrigins(notes: readonly OriginNote[], vjs: readonly { nf1: string; nf2: string; cm1: string; cm2: string }[]): (cm: string) => ReadonlySet<string> | 'unknown' {
  const byCm = new Map(notes.map((n) => [n.cm, n]));
  const byNf = new Map(notes.filter((n) => n.nf).map((n) => [n.nf!, n]));
  const blind = notes.some((n) => !n.nf);
  const made = new Map<string, { nf1: string; nf2: string }>();
  for (const e of vjs) { made.set(e.cm1, e); made.set(e.cm2, e); }
  const memo = new Map<string, ReadonlySet<string> | 'unknown'>();
  const of = (cm: string, depth: number): ReadonlySet<string> | 'unknown' => {
    const had = memo.get(cm);
    if (had) return had;
    let out: ReadonlySet<string> | 'unknown';
    const n = byCm.get(cm);
    if (n?.deposit) out = new Set([cm]);
    else {
      const e = made.get(cm);
      if (!e || blind || depth > 10_000) out = 'unknown';
      else {
        const acc = new Set<string>();
        let unknown = false;
        for (const nf of [e.nf1, e.nf2]) {
          const src = byNf.get(nf);
          if (!src) continue;
          const o = of(src.cm, depth + 1);
          if (o === 'unknown') unknown = true; else for (const x of o) acc.add(x);
        }
        out = unknown ? 'unknown' : acc;
      }
    }
    memo.set(cm, out);
    return out;
  };
  return (cm) => of(cm, 0);
}

/** the origins of several notes together: the union, or 'unknown' when any is */
export function originsOf(cms: readonly string[], origins: (cm: string) => ReadonlySet<string> | 'unknown'): ReadonlySet<string> | 'unknown' {
  const acc = new Set<string>();
  for (const cm of cms) {
    const o = origins(cm);
    if (o === 'unknown') return 'unknown';
    for (const x of o) acc.add(x);
  }
  return acc;
}
