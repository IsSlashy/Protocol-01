/**
 * Pool constants of the value pool, tree mode (SPEC-DELTA-V2-VALUE 7.6, 1.2, 6)
 * and the five-minute parameters (founder 2026-09-28). Everything time-related
 * is a parameter (PoolParams), never a constant baked into a proof.
 */

export const LAMPORTS_PER_SOL = 1_000_000_000n;

/** Flat fee F of every VJS (D-V11, tree mode). */
export const F = 650_000n;
/** Smallest exit payout (tree mode). */
export const V_EXIT = 1_600_000n;
/** Exit grid: 0.0001 SOL. */
export const EXIT_GRID = 100_000n;
/** Exit payouts are below 2^40. */
export const V_OUT_LIMIT = 1n << 40n;
/** Smallest created note (tree mode, public input 37). */
export const V_MIN = 2_250_000n;
/** Per-note cap (D-V6). */
export const C_NOTE = 10_000_000_000n;
/** kappa: what a deposit pays to the fee pot. */
export const KAPPA = 469n;
/** Deposit doors (7.6): 0.005 SOL to 5 SOL, 1-2-5. 0.001 and 0.002 are refused. */
export const DOORS: readonly bigint[] = [
  5_000_000n, 10_000_000n, 20_000_000n, 50_000_000n, 100_000_000n,
  200_000_000n, 500_000_000n, 1_000_000_000n, 2_000_000_000n, 5_000_000_000n,
];
/** The v1 native-SOL pools whose notes migrate_v1 moves into v2 (founder 2026-10-04 points 3 and 4); no send takes a v1 path. */
export const V1_POOL_DENOMINATIONS: readonly bigint[] = [100_000_000n, 1_000_000_000n, 10_000_000_000n];

/** Commitment tree depth (2^22 positions). */
export const TREE_DEPTH = 22;
/** Profile V61 shape (F_p^4, q = 61, grinding 20; lane ext4, v2/compact-v2 ProfileV61). */
export const PROOF_BYTES_V61 = 230_144;
export const RECORD_BYTES = 1_344;
export const BUFFER_HEADER_BYTES = 64;
export const BUFFER_BYTES = 232_896;
export const PAYLOAD_BYTES = PROOF_BYTES_V61 + 2 * RECORD_BYTES; // 232,832
export const CHUNK_BYTES = 3_840;
export const CHUNKS = 61;
export const LAST_CHUNK_BYTES = PAYLOAD_BYTES - (CHUNKS - 1) * CHUNK_BYTES; // 2,432
export const FRAGMENTS = 16;
export const CIRCUIT_ID = 8;
/** The wasm prover's profile code of V61 (v2/wasm `Profile::from_code`; 48 and 36 are refused). */
export const PROFILE_V61 = 61;
/** Public inputs: 40 felts. */
export const PUBLIC_FELTS = 40;
/** Witness bytes of the wasm codec (v2/wasm/src/codec.rs). */
export const WITNESS_BYTES = 8 * (4 + 2 * (4 + 1 + 12 + 5 + 4 + 1 + 4 + 8 + 8 + 8 + 1 + 4 * TREE_DEPTH) + 2 * (2 + 4 + 8 + 8) + 1);

/** Wallet guard (D-V12 and principal goal (b)). */
export const GUARD_THRESHOLD = 20;
/** Window over which the sender's own deposits are checked [E: 7 days]. */
export const GUARD_WINDOW_SECONDS = 7 * 24 * 3600;
/**
 * WP10f item 3 (forensics pass 2, L3 and L4: the payer knows when it paid, and the payee's withdrawal was the only exit
 * in its window): the user's own withdrawal of a private balance that received payments leaves only once at least
 * EXIT_CROWD_MIN + U{0..EXIT_CROWD_SPREAD} withdrawals to other wallets landed since the latest payment received (drawn
 * once per received payment, from a wallet secret): never alone in its window, placed uniformly among the next 40.
 * Constants of the core (point 64), chosen by measurement (test/wp10f.measure.test.ts). Point 84 bounds the wait.
 */
