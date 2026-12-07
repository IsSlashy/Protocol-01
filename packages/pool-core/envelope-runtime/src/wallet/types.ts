/** Types of the wallet facade (COORD wp9core-api.md). */
import type { V1Prover } from '../migrate';
import type { BackupMedium, BackupState, KeyValueStore } from '../vault';
import type { MirrorClient } from '../sync';
import type { ProverClient } from '../prover/client';
import type { V2Wasm } from '../hashes';
import type { Csprng } from '../../../src/rng';
import type { PoolParams } from '../constants';
import type { GuardVerdict } from '../guard';
import type { Route, V1NoteRef } from '../routing';
import type { WalletMode } from '../keys';

/** Journey events, each emitted from the real step it names. */
export type StyxEvent =
  | { kind: 'walletConnected'; address: string }
  | { kind: 'signatureGiven'; what: 'deposit' | 'claim'; address: string }
  | { kind: 'depositSent'; signature: string; door: bigint }
  | { kind: 'depositConfirmed'; noteId: string; door: bigint; slot: bigint }
  | { kind: 'maturity'; noteId: string; secondsLeft: number; crowd: number }
  | { kind: 'guardHold'; planId: string; crowd: number; threshold: number; waitSeconds: number | null; reasons: string[] }
  /**
   * WP10d point 55: every wallet-guard decision, for the LOCAL flow record only (never sent to a server, never logged
   * remotely): the phase (plan, the check before the hand-over, the re-check after the proof), the verdict, the crowd,
   * the threshold, the expected wait and every reason with its own crowd.
   */
  | { kind: 'guardDecision'; planId: string; phase: 'plan' | 'send' | 'recheck'; payment: 'internal' | 'exit' | 'v1'; verdict: 'send' | 'discreet' | 'hold'; crowd: number; threshold: number; waitSeconds: number | null; reasons: { code: string; blocking: boolean; crowd?: number; detail: string }[]; at: number }
  | { kind: 'proofStarted'; planId: string }
  | { kind: 'proofComputed'; planId: string; ms: number }
  | { kind: 'backupWritten'; ids: string[] }
  | { kind: 'transactionSent'; planId: string; attempt: number }
  /**
   * fix-2026-10-11 D1: the relayer did not answer the hand-over (a timeout, a dropped connection, a 5xx). The payment may
   * already be on its way: the wallet follows it and never sends a second one for it; the screens say it is still
   * processing, never that it was not sent.
   */
  | { kind: 'stillProcessing'; planId: string }
  /**
   * w1fix-2026-10-17: the relayer answered that it is still catching up with the pool (a worker on a fresh volume) and
   * kept nothing: nothing has left; the wallet sends the same payment again in `retryInMs`, while it can still land.
   */
  | { kind: 'relayerCatchingUp'; planId: string; retryInMs: number }
  /** WP10c: the payment's place at the relayer: n >= 1 waits for a free buffer (1 = next), 0 = being sent now */
  | { kind: 'queued'; planId: string; position: number }
  | { kind: 'confirmed'; planId: string; slot: bigint }
  | { kind: 'noteReady'; noteId: string; v: bigint }
  | { kind: 'failed'; planId?: string; reason: string; retryable: boolean }
  | { kind: 'migrationSent'; v1NoteId: string; noteId: string; lamports: bigint }
  | { kind: 'sweepRequested'; noteId: string }
  | { kind: 'routeNotice'; oblivious: boolean; message: string };

export type StyxListener = (e: StyxEvent) => void;

/** Signs and sends one deposit transaction (vp_deposit) from a one-time address: a wallet adapter in a separate profile, or a one-time key. */
export interface DepositSigner {
  address: string;
  /**
   * [2026-10-09] When it fails BEFORE the transaction is broadcast (the wallet refused to sign, or it could not be
   * built), the error carries `depositNotSent: true`: the core then knows no money left and the
   * entry does not hold the wallet's next deposit for an hour. Any later failure must not carry it: a broadcast
   * deposit may still land.
   */
  sendDeposit(door: bigint, x: Uint8Array, expectedEnvelopeFee?: bigint, expectedPrepaid?: bigint): Promise<string>;
  /**
   * Several doors under one wallet approval (founder 2026-10-04 point 22), where the signer allows it: one
   * transaction per door (the pool takes exactly one deposit per transaction), signed together. One signature
   * string per item, in order.
   */
  sendDeposits?(items: { door: bigint; x: Uint8Array; expectedEnvelopeFee?: bigint; expectedPrepaid?: bigint }[]): Promise<string[]>;
  /**
   * WP10d point 54: the wallets that funded this deposit wallet, read by the app from the deposit wallet's own
   * history at deposit time (the same RPC that already reads that wallet). Kept in the vault only, so the wallet can
   * warn before an exit or a claim back to them. fix3: a throw means the funders are unknown (recorded as such, and
   * an exit to an address then asks for a confirmation), never "no funder".
   */
  funders?(): Promise<string[]>;
  /**
   * Option d (wallet-2026-11-04): this signer is one-time deposit key `index` (keys.ts depositKeySeed). Its funders are
   * read after the funding arrived, and every one-time deposit of a balance waits out the hour of WP10f item 2 after
   * any other deposit of that balance, as the deposits of one wallet do.
   */
  oneTime?: { index: bigint };
  /**
   * Option d: not a signer yet but the source of one-time keys (`address` is then ''): the core draws the next unused
   * key from the 24 words for this deposit alone and asks `bind` for its signer. `fresh` reads the chain: false when
   * the address was ever used (never reused, even after a restore or on another device); a failed read throws.
   */
  oneTimeKeys?: OneTimeKeys;
}

