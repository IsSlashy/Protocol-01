/**
 * The part of the client core (lane wp9core, @protocol-01/pool-core, COORD wp9core-api.md) the classic screens call,
 * as local types with the core's own names and shapes (packages/pool-core/src/wallet/types.ts, guard.ts, routing.ts
 * on branch v2-wp9core). The web app does not import the package here; the integration wires the real wallet in
 * lib/pay-v2/wire.ts. `planDeposit` is the note's name for a standing-target top-up (planTopUp is its pure helper);
 * the scheduled send of a payment takes its doors from `planPaymentTopUp` alone (at most two doors, one VJS).
 */

export interface GuardReason {
  code: string;
  blocking: boolean;
  crowd?: number;
  detail: string;
}

export interface GuardVerdict {
  verdict: "send" | "discreet" | "hold";
  /** the smallest crowd any check found (distinct funding addresses) */
  crowd: number;
  threshold: number;
  reasons: GuardReason[];
  /** expected wait at the current entry rate; null when the rate is zero */
  waitSeconds: number | null;
  youngNote: boolean;
  /** point 82: a send whose crowd is small leaves anyway; the screen shows the short notice */
  notice?: boolean;
  /**
   * The hold on money just added (founder D39 to D49; pool-core hold.ts HoldView): what a screen may show of it. Absent
   * for the user's own withdrawal. With verdict 'hold' and state 'held', the payment waits for the hold (the queue,
   * D63); only the user's own money is forced (D64).
   */
  hold?: HoldView;
  /**
   * D60 (founder 2026-11-27): a withdrawal to the wallet that made every deposit now in its hold. The hold does not
   * apply to it (`hold` is then the hold of the user's other deposits, 'ready'); the exit guard and its time limit
   * decide, as before D50. Never set for a funder, an address paid before, or the connected wallet as such.
   */
  holdExempt?: "deposit-wallet";
  /** D39: the user forced this held payment (prepare's forceHeld); it leaves with the notice */
  forced?: boolean;
  /**
   * pool-core, repair 2026-11-19 (sec H1): a payout of the own-withdrawal class. 'own': the connected wallet or one of
   * the user's deposit wallets: the user's own money, the one payout that can be taken back before its hold ends
   * (D64). 'linked': an address this balance paid before, or the funder of a deposit wallet: it may be somebody
   * else's, and gets the hold as well as the exit guard; it is never forced (D64).
   */
  ownExit?: "own" | "linked";
  /** a held 'linked' payout the exit guard holds too: forced, it still waits for that guard (withdraw with forceHeld) */
  exitHeld?: boolean;
}

/**
 * pool-core's HoldView, by its own names. `others` of `of` is public chain data (anyone counts it). It carries no draw:
 * not the count the wallet waits for, not the time, not which of the two is missing. lib/pay-v2/hold.ts decides what
 * of it reaches a screen.
 */
export interface HoldView {
  state: "ready" | "held";
  others: number;
  /** the most the hold can ask for (pool-core HOLD_COUNT_MAX), never the count it asks for */
  of: number;
  held: number;
  /** money was added after the request this payment answers: waiting never makes it ready for that request */
  afterRequest: boolean;
  /** review F1: the count was taken for this amount plus what this balance already sent to the same address */
  summed?: true;
  /**
   * D59: held although every deposit is older than the whole time range: what is missing is the count for this amount
   * (pool-core HoldView.oldMoney; it tells no draw). The screens then say that the amount is what holds the payment
   */
  oldMoney?: true;
}

/**
 * D63: pool-core HoldEstimate. `days`: the queued payment should leave within about this many whole days (at least the
 * time cap); null: no estimate. `able`: the public count the figure comes from. Neither tells a draw or the deposit.
 */
export interface HoldEstimate {
  days: number | null;
  able: number;
}