export const EXIT_CROWD_MIN = 1;
export const EXIT_CROWD_SPREAD = 39;
/**
 * Point 84 (founder 2026-10-07): the user's own withdrawal waits for the guard at most about 10 minutes. It leaves at
 * the latest at a time limit after the click, drawn per withdrawal uniformly in [OWN_EXIT_CAP_MIN_SECONDS,
 * OWN_EXIT_CAP_MAX_SECONDS] (the CSPRNG), so that the limit is not a fixed tell. Constants of the core (point 64): no
 * caller sets them.
 * D50 (founder 2026-11-19): this limit ends the wait of the exit guard only. Money just added is under the hold
 * (HOLD_* below) whoever is paid, and no time limit releases it: the limit applies to money past its hold, and to a
 * withdrawal the user forced behind the confirmation.
 */
export const OWN_EXIT_CAP_MIN_SECONDS = 8 * 60;
export const OWN_EXIT_CAP_MAX_SECONDS = 12 * 60;
/**
 * D49 (founder 2026-11-10): how many other wallet groups the user's own withdrawal waits for since the user's latest
 * deposit (the guard's 'timing' check). It was the fixed public threshold (19 others): a reader of the chain counted
 * 19 groups back from the withdrawal's public bound and named the deposit wallet (frontier run, reports/run2-hold.md).
 * It is now a secret draw per deposit, OWN_EXIT_COUNT_MIN + U{0..OWN_EXIT_COUNT_SPREAD} (1 to 40, the range of the
 * hold's count), from the same wallet secret as the hold and the deposit's X under its own tag (hold.ownExitDraw). The
 * time limit above is unchanged: it still ends the wait, and at low traffic it is what ends it. Constants of the core.
 * D50: kept. For money past its hold the 'timing' check still runs, and a fixed count there would bring the
 * count-back for those withdrawals back.
 */
export const OWN_EXIT_COUNT_MIN = 1;
export const OWN_EXIT_COUNT_SPREAD = 39;
export const OWN_EXIT_COUNT_MAX = OWN_EXIT_COUNT_MIN + OWN_EXIT_COUNT_SPREAD;

/**
 * The hold on money just added (finding F12; founder D39, D43 to D49 of 2026-11-10; src/hold.ts). After each
 * deposit of the user the wallet holds its payments until BOTH: a secret count of other wallet groups able to pay the
 * amount added money after that deposit, HOLD_COUNT_MIN + U{0..HOLD_COUNT_SPREAD} (1 to 40, D48; it was 1 to 20 under
 * D40: next to the time rule that left the passive receiver at about 9 % at 1.43 to 3.58 deposits a day, 1 to 40
 * brings it to about 5 %, simulation of 2026-11-10, reports/run2-hold.md part 1b); and a
 * secret time has passed since the deposit, uniform in [0, HOLD_SPREAD_SECONDS). Both are drawn once per deposit from
 * a wallet secret (keys.holdKey) and the deposit's X, read at the checkpoint row the proof names, and never shown.
 * Constants of the core (point 64): no caller sets them, and none is ever computed from chain data (D43: a wait that
 * shortens when the chain looks busy can be bought by a receiver who deposits itself; logs/f12/attack, 2026-11-10).
 */
export const HOLD_COUNT_MIN = 1;
export const HOLD_COUNT_SPREAD = 39;
/** the largest count the hold can ask for: the "40" of "N of 40" (D42, D48) */
export const HOLD_COUNT_MAX = HOLD_COUNT_MIN + HOLD_COUNT_SPREAD;
/**
 * D44: the range of the secret time at launch, 7 days. Set by the team per release, the same for everyone.
 * D63 (founder 2026-11-28): this is the hold's FIXED time cap (a deposit's time part ends at most this long after it).
 * It is lowered only by a founder decision taken on off-chain evidence of real users (the D62 study's guide lines:
 * about 100 able deposits a day for 1 day, about 1,000 for 6 hours; reports/run2-hold-adaptive.txt 4.5). No code may
 * read the traffic rate, or any other chain data, to change it: a receiver who floods the pool with its own deposits
 * would then switch the hold off for everyone (99.88 % at 1.43 real able deposits a day, same study, 4.2 (c)).
 */