/** Option d: where the core gets the signer of a one-time deposit key it drew (chain/oneTimeSigner.ts). */
export interface OneTimeKeys {
  fresh?(address: string): Promise<boolean>;
  /** Confirms that old signatures have expired, the address still holds funding and it never completed a spend. */
  verifyRequote?(address: string, createdAt: number): Promise<void>;
  /**
   * `beforeBroadcast` (D17, merge-2026-11-08 repair): the core's spacing check, which the signer calls once the key holds
   * its funding, right before it signs the deposit. A throw stops the deposit with the funding still on the key: the
   * deposit stays pending (StyxWallet.resumeOneTime), and the error goes to the caller.
   */
  bind(key: { index: bigint; seed: Uint8Array; address: string }, o?: { resume?: boolean; beforeBroadcast?: () => void }): DepositSigner;
}

/** Our relayer as the wallet reaches it: one fixed-size submission, one fixed-size answer. */
export interface RelayerClient {
  /** the relayer's submitter key (32 bytes): the proof binds it */
  submitter(): Promise<Uint8Array>;
  submit(body: Uint8Array): Promise<Uint8Array>;
  /** migrate_v1 of one v1 note (POST /api/v2/migrate): one fixed answer, never a result */
  migrate?(body: Uint8Array): Promise<Uint8Array>;
  /** sweep_migrate of one migration PDA (POST /api/v2/sweep, body era and X): one fixed answer, never a result */
  sweep?(body: Uint8Array): Promise<Uint8Array>;
  /** WP10c: the state of one job on the worker, by the id the sender computes from its own statement (no other
   * input); the same relayer already saw the submission. Absent: the wallet waits on the chain alone. */
  status?(id: string): Promise<{ state: string; reason?: string; position?: number; signature?: string }>;
  /** how this client reaches the relayer: over OHTTP, or plainly (then the notice says the relayer sees the IP) */
  route?: { oblivious: boolean; notice: string };
}

/** Global pool reads (the same for every wallet) and the program-logs stream. */
export interface CheckpointRow { tree: number; count: number; root: Uint8Array; slot?: bigint }
export interface AccumulatorState { acc: Uint8Array; index: bigint }

export interface PoolChain {
  params(): Promise<PoolParams>;
  clock(): Promise<{ slot: bigint; unixTs: number }>;
  accumulator(): Promise<AccumulatorState>;
  /**
   * one continuous subscription to the pool program's logs (the same stream for every wallet); events as window events.
   * `awaiting` (point 86) says whether the wallet awaits a landing now: a feed that polls instead of subscribing (no
   * WebSocket through our read route) reads only then; a subscription may ignore it.
   */
  onLogs(cb: (events: Uint8Array[], slot?: bigint) => void, awaiting?: () => boolean): () => void;
  /** the on-chain checkpoint-table row of checkpoint number n (a global read), null once the ring overwrote it */
  /** `slot` (verify3 F7): the row's slot, the same clock.slot the checkpoint's log carries (zk_shielded ix.rs) */
  checkpointRow?(n: bigint): Promise<CheckpointRow | null>;
  /** The checkpoint table and accumulator from the same finalized RPC bank. */
  finalizedState?(n: bigint): Promise<{ row: CheckpointRow | null; accumulator: AccumulatorState }>;
  /**
   * speed2-2026-10-15 item 4: the slot of `signature` when that transaction landed this payment (the VJS of `nf1`, hex,
   * with no error), else null: a job status that names a landing is believed only once the chain shows it.
   */
  landingOf?(signature: string, nf1: string): Promise<bigint | null>;
}

export interface StyxWalletDeps {
  w: V2Wasm;
  rng?: Csprng;
  storage: KeyValueStore;
  media: BackupMedium[];
  mirror: MirrorClient;
  relayer: RelayerClient;
  prover: ProverClient;
  chain: PoolChain;
  /** pool config account (ext binds it) and the deployment (zk_shielded id), 32 bytes each */
  pool: { config: Uint8Array; deployment: Uint8Array };
  /** v1 notes held (the existing v1 store), for the one total balance and routing */
  v1Notes?: () => V1NoteRef[];
  /** v1 pool accounts a v2 exit never pays into */
  v1PoolAccounts?: string[];
  /** the web app's v1 prover: the C7 proof of a held v1 note bound to a migration PDA (migrate_v1) */
  v1Prover?: V1Prover;
  /** unix seconds */
  now?: () => number;
  /** seconds a payment takes to land after the click (immediate send), for the guard's landing estimate */
  landingSeconds?: number;
}