/** D39: what prepare needs to send a held payment now (pool-core ForceHeld): the exact sentence, this plan's id, a reason */
export interface ForceHeld {
  ack: string;
  planId: string;
  reason: string;
}

export interface Route {
  route: "v1" | "v2" | "refused";
  reason?: string;
  v1NoteId?: string;
  needsDeposit?: boolean;
  migration?: { v1NoteId: string; residual: string };
}

/**
 * Where a payment goes (core PayTo): a Styx request, a public Solana address (a payout), or a payment link (SD 4.5;
 * WP10e point 63, a bearer link): the payer's wallet draws a one-time key that travels inside the link, so whoever
 * holds the link can claim it, once, and no wallet of the payee appears on chain; unclaimed, the payer takes it back
 * after expiry (core default 216,000 slots). The payer still sees when it is claimed.
 */
export type Payee =
  | { kind: "request"; text: string }
  | { kind: "address"; address: string }
  // a Styx static address (founder 2026-10-07): an internal payment, the payee found by its X-Wing record
  | { kind: "static"; text: string }
  | { kind: "claim"; expiresInSlots?: number };

export interface PaymentPlan {
  id: string;
  route: Route;
  amount: bigint;
  to: Payee;
  guard: GuardVerdict;
  fee: bigint;
  abandonLamports: bigint;
  youngNoteWarning?: string;
  /**
   * WP10d point 54: the address is one of the user's deposit wallets or funded one (prepare needs confirmSelfLink).
   * fix3: 'funders-unknown', the funders of the deposit wallets in `wallets` could not be read, so the check could not
   * run (prepare needs confirmSelfLink too).
   */
  selfLink?: { kind: "own-deposit-wallet" | "funder" | "funders-unknown"; address: string; wallets?: string[] };
  /** WP10d point 58: an exact exit its amount gives away (prepare needs confirmExactExit), and the standard-part plan */
  exactExit?: "not-standard" | "equals-received";
  /** WP10e item 4: the shifted exit (total on the 0.0001 SOL grid, kept private or topped up from the rest of the balance) */
  dilution?: { pieces: bigint[]; kept: bigint; total: bigint; topUp: bigint; noOtherBalance: boolean };
  /** WP10d point 59 (warn only): the requester could link this payment by time to a deposit made after the request */
  requestTime?: { ownDepositsAfter: number; othersSince: number; threshold: number };
}

export interface PreparedPayment {
  plan: PaymentPlan;
  proofStartedAt: number;
  cancel(): void;
}

export interface SendResult {
  planId: string;
  attempts: number;
  slot: bigint;
  /** a claim payment: the link the payer hands the payee off chain ('styx-claim:...'); it carries the amount */
  claimLink?: string;
  /** xlock2: a link payment locked to an X account: the locked text ('styx-lock:...') its short link holds */
  lockedLink?: string;
  /** privacy-2026-11 fix 10: a claim or a take-back: what reached the private balance (the link's amount less the fee) */
  credited?: bigint;
}

/** xlock2-2026-10-18: one lock drawn by the sender before it pays (pool-core xlock.ts LockDraft) */
export interface LockDraftView {
  readonly integrator: string;
  readonly lockId: Uint8Array;
  readonly salt: Uint8Array;
  readonly k2: Uint8Array;
}

/** the worker's answer to a lock put or cancel (pool-core xlock.ts XLockOutcome), or 'error' when none came */
export type XLockOutcomeView =
  | "refused" | "stored" | "deleted" | "released" | "missing" | "taken" | "wrong-account" | "unknown-account"
  | "x-refused" | "full" | "busy" | "no-app" | "error";

export interface BackupState {
  backedLamports: bigint;
  unbackedLamports: bigint;
  notInOnlineCopyLamports: bigint;
  lastBackupAt: number | null;
  warning: boolean;
  blockNewNotes: boolean;
}