export const HOLD_SPREAD_SECONDS = 7 * 24 * 3600;
/**
 * D63 (founder 2026-11-28): the arrival estimate of a queued payment (hold.ts holdEstimate). DISPLAY ONLY: nothing in
 * the hold reads it, and it changes no wait. It reads the public traffic of the last HOLD_ESTIMATE_WINDOW_SECONDS
 * (the wallet groups able to pay the amount that added money then) and never the user's deposits, their times, the
 * count since them or the draws. Under HOLD_ESTIMATE_MIN_ABLE such groups it gives no estimate.
 */
export const HOLD_ESTIMATE_WINDOW_SECONDS = 7 * 24 * 3600;
export const HOLD_ESTIMATE_MIN_ABLE = 5;
/**
 * What a deposit in its hold holds (founder D46: the whole balance). 'balance': every payment of the
 * wallet, whichever notes it spends: the chain does not show which notes a payment spends, so a payment minutes after
 * the user's own deposit is matched to it by time even when it spends older money. 'notes': only a payment that
 * spends that deposit's note or a note made from it (its change); money that was ready stays ready.
 */
export const HOLD_SCOPE: 'balance' | 'notes' = 'balance';
/**
 * D45, the request rule (founder D47: never ready). The payee knows when it asked. 'never-ready':
 * a deposit made after the wallet first saw a request (less REQUEST_LOOKBACK_SECONDS) never becomes ready for THAT
 * request, whatever it waits (simulation of 2026-11-10, reports/f12-floor-attack.md 4.7: the deposit's own time gives
 * the payer away, the wait after it changes nothing); only money added before the request pays it (since D64 no forced
 * send pays a request; what the screens do about it is D65, HOLD_MONEY_AFTER_REQUEST below).
 * 'as-any-deposit': such a deposit is held like any other and no more.
 */
export const HOLD_AFTER_REQUEST: 'never-ready' | 'as-any-deposit' = 'never-ready';
/**
 * D65 (founder 2026-11-28, OPEN): a payment to a request made with money added AFTER this device first saw the request
 * (a checkout, the partner frame's funding tab, a request opened before a top-up). D47 (HOLD_AFTER_REQUEST above) makes
 * that money never ready for that request, and D64 sends no payment to someone else before its hold ends, so such a
 * payment can never leave. A receiver that knows when it asked names the payer's deposit by its time whatever the
 * payment waits for afterwards: 99.6 % at 1.43 able deposits a day, 77.8 % at 100 a day (simulation of 2026-11-10,
 * reports/f12-floor-attack.md 4.7). Offered to the founder: (a) refuse and explain, (b) pay at once with a plain line,
 * (c) queue anyway; answer: none of them, find a solution (a study lane looks for one that changes who funds the
 * deposit or when the money enters). INTERIM (hold part 6, the lead's go of 2026-11-28): 'refuse', reading (a): no
 * queue and no deposit is offered for such a payment, and the screen says why. Not built on purpose: queueing it like
 * any deposit (D45's 'as-any-deposit'), since 4.7 shows the wait adds the delay without the protection.
 * Read only by hold.ts requestFunding, the ONE decision point the screens and the web queue ask: the coming solution
 * plugs in there, and changes this value, by a founder decision only.
 */
export const HOLD_MONEY_AFTER_REQUEST: 'refuse' = 'refuse';
/**
 * A deposit the wallet sent that no synced row shows yet holds the wallet's payments too (it is public as soon as it
 * lands). One that is still not on chain when a synced row is this many seconds past its sending never landed (a
 * deposit transaction is valid for about a minute) and holds nothing.
 */