export interface MaturingNote {
  id: string;
  v: bigint;
  feeReserve?: bigint;
  /** the wait to show, seconds (wallet/maturity.ts: never below the measured model's latest case) */
  secondsLeft: number;
  /** fix/maturity-display 2026-10-15: the earliest case, when it is a minute or more before secondsLeft (show a range) */
  secondsLeftMin?: number;
  crowd: number;
}

export interface Balance {
  totalLamports: bigint;
  v1: { notes: V1NoteRef[]; lamports: bigint };
  v2: { ready: bigint; readyFeeReserve?: bigint; envelopes?: { id: string; faceSol: number; feeReserve: bigint; ownDepositExit?: true }[]; maturing: MaturingNote[]; lamports: bigint };
  backup: BackupState;
}

export interface PaymentPlan {
  id: string;
  route: Route;
  amount: bigint;
  to: PayTo;
  guard: GuardVerdict;
  fee: bigint;
  abandonLamports: bigint;
  /** the payment spends a note younger than an hour: the current crowd with a plain warning */
  youngNoteWarning?: string;
  /**
   * WP10d point 54: the exit goes back to one of the user's deposit wallets or a wallet that funded one (prepare needs
   * confirmSelfLink). fix3: 'funders-unknown', the funders of the deposit wallets in `wallets` could not be read, so
   * the check could not run (prepare needs confirmSelfLink too).
   */
  selfLink?: { kind: 'own-deposit-wallet' | 'funder' | 'funders-unknown'; address: string; wallets?: string[] };
  /** On envelope pools a matching public amount blocks preparation. Historical pools accept confirmExactExit. */
  exactExit?: 'not-standard' | 'equals-received';
  /** WP10e item 4: the shifted exit: parts on the 0.0001 SOL grid, their total, what stays private, what the rest of the balance adds */
  dilution?: { pieces: bigint[]; kept: bigint; total: bigint; topUp: bigint; noOtherBalance: boolean };
  /** WP10d point 59 (warn only): the requester could link this payment to a deposit made after its request, by time */
  requestTime?: { ownDepositsAfter: number; othersSince: number; threshold: number };
  /**
   * Founder 2026-12-07: planned as the confirmed withdrawal of the user's own deposit to their own wallet
   * (planPayment's confirmOwnDepositExit, ownDepositExit.ts). selfLink and exactExit are then information only: the
   * guard's reasons say what still blocks.
   */
  ownDepositExit?: true;
}

export interface PreparedPayment {
  plan: PaymentPlan;
  /** the proof was started when the payment became fully specified (reading (b)) */
  proofStartedAt: number;
  cancel(): void;
}

export interface SendResult {
  planId: string; attempts: number; slot: bigint; nf1: Uint8Array; cm: [Uint8Array, Uint8Array];
  /** a claim payment: the link the payer hands the payee off chain (it carries the amount and the opening) */
  claimLink?: string;
  /** xlock2: a link payment locked to an X account: the locked text its short link holds (xlock.ts); never claimLink alone */
  lockedLink?: string;
  /** privacy-2026-11 fix 10: a claim or a take-back: the value of the note it made (the link's amount less F) */
  credited?: bigint;
}

/** Where a payment goes: a Styx request, a public address (an exit), or an address-bound claim note for a Solana key (SD 4.5). */
export type PayTo =
  | { kind: 'request'; text: string }
  /** a static X-Wing address (advanced, SD 4.3) */
  | { kind: 'static'; text: string }
  | { kind: 'address'; address: string }
  /** WP10e point 63: a bearer link; the wallet draws its one-time key, the payee names no key */
  | { kind: 'claim'; expiresInSlots?: number };


export interface CreatedWallet { words: string[]; mode: WalletMode }

/** A link payment this wallet made (vault 'claim-refund'): taken back by refundClaim(id) after tExp when unclaimed. */
export interface ClaimRefund {
  id: string; lamports: bigint; tExp: bigint;
  /** WP10e: the bearer link again (it carries its one-time key), to share or keep; null for a link made elsewhere */
  link: string | null;
  /**
   * xlock2-2026-10-18: a link locked to an X account (link is then null: the free link is never given out): the locked
   * text again (the same as at the send), its lock id and integrator, and whether the sender cancelled the lock
   */
  locked?: { text: string; lockId: Uint8Array; integrator: string; cancelled: boolean } | null;
  /**
   * verify10-2026-10-18: the entry came back from the 24 words alone, without an X lock's draft (it is not on chain),
   * so this wallet cannot tell whether the payment was locked. A screen whose wallet may have locked links (the SDK
   * frame) must not give `link` out then: anyone could claim it. The take-back after expiry is unchanged.
   */
  lockUnknown?: boolean;
  landed: boolean; claimed: boolean; refunded: boolean;
}