export interface BalanceView {
  totalLamports: bigint;
  v1: { notes: { id: string; lamports: bigint }[]; lamports: bigint };
  // secondsLeftMin (fix/maturity-display 2026-10-15): the earliest case when the wait is shown as a range
  v2: { ready: bigint; maturing: { id: string; v: bigint; secondsLeft: number; secondsLeftMin?: number; crowd: number }[]; lamports: bigint };
  backup: BackupState;
}

export interface PoolParamsView {
  F: bigint;
  V_min: bigint;
  V_exit: bigint;
  C_note: bigint;
  doors: readonly bigint[];
  /** treasury fee on a deposit, basis points (founder points 30 and 34); absent = 0 */
  depositFeeBps?: bigint;
}

export interface DepositPlan {
  pieces: bigint[];
  spreadSeconds: number[];
}

export interface DepositSigner {
  address: string;
  sendDeposit(door: bigint, x: Uint8Array): Promise<string>;
  /** several doors under one wallet approval, one transaction each (founder 2026-10-04 point 22) */
  sendDeposits?(items: { door: bigint; x: Uint8Array }[]): Promise<string[]>;
  /** WP10d point 54: the wallets that funded this deposit wallet (kept in the local vault only) */
  funders?(): Promise<string[]>;
  /**
   * privacy-2026-11 fix 2: the SOL this deposit wallet holds, read at the click only (with the deposit's own reads),
   * so a drawn door never asks more than the wallet can pay while a smaller one fits
   */
  lamports?(): Promise<bigint>;
}

/** WP10d point 58, WP10e item 4: the shifted withdrawal, a discreet exit at a random moment, the rest kept private */
export interface DilutedExitView {
  address: string;
  amountLamports: bigint;
  confirmSelfLink?: boolean;
  onSchedule?: (startsAt: number[]) => void;
  onPiece?: (k: number, r: SendResult) => void;
}

/** what a short link carries (pool-core ShortLinkKind) */
export type ShortLinkKindView = "address" | "request" | "claim";