export const HOLD_UNLANDED_SECONDS = 900;
/**
 * The forced send (D39): the exact sentence a caller hands back, with the plan's id and a reason, to send a held
 * payment now. It says what the user was told. No flag, no default: nothing sends a held payment by accident.
 * Part 5 (2026-11-27, D59): "the money I added", no longer "just added": a large payment from OLD money is held too
 * (no cap), and the sentence the user ticks must be true of it as well.
 * D64 (founder 2026-11-28): the sentence forces the user's OWN money only (a withdrawal to the connected wallet or an
 * own deposit wallet, a move between own balances; wallet/core.ts mayForce). A payment to someone else is never
 * forced: it waits in the wallet's queue until its hold ends.
 */
export const HOLD_FORCE_ACK = 'send now: this payment can be matched to the money I added';

/** Backups (SD 9 backups items 3 and 4). */
export const BACKUP_WARN_LAMPORTS = 100_000_000n;
export const BACKUP_WARN_SECONDS = 24 * 3600;
export const BACKUP_BLOCK_LAMPORTS = 1_000_000_000n;

/** Retries (SD 8 "Forced retries"): at most two automatic retries, three attempts per request. */
export const MAX_AUTO_RETRIES = 2;
export const MAX_ATTEMPTS_PER_REQUEST = 3;
/** Recoverable mode: attempt index is a u8 (R2): a 256th attempt is refused. */
export const MAX_ATTEMPT_INDEX = 255;
/**
 * restore-attempts 2026-10-16 (verify4 F5): the words alone look for an own output at every attempt index when its VJS
 * spends a note the wallet knows. A link redemption spends the link's note, which the holder's words do not name: it
 * is looked for at the first REDEEM_ATTEMPTS indices only, so a redemption at a later index is refused.
 */
export const REDEEM_ATTEMPTS = 16;

/** Pool parameters: configuration, never circuit constants. */
export interface PoolParams {
  /** asset index a */
  a: bigint;
  F: bigint;
  V_min: bigint;
  V_exit: bigint;
  C_note: bigint;
  doors: readonly bigint[];
  /** epoch length E in slots (five-minute decision: 750) */
  epochSlots: number;
  /** discreet window W = 2E in slots */
  windowSlots: number;
  /** slot duration in milliseconds (400 on Solana) */
  slotMs: number;
  /** maturity of a fresh deposit in seconds (at most 300, founder) */
  maturitySeconds: number;
  /** speed2-2026-10-15: the chain's maturity parameter P(8) in seconds, for the screens' wait only; absent = maturitySeconds */
  chainMaturitySeconds?: number;
  /** era and current tree */
  era: bigint;
  g: bigint;
  /** treasury fee on a deposit, basis points (config; founder points 30 and 34: 100 at launch); absent = 0 */
  depositFeeBps?: bigint;
  /** the D-V13 claims switch (P_CLAIMS = 1); absent = off. On: every VJS names a PK (WP10d point 60 (b)) */
  claimsOn?: boolean;
}

/** The treasury fee of a deposit of `door` lamports, rounded up as the program does (value_pool::deposit_fee). */
export function depositFee(door: bigint, bps: bigint | undefined): bigint {
  const b = bps ?? 0n;
  return (door * b + 9_999n) / 10_000n;
}

/** The value of the note a deposit of `door` mints: door - fee. */
export function mintedValue(door: bigint, bps: bigint | undefined): bigint {
  return door - depositFee(door, bps);
}

export const DEFAULT_POOL_PARAMS: PoolParams = {
  a: 0n,
  F,
  V_min: V_MIN,
  V_exit: V_EXIT,
  C_note: C_NOTE,
  doors: DOORS,
  epochSlots: 750,
  windowSlots: 2_250, // W = 3E (WP10c, founder point 51)
  slotMs: 400,
  maturitySeconds: 300,
  era: 0n,
  g: 0n,
};