export interface StyxWalletView {
  balance(): BalanceView;
  poolParams(): PoolParamsView;
  /** `requestSeenAt` (D45): unix seconds the page first saw the request this payment answers, when it saw it before the balance did */
  /** `ownRequest` (review F6): a request this device made for a move between the user's own balances: no request sight (pool-core) */
  planPayment(o: { to: Payee; amountLamports: bigint; source?: "v2-balance" | "public-wallet" | "v1-note" | "auto"; requestSeenAt?: number; ownRequest?: boolean }): PaymentPlan;
  /**
   * `forceHeld` (D39): sends a payment the hold holds, now, after the user confirmed the dialog (lib/pay-v2/hold.ts
   * forceHeldFor). The plan to send is the one prepare returns.
   */
  prepare(plan: PaymentPlan, o?: { confirmSelfLink?: boolean; confirmExactExit?: boolean; forceHeld?: ForceHeld }): Promise<PreparedPayment>;
  /**
   * The hold on money just added with no payment at hand (pool-core moneyHold): local, no read. Absent: an older core,
   * the screens show no hold line.
   */
  moneyHold?(o?: { amountLamports?: bigint }): HoldView;
  /**
   * D63 (founder 2026-11-28): the arrival estimate of a payment of this amount that the hold holds (pool-core
   * holdEstimate): from public data that does not depend on this user, display only, local, no read. Absent: an older
   * core, the screens say no estimate.
   */
  holdEstimate?(o: { amountLamports: bigint }): HoldEstimate;
  /** D45: the wallet saw this payment request now (or at `at`, unix seconds); kept on the device only */
  requestSeen?(text: string, at?: number): number;
  /** WP10d point 58, WP10e item 4: withdraw the shifted amount (absent: the screen offers the exact exit after the warning only) */
  exitDiluted?(o: DilutedExitView): Promise<{ pieces: bigint[]; kept: bigint; results: SendResult[] }>;
  /**
   * Point 84 (founder 2026-10-07): the user's own withdrawal from the click. While the exit guard holds it, nothing is
   * proved or sent; it leaves at the latest at a time limit the core draws (8 to 12 minutes), `leavesBy` in unix
   * seconds. The plain warnings are confirmed as for prepare; `signal` cancels it while it waits.
   */
  withdraw?(o: { address: string; amountLamports: bigint; confirmSelfLink?: boolean; confirmExactExit?: boolean; forceHeld?: ForceHeld; signal?: AbortSignal; onHold?: (h: { leavesBy: number }) => void }): Promise<SendResult>;
  /**
   * framedesign-2026-10-20 (founder: a partner balance withdraws to the user's own wallet): this address is the user's
   * own wallet, so a payout to it is the user's own withdrawal, with every protection that keeps (the exit guard's wait,
   * the exact-amount check and the shifted withdrawal); pool-core's connect. Local only.
   */
  ownWallet?(address: string): void;
  /** the self-link of an address on this balance's own record (deposit wallets, their funders), local only */
  selfLinkFor?(address: string): PaymentPlan["selfLink"] | null;
  /** `xLock`: a link payment locked to an X account, its draft from xLock() (stored at the worker before the send) */
  send(pp: PreparedPayment, o?: { mode?: "immediate" | "discreet"; xLock?: LockDraftView }): Promise<SendResult>;
  /**
   * xlock2-2026-10-18 (the X lock, integrators only): before the payment, the worker resolves @handle with the
   * integrator's own X app and keeps K2 beside the salted hash of the account's id; 'stored' gives the draft to send
   * with. Absent: this build locks nothing.
   */
  xLock?(o: { integrator: string; handle: string }): Promise<{ outcome: XLockOutcomeView; draft: LockDraftView | null }>;
  /** a free link payment's sealed lock POST at the click, as a locked one's put (the same count of sealed POSTs) */
  xLockDummy?(): Promise<void>;
  /** the sender cancels a lock (by its id): nobody can claim the link from then on; the take-back works after expiry */
  cancelXLock?(lockId: Uint8Array): Promise<XLockOutcomeView>;
  createRequest(o?: { amountLamports?: bigint }): Promise<{ id: string; text: string }>;
  planDeposit?(o: { targetLamports: bigint }): DepositPlan;
  /** the doors a scheduled send deposits so that ONE VJS (two inputs, one tree) pays it; [] covered; null impossible */
  planPaymentTopUp?(o: { amountLamports: bigint; oneDoor?: boolean; maxDoorSum?: bigint }): bigint[] | null;
  /** the largest payment ONE deposit makes possible next to the notes held (sdkux-2026-10-17, the funding tab) */
  oneDoorReach?(): bigint;
  /** privacy-2026-11 fix 5: the next move of this balance into another, one VJS with a clean change; null: none now */
  moveAmount?(): bigint | null;
  /** the largest payment a top-up of at most two doors makes possible (framedesign-2026-10-20, the funding tab) */
  twoDoorReach?(): bigint;
  /** WP10f item 2: a random wait (seconds) before the next deposit of one wallet: never several doors at once */
  depositSpreadSeconds?(): number;
  /**
   * `chain` (framedesign-2026-10-20, founder: several deposits in a row, an explicit choice per funding): the doors of
   * one chained funding go back to back; any other deposit still waits out the hour (pool-core deposit)
   */
  deposit(door: bigint, signer: DepositSigner, o?: { chain?: string }): Promise<string>;
  /** every door's secrets backed up first, then one wallet approval when the signer allows it */
  depositMany?(doors: bigint[], signer: DepositSigner): Promise<string[]>;
  on(listener: (e: { kind: string }) => void): () => void;
  /** the submission route; absent or not oblivious = our relayer sees the IP when it relays */
  route?(): RouteView;
  /**
   * The receiver's static Styx address, for the Receive tab (founder point 21). wp9core-api.md lists static X-Wing
   * addresses as not built yet; absent, the tab offers the payment request alone.
   */
  address?(): string;
  /** The core's wallet.claim(linkText): the holder of a link claims it into their private balance (the link's key signs). */
  claim?(link: string): Promise<SendResult>;
  /**
   * Founder 2026-10-16: the short link (https://<site>/r#<secret>) of a request, a Styx address or a claim link, stored
   * sealed on our worker through the sealed routes; null when none could be made (no sealed route, a refusal, a network
   * failure): the screen then shows the full link alone. Absent: this build makes none. verify3 F16: a Styx address's is
   * put only with `make` (a user action, opening or copying the receive address); without it, the live one or null.
   */
  shortLink?(kind: ShortLinkKindView, text: string, o?: { make?: boolean }): Promise<string | null>;
  /**
   * The link payments this wallet made that it can take back (the vault's 'claim-refund' openings, backed up at the
   * handoff), and the take-back itself around the core's buildClaimRefund. Neither is a wallet-level call in the core
   * yet (wp9core-api.md CLAIMS); the integration wires them, and the screen says so while they are absent.
   */
  claimRefunds?(): ClaimRefundView[];
  /** option d: the deposits from a one-time address that wait for their funding (pool-core pendingOneTime), local */
  pendingOneTime?(): { id: string; door: bigint; address: string; sentAt: number }[];
  refundClaim?(id: string): Promise<SendResult>;
  /**
   * The private balance's sync with the pool, run in the background once the balance is open (hotfix 2026-10-07: it
   * never holds a dialog or a screen); `resync` starts it again after a failure. Absent: the integration shows none.
   */
  syncState?(): SyncView;
  resync?(): void;
  /** A scheduled send survives a page reload (founder 2026-10-04 point 22): saved at its start, cleared at its end. */
  scheduleStore?: {
    load(): Promise<{ to: Payee; amountLamports: string; confirm?: { self?: boolean; exact?: boolean } } | null>;
    save(s: { to: Payee; amountLamports: string; confirm?: { self?: boolean; exact?: boolean } }): Promise<void>;
    clear(): Promise<void>;
  };
}

export interface SyncView {
  /** idle before the first run, syncing while one runs, synced once one completed, failed when the last one stopped */
  phase: "idle" | "syncing" | "synced" | "failed";
  /** the completed mirror windows this device holds, and how many the mirror has (null until it said) */
  done: number;
  total: number | null;
  /** when the current or last run started (ms since the epoch) */
  startedAt: number | null;
  /** at least one run completed since the balance was opened: until then the balance is not known */
  everSynced: boolean;
  /** why the last run stopped: the network (no answer in time, an HTTP error) or the check against the chain */
  error: "network" | "check" | null;
}

/**
 * The plug-and-play private balance (founder 2026-10-07 point 78, pool-core easy.ts): made on the first connect with
 * no step, opened by the wallet's signature, restored from the 24 words alone. The screens only show its state.
 */
export interface PrivateBalanceView {
  /** the 24 words are written down; urgent: the balance holds funds while they are not */
  backup(): { wordsNoted: boolean; urgent: boolean };
  /** asks the connected wallet for one signature (it sends nothing) before the words are shown */
  confirm(): Promise<boolean>;
  words(): Promise<string[]>;
  markWordsNoted(): Promise<void>;
  /** a restore here replaces nothing of value */
  canRestore(): boolean;
  /** rejects with a `code`: invalid-words, not-empty or mismatch (nothing changed), else it failed */
  restore(words: string[]): Promise<void>;
  /** this browser keeps a private balance this wallet's signature cannot open: only a restore opens it */
  cannotOpen: boolean;
  /** the private balance waits for its signature (refused or not given yet): asks the wallet again */
  signToOpen?: () => Promise<void>;
  /** the wallet is asking for that signature right now */
  signing?: boolean;
  /**
   * words mode (wallet-2026-11-04): opened with the 24 words alone, no wallet. Nothing on the device opens it without
   * the words, so the reminder says so from the start, and the words show with no signature to ask.
   */
  wordsMode?: boolean;
}

/**
 * Option d (wallet-2026-11-04): one funding of a one-time address, as the screen shows it. Any wallet or exchange pays
 * `url` (a Solana Pay transfer for `ask`, the amount only); the deposit then leaves from that address by itself.
 */
export interface OneTimeFundingView {
  address: string;
  /** what the address must hold in all, and the door it deposits */
  need: bigint;
  door: bigint;
  held: bigint;
  state: "waiting" | "short" | "exact" | "over";
  /** what to send now: all of it, or the rest; 0 once funded */
  ask: bigint;
  url: string | null;
  /** the user stops waiting: nothing is lost (what arrived waits, see pendingOneTime) */
  stop(): void;
}

export interface OneTimeDepositView {
  /** what StyxWalletView.deposit takes for a deposit from a one-time address (pool-core oneTimeDepositSource) */
  source: DepositSigner;
  /** the funding shown now, null when none waits */
  funding: OneTimeFundingView | null;
  /** finishes a deposit whose funding was stopped part way, with the same address (pool-core resumeOneTime) */
  resume(id: string): Promise<string>;
}

export interface ClaimRefundView {
  id: string;
  lamports: bigint;
  /** the last slot the payee can claim in; the payer takes it back after it */
  tExp: bigint;
  /** the bearer link again, to copy (null when this device did not make it, or when it is locked) */
  link: string | null;
  /** xlock2: a link locked to an X account, given out locked only: its locked text, lock id and whether it was cancelled */
  locked?: { text: string; lockId: Uint8Array; cancelled: boolean } | null;
  /** verify10: back from the 24 words alone, no lock draft: it may be locked, so where a lock can be made `link` is not given out */
  lockUnknown?: boolean;
  claimed: boolean;
}

/** wallet.route() of the core (founder point 9): oblivious = the private route (OHTTP) is configured for submissions. */
export interface RouteView {
  oblivious: boolean;
  /** the core's route notice (under Tor it names Tor: founder 2026-10-04 point 27) */
  notice?: string;
  /**
   * point 86: where the app's chain reads and deposits go. 'ohttp': sealed through our site to the worker (the site
   * sees the IP, not the read); 'site': the site's plain read proxy (it sees both). Absent: the screens assume 'site'.
   * Helius sees only our servers either way.
   */
  reads?: "ohttp" | "site";
}

/** A backup medium the core offers (createStyxWallet deps.media); everlasting mode needs a local one. */
export interface BackupMediumView {
  id: string;
  kind: "local" | "online";
  label: string;
}

/**
 * Create or unlock of the private balance at the first send (founder 2026-10-04 point 8). `create` is the core's
 * create({ mode }) (24 words from a CSPRNG); `writeBackup` writes the vault to the chosen medium and rejects when the
 * write fails; `unlock` is the core's unlock(passphrase?). The integration builds this from createStyxWallet.
 */
export interface WalletSetupView {
  state(): "none" | "locked" | "ready";
  media(): BackupMediumView[];
  create(o: { mode: "everlasting" | "recoverable" }): Promise<{ words: string[] }>;
  writeBackup(mediumId: string): Promise<void>;
  unlock(passphrase?: string): Promise<void>;
  /**
   * Phase 1c (founder, production 2026-10-07): "Save a fresh backup". The medium chosen for the backups (null: none);
   * the whole vault written to it again (a new file for the download medium); then its restore test, which for the
   * download medium reads the saved file the user picked back. True when the backup opens and holds every entry.
   */
  backupMedium?(): "file" | "download" | null;
  saveFreshBackup?(): Promise<void>;
  checkBackup?(readBack?: Uint8Array): Promise<boolean>;
}
