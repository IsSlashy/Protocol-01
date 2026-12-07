/**
 * The wallet facade of the web app (COORD wp9core-api.md): keys, vault and
 * backups, bulk sync, deposits, requests, the wallet guard (hard rule), the
 * routing, proving before the click (reading (b)) and the send through our
 * relayer with the retry rules R1 to R4.
 */
import { Keypair, PublicKey } from '@solana/web3.js';
import { fromHex, toHex } from '../../../src/felt';
import { sha256 } from '@noble/hashes/sha2.js';
import { NoteHashes } from '../hashes';
import { betaI, betaStatic, claimSecrets, depI, depositKeySeed, deriveKeys, msFromWords, newMasterSecret, poolSecret, reqI, wordsOf, type MasterKeys, type WalletMode } from '../keys';
import { shortLinkPayload, shortLinkSecrets, shortLinkWalletKey, type ShortLinkKind } from '../shortLink';
import { lockClaimLink, lockDraftData, lockDraftOf, xLockOwner, xLockWalletKey, type LockDraft } from '../xlock';
import { decodeRequest, depositX, encodeRequest, freshNoteSecrets, freshRequestSecret, REQUEST_VERSION, type OwnNote } from '../notes';
import { platformCsprng, randomBytes } from '../../../src/rng';
import { restoreEntries, Vault } from '../vault';
import { drawCounter, raiseCounter } from '../../../src/counterLock';
import { decodeStatic, encodeStatic, staticKeys } from '../staticAddr';
import { depositFunder, PoolReplica, SyncError, type SyncedEvent, type TxMeta } from '../sync';
import { guardSend, type GuardInput, type GuardVerdict, type PoolDeposit, type PoolExit } from '../guard';
import { routeSend } from '../routing';
import { assertDepositTerms, depositFaceForValue, envelopeAmount, envelopeDepositQuote, ENVELOPE_DENOMINATIONS_SOL, envelopePrepaid, envelopeReserveOf, isEnvelopeClaimAmount, isFixedEnvelopePool, isNetEnvelopePool } from '../fixedEnvelope';
import { drawIndex, oneDoorReach, planTopUp, SPREAD_MAX_S, SPREAD_MIN_S, topUpChoices, twoDoorReach } from '../topup';
import { moveAmount } from '../moveAmount';
import { encodeMigration, encodeSweep, migrationPda } from '../migrate';
import { ROUTE_NOTICE_PLAIN } from '../transport/ohttp';
import { isCatchingUp } from '../transport/http';
import { buildAttempt, encodeStatement, planVjs, residualR4, writeHandoff, PlanError, pkLimbs, type Attempt, type BuilderContext, type Payee, type RootContext, type VjsPlan } from '../vjs';
import { decodeSubmission, encodeSubmission, type Submission } from '../relayer/submission';
import { KAPPA, LAMPORTS_PER_SOL, MAX_AUTO_RETRIES, mintedValue, OWN_EXIT_CAP_MAX_SECONDS, OWN_EXIT_CAP_MIN_SECONDS, V1_POOL_DENOMINATIONS, type PoolParams } from '../constants';
import { envelopeInputs, noteFace } from './envelopeNotes';
import { mergeNoteCopies, noteFromEntry, scanEvents, type RecoverScan, type StaticScan } from './scan';
import type { AccumulatorState, Balance, ClaimRefund, CreatedWallet, DepositSigner, OneTimeKeys, PaymentPlan, PayTo, PreparedPayment, SendResult, StyxEvent, StyxListener, StyxWalletDeps } from './types';
import { claimExpiry, claimNoteFromLink, decodeClaimLink, encodeClaimLink, newLinkKey, refundNote, type ClaimLink } from '../claim';
import { PROFILE_V61 } from '../constants';
import { ed25519 } from '@noble/curves/ed25519.js';
import { observedSlotMs, vjsNf1Of } from '../chain/poolChain';
import { gridFirstSlot, maturityShown } from '../../../src/wallet/maturity';
import { EXIT_GRID, EXIT_SPREAD_SECONDS, exactExitRisk, requestTimeCheck, selfLinkOf, shiftedExit, type PriorExits } from '../linkChecks';
import { linkMinimum, mergeCredit } from '../linkFloor';
import { ownDepositExitRefusal, relaxOwnDepositExit, spendOrigin } from '../ownDepositExit';

/** slots kept between the discreet hand-over and t_lo + E: the proof, the request and the relayer's view */
const DISCREET_MARGIN_SLOTS = 40n;
/** fix-2026-10-11 D1: how many times a submission the relayer did not answer is sent again (the same bytes) */
export const HANDOVER_RESENDS = 2;
/**
 * w1fix-2026-10-17: a payment the relayer answered "catching up" (it kept nothing) is sent again after this wait,
 * doubled each time up to CATCH_UP_RETRY_MAX_MS, until CATCH_UP_STOP_SLOTS before its t_hi (the worker's precheck
 * headroom, 150 slots, plus one longest wait) or CATCH_UP_MAX_MS in all; then the wallet stops with 'catching-up'.
 */
export const CATCH_UP_RETRY_MS = 10_000;
export const CATCH_UP_RETRY_MAX_MS = 60_000;
export const CATCH_UP_STOP_SLOTS = 300n;
export const CATCH_UP_MAX_MS = 900_000;
/**
 * speed2-2026-10-15 (founder pick): how often a wallet that awaits a landing asks for it, the same for every wallet:
 * the job status (waitLanding) and the polled landing feed of the read route (apps/web PayV2Live, chain/poolChain.ts).
 */
export const LANDING_POLL_MS = 1_000;

/** fix-2026-10-11 D1: the HTTP status of a relayer refusal (4xx) a transport error carries, or null when it says nothing
 * of the submission (no status: a timeout or a dropped connection; 408, 425, 429 or a 5xx: it may have been taken) */
export function refusalStatus(e: unknown): number | null {
  const s = (e as { status?: unknown } | null)?.status;
  return typeof s === 'number' && s >= 400 && s < 500 && s !== 408 && s !== 425 && s !== 429 ? s : null;
}

export class GuardHoldError extends Error {
  constructor(readonly verdict: GuardVerdict) { super('the wallet guard holds this payment'); this.name = 'GuardHoldError'; }
}

const YOUNG_SECONDS = 3_600;
/** a chained funding's name (deposit's `chain`, framedesign-2026-10-20): 32 hex digits the screen draws */
const CHAIN = /^[0-9a-f]{32}$/;
const MS_KEY = 'wallet:ms';
const MODE_KEY = 'wallet:mode';
/** recoverable mode: the next index i of an own note or a request (beta_i with dep_i or req_i, SPEC-DELTA 4.1) */
const DEP_CTR_KEY = 'wallet:depctr';
/**
 * recoverable mode: the gap. The scan covers 2 x RECOVER_GAP indices past the last one found (a request nobody paid
 * leaves a hole), and an index found that this device did not hand out (a restore, another device) moves its next
 * index RECOVER_GAP past it, so a request handed out before but not paid yet is never handed out again.
 */
const RECOVER_GAP = 20n;
/** recoverable mode: the first index the recovery scan looks at (one past the last one found from the words) */
const SCAN_FROM_KEY = 'wallet:scanfrom';
const RESTORED_KEY = 'wallet:restored';
/** option d (wallet-2026-11-04): the next one-time deposit key index (keys.ts depositKeySeed) */
const OTK_CTR_KEY = 'wallet:otkctr';
/** option d: how many used keys a draw skips before it gives up (a restore skips the ones it found with no read) */
const OTK_TRIES = 64;
const activeFundingKeys = new Set<string>();

async function withFundingKey<T>(address: string, work: () => Promise<T>, requote = false): Promise<T> {
  const busy = () => Object.assign(new Error('This funding address is in use'), { code: 'funding-busy' });
  if (activeFundingKeys.has(address)) throw busy();
  activeFundingKeys.add(address);
  try {
    const locks = globalThis.navigator?.locks;
    if (locks) return await locks.request(`styx:deposit:${address}`, { ifAvailable: true }, (lock: unknown) => {
      if (!lock) throw busy();
      return work();
    });
    if (requote && typeof window !== 'undefined') throw Object.assign(new Error('Browser lock unavailable'), { code: 'requote-unverified' });
    return await work();
  } finally {
    activeFundingKeys.delete(address);
  }
}
/**
 * Self-submission (SD 8 "Refusal"): what the fresh key is funded with, the per-flow buffer figure of SD 8
 * (1,240,648,680 lamports: buffer and receipts rent plus the Solana fees), and the share of F it gets back (649,062).
 */
export const SELF_SUBMIT_FUND_LAMPORTS = 1_240_648_680n;
export const SELF_SUBMIT_F_SHARE_LAMPORTS = 649_062n;
/** after a restore from the words, the static addresses 1..STATIC_GAP are scanned even without a vault entry (M19 (iii)) */
const STATIC_GAP = 3;
/**
 * D76: a static address made from this pool's own secret (keys.ts poolSecret) says so in its vault entry, with the
 * config it was made under (the config is a PDA of the era); an entry without it is one made before, from the words'
 * secret itself, and is still scanned under that key.
 */
const POOL_KEYS = 'pool';
/** keep-windows 2026-10-15: how long the check waits before it reads the accumulator again (a read behind the mirror) */
const REREAD_MS = 2_000;

export function createStyxWallet(deps: StyxWalletDeps) {
  const rng = deps.rng ?? platformCsprng;
  /** privacy-2026-11 fix 2: the top-up drawn per payment and choices, until the next deposit (planPaymentTopUp) */
  const topUpDraws = new Map<string, bigint[]>();
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const h = new NoteHashes(deps.w);
  const listeners = new Set<StyxListener>();
  const emit = (e: StyxEvent) => { for (const l of listeners) l(e); };
  let keys: MasterKeys | null = null;
  let nk: Uint8Array | null = null;
  let msMem: Uint8Array | null = null;
  /** D76: this pool's own secret (keys.ts poolSecret); every new address, request, deposit and one-time key comes from it */
  let pms: Uint8Array | null = null;
  /**
   * verify3 F7: set when this session's latest sync verified against the chain (verifySynced), with the checkpoint slot
   * the chain's row confirmed; null before one and from the start of every sync. The short-link cleanup waits for it.
   */
  let verified: { slot: bigint | null } | null = null;
  let vault: Vault | null = null;
  // The current session's transaction receipts resolve locally to the expected deposit commitment.
  const depositReceipts = new Map<string, string>();
  let mode: WalletMode = 'everlasting';
  let params: PoolParams | null = null;
  const replica = new PoolReplica(h);
  // A mirror pull may advance before a subsequent RPC read or vault write fails.
  let scannedCount = 0;
  let lastScanned: SyncedEvent | undefined;
  interface Running { at: Attempt; pub: Uint8Array; proof: Promise<Uint8Array>; cancel: () => void; startedAt: number }
  interface GuardArgs { kind: GuardInput['kind']; amount: bigint; recipient: string | undefined; spends: OwnNote[]; requestAt?: number; ownDepositExit?: boolean }
  let strictClock: { slot: bigint; unixTs: number } | undefined;
  interface Prep { plan: PaymentPlan; payee: Payee; startedAt: number; submitter: Uint8Array; guard: GuardArgs; envelopeInputs?: string[]; ctx?: BuilderContext; vp?: VjsPlan; next?: Running; pad?: Uint8Array }
  const prepared = new Map<string, Prep>();
  const recordingEnvelope = new Set<string>();
  /** WP10d point 59: when this wallet first saw each request (local only) */
  const requestSeen = new Map<string, number>();

  /** WP10d point 60 (b): a one-time PK for a VJS that claims nothing, when the pool's claims switch is on */
  function padKey(): Uint8Array | undefined {
    return params?.claimsOn ? randomBytes(rng, 32) : undefined;
  }
  function padSig(secret: Uint8Array | undefined, proof: Uint8Array, pub: Uint8Array, submitter: Uint8Array): Uint8Array | undefined {
    return secret ? ed25519.sign(deps.w.vjs_digest(proof, pub, deps.pool.deployment, submitter, PROFILE_V61), secret) : undefined;
  }

  /** Build one attempt and start its proof on the prover worker after the envelope guard has released it. */
  async function startAttempt(ctx: BuilderContext, vp: VjsPlan, submitter: Uint8Array, planId: string, guard: GuardArgs): Promise<Running> {
    const at = await buildAttempt(ctx, vp, rootContext());
    if (isFixedEnvelopePool(ctx.params)) await strictCheck(guard, planId, 'recheck', ctx.params, at);
    const pub = encodeStatement(at.statement);
    const job = deps.prover.start({ witness: at.witness, statement: pub, deployment: deps.pool.deployment, submitter });
    const startedAt = Date.now();
    emit({ kind: 'proofStarted', planId });
    const proof = job.done.then((r) => { emit({ kind: 'proofComputed', planId, ms: r.proveMs }); return r.proof; });
    proof.catch(() => {});
    return { at, pub, proof, cancel: () => job.cancel(), startedAt };
  }
  const landings = new Map<string, (slot: bigint) => void>();
  /** the wallet the app connected (walletConnected): a payout to it is the user's own withdrawal (point 82) */
  let connected: string | null = null;
  /**
   * Point 84: the own withdrawals the user clicked, by destination: the moment of the click and the time limit drawn for
   * it. Local and in memory only; set by withdraw and exitDiluted (never by a caller's value), gone when it ends.
   */
  const clicks = new Map<string, { at: number; cap: number }>();
  function click(address: string): { at: number; cap: number } {
    const had = clicks.get(address);
    if (had) return had;
    const b = randomBytes(rng, 4);
    const u = (((b[0] << 24) >>> 0) + (b[1] << 16) + (b[2] << 8) + b[3]) / 4_294_967_296;
    const c = { at: now(), cap: OWN_EXIT_CAP_MIN_SECONDS + Math.floor(u * (OWN_EXIT_CAP_MAX_SECONDS - OWN_EXIT_CAP_MIN_SECONDS + 1)) };
    clicks.set(address, c);
    return c;
  }
  let unsubscribeLogs: (() => void) | null = null;

  const need = <T>(x: T | null, what: string): T => { if (x === null) throw new Error(`${what}: unlock the wallet first`); return x; };

  /**
   * WP10d point 54: the deposit wallet's funders as the app read them, comma-joined for the vault. fix3: a read that
   * failed is `unknown` (the entry's fundersUnknown '1'), never '' ("no funder", which let an exit to the funder pass
   * the self-link check); a signer that reads none (no funders()) keeps '' as before.
   */
  async function fundersOf(signer: DepositSigner): Promise<{ funders: string; unknown: boolean }> {
    const strict = isFixedEnvelopePool(need(params, 'params'));
    if (!signer.funders) return { funders: '', unknown: strict };
    try {
      const funders = [...new Set(await signer.funders())].filter((a) => a !== signer.address).join(',');
      return { funders, unknown: strict && !funders };
    } catch {
      return { funders: '', unknown: true };
    }
  }

  /**
   * Option d (wallet-2026-11-04): the next unused one-time deposit key of these words. The counter moves before a key
   * is handed out (a crash never hands one out twice); a key any vault entry names (a deposit started here, or found
   * again from the words after a restore) is skipped with no read; the chain then confirms the key was never used.
   */
  async function drawOneTimeKey(src: OneTimeKeys, v: Vault, beforeBroadcast: () => void): Promise<DepositSigner> {
    const named = new Set<string>();
    for (const e of v.all()) if (e.data.address) named.add(e.data.address);
    for (let n = 0; n < OTK_TRIES; n++) {
      // W-8 (audit 2026-12-04): each try draws its index under the lock every tab shares, so two tabs never bind one key
      const i = await drawCounter(deps.storage, OTK_CTR_KEY);
      const seed = depositKeySeed(need(pms, 'deposit key'), i);
      const address = new PublicKey(ed25519.getPublicKey(seed)).toBase58();
      if (named.has(address)) continue;
      if (src.fresh && !(await src.fresh(address))) continue;
      const s = src.bind({ index: i, seed, address }, { beforeBroadcast });
      if (s.address !== address || s.oneTime?.index !== i) throw new Error('one-time signer: not the key asked');
      return s;
    }
    throw new PlanError('deposit-key', `no unused one-time deposit key in ${OTK_TRIES} tries`);
  }

  /** D17: the one-time deposits this session let broadcast, before their entry says so (depositedAt): id, moment, chain */
  const broadcasting = new Map<string, { at: number; chain?: string }>();

  /**
   * D17 (founder 2026-11-04; merge-2026-11-08 repair): the latest moment a deposit of this balance that holds the next
   * one went out: its press (sentAt), the broadcast of a one-time key (depositedAt: its funding may arrive long after
   * the press), its landing, or a broadcast this session allowed. Never entry `except` (a deposit is not held by
   * itself), a deposit never sent (notSentAt) or one of chain `chain`. `presses` false: a one-time deposit counts from
   * its broadcast only, what the chain shows (a wallet's deposit is broadcast at its press).
   */
  function lastDeposit(v: Vault, spaced: (e: { data: Record<string, string> }) => boolean, o: { chain?: string; except?: string; presses: boolean }): number {
    // Fixed envelopes are individually authorized public deposits. Their common payer is already visible.
    if (params && isFixedEnvelopePool(params)) return 0;
    let last = 0;
    for (const e of v.all()) {
      if (e.type !== 'deposit' || e.id === o.except || !spaced(e) || e.data.notSentAt || (o.chain !== undefined && e.data.chain === o.chain)) continue;
      const press = o.presses || e.data.otk === undefined ? Number(e.data.sentAt || 0) : 0;
      last = Math.max(last, press, Number(e.data.depositedAt || 0), Number(e.data.landedAt || 0));
    }
    for (const [id, b] of broadcasting) if (id !== o.except && (o.chain === undefined || b.chain !== o.chain)) last = Math.max(last, b.at);
    return last;
  }

  function spacingError(last: number): PlanError {
    const mins = Math.ceil((SPREAD_MIN_S - (now() - last)) / 60);
    return new PlanError('deposit-spacing', `one deposit per wallet at a time: several deposits at once would show the amount; this wallet can deposit again in ${mins} min`);
  }

  /**
   * D17: what a one-time key runs once it holds its funding, right before it signs (OneTimeKeys.bind beforeBroadcast):
   * the deposit leaves only SPREAD_MIN_S after every other deposit of the balance went out. Too soon, it throws and the
   * funding stays on the key, the deposit pending ("Finish it" later, checked again then).
   */
  function broadcastGate(v: Vault, at: { id: string; chain?: string }): () => void {
    return () => {
      const last = lastDeposit(v, () => true, { chain: at.chain, except: at.id, presses: false });
      if (last > 0 && now() - last < SPREAD_MIN_S) throw spacingError(last);
      broadcasting.set(at.id, { at: now(), chain: at.chain });
    };
  }

  /** The signature of pending deposit entry `id`, its failure marked (notSentAt) when nothing was broadcast. */
  async function sendPendingDeposit(v: Vault, id: string, door: bigint, x: Uint8Array, signer: DepositSigner, expectedFee?: bigint, expectedPrepaid?: bigint): Promise<string> {
    let sig: string;
    try {
      // D75: the credit beyond the door that the quote showed goes with the fee; the signer refuses a pool naming another
      sig = expectedFee === undefined ? await signer.sendDeposit(door, x) : await signer.sendDeposit(door, x, expectedFee, expectedPrepaid);
    } catch (e) {
      // [2026-10-09] Refused in the wallet (or not enough SOL to sign): nothing was broadcast, so the entry must not
      // hold this wallet's next deposit for an hour nor count as money at risk. Its secrets stay: an x that never
      // landed is never found. A failure after the broadcast carries no flag and keeps the spacing.
      if (e && typeof e === 'object' && (e as { depositNotSent?: unknown }).depositNotSent === true) {
        await v.update(id, { data: { notSentAt: String(now()) } });
      }
      throw e;
    }
    if (signer.oneTime) {
      // option d: who funded the key, now that it was funded; a read that fails keeps them unknown (fix3). The deposit
      // went out (depositedAt): it no longer waits for its funding, even before a sync sees it land
      const fr = await fundersOf(signer);
      await v.update(id, { data: { funders: fr.funders, fundersUnknown: fr.unknown ? '1' : '', depositedAt: String(now()) } }).catch(() => {});
    }
    if (vault === v) depositReceipts.set(sig, id);
    emit({ kind: 'signatureGiven', what: 'deposit', address: signer.address });
    emit({ kind: 'depositSent', signature: sig, door });
    return sig;
  }

  async function open(ms: Uint8Array, m: WalletMode) {
    depositReceipts.clear();
    scannedCount = 0;
    lastScanned = undefined;
    verified = null;
    keys = deriveKeys(ms);
    msMem = ms;
    pms = poolSecret(ms, deps.pool);
    nk = h.nk(keys.sk);
    mode = m;
    vault = new Vault(deps.storage, deps.media, keys.bk, rng, m);
    await vault.load();
    await repairNotes(vault);
    params = await deps.chain.params();
    unsubscribeLogs?.();
    // landings learned from one continuous subscription to the pool program's logs, matched locally; a polled feed
    // (point 86, no WebSocket) reads only while a landing is awaited
    unsubscribeLogs = deps.chain.onLogs((events, slot) => {
      for (const ev of events) {
        const nf1 = vjsNf1Of(ev);
        if (nf1 === null) continue;
        const done = landings.get(nf1);
        // perf-2026-10-10: the slot the feed names (one sealed read less at the end of every payment); the clock otherwise
        if (done) { if (slot !== undefined) done(slot); else void deps.chain.clock().then((c) => done(c.slot)); }
      }
    }, () => landings.size > 0);
  }

  /**
   * dupnote 2026-10-16: a note an earlier version kept twice (devnet wallets stuck on "refused: nullifier-pair" with
   * the change counted twice) is merged into one entry when the vault opens, so the user needs to do nothing. A
   * repair that cannot be written (no backup medium takes it) leaves the vault as it was: the planner never pairs one
   * note with itself, and the next open tries again.
   */
  async function repairNotes(v: Vault) {
    try { await mergeNoteCopies(v); } catch { /* left as it was; tried again at the next open */ }
  }

  /** recoverable mode: the next index i, shared by own notes and requests so that no beta_i serves twice */
  async function readNumber(key: string): Promise<bigint> {
    return BigInt(new TextDecoder().decode((await deps.storage.get(key)) ?? new TextEncoder().encode('0')));
  }
  /** W-8 (audit 2026-12-04): the read and the write under one lock every tab shares (counterLock.ts) */
  const nextIndex = (): Promise<bigint> => drawCounter(deps.storage, DEP_CTR_KEY);

  /** A deposit note's secrets: fresh from the CSPRNG (everlasting), or beta_i, psi and r of dep_i (recoverable). */
  async function depositSecrets() {
    let sec = freshNoteSecrets(rng);
    if (mode === 'recoverable') {
      const i = await nextIndex();
      const ps = need(pms, 'deposit');
      sec = { ...sec, beta: betaI(ps, i), ...depI(ps, i) };
    }
    return sec;
  }

  /**
   * Recoverable mode (SPEC-DELTA 4.1, "recovery from the 24 words finds everything by scanning"): the deposits and
   * requests of the indices from `from` to 2 x RECOVER_GAP past it, matched by the scan like vault entries. D76: each
   * index under this pool's own secret, and under the words' secret itself for what was made before (one counter).
   */
  function recoverScan(from: bigint): RecoverScan {
    const deposits = new Map<string, { i: bigint; beta: Uint8Array; psi: Uint8Array; r: Uint8Array }>();
    const requests: { i: bigint; S: Uint8Array; beta: Uint8Array; o: Uint8Array }[] = [];
    for (let i = from; i < from + 2n * RECOVER_GAP; i++) {
      for (const ms of [need(pms, 'recover'), keys!.ms]) {
        const beta = betaI(ms, i);
        const { psi, r } = depI(ms, i);
        deposits.set(toHex(depositX(h, nk!, 0n, beta, psi, r).x), { i, beta, psi, r });
        requests.push({ i, S: reqI(ms, i), beta, o: h.owner(nk!, 0n, beta) });
      }
    }
    return { deposits, requests, self: keys!.self, envelopePool: isFixedEnvelopePool(need(params, 'params')) ? deps.pool.config : undefined };
  }

  /** the v1 notes held, less those already moved into v2 (a 'migration' entry names its v1 note): never counted or moved twice */
  function heldV1() {
    const all = deps.v1Notes?.() ?? [];
    if (!vault) return all;
    const moved = new Set(vault.all().filter((e) => e.type === 'migration').map((e) => e.data.v1NoteId));
    return all.filter((n) => !moved.has(n.id));
  }

  function routeInfo() {
    return deps.relayer.route ?? { oblivious: false, notice: ROUTE_NOTICE_PLAIN };
  }

  function ownNotes(): OwnNote[] {
    const v = need(vault, 'notes');
    const cp = replica.latestCheckpoint();
    const out: OwnNote[] = [];
    for (const e of v.all()) {
      const n = noteFromEntry(e);
      if (!n) continue;
      if (n.state !== 'spent') n.state = cp && cp.tree === Number(n.g) && n.idx! < cp.count ? 'ready' : 'maturing';
      out.push(n);
    }
    return out;
  }

  /**
   * D75: the fees a note carries beyond its envelope face, read from its value whatever its origin: a deposit of
   * door + F or door + 3F, a direct payment received with face + 2F or face + F, a claimed link with face + F. They pay
   * that note's next send (envelopeAmount).
   */
  function feeReserveOf(n: OwnNote): bigint {
    return params && n.okind === 0 && isNetEnvelopePool(params) ? envelopeReserveOf(n.v, params) ?? 0n : 0n;
  }

  /** The encrypted vault retains each handed-off attempt until a synced checkpoint closes its window.
   * An outstanding attempt can still land, including after this process has restarted. */
  function availableEnvelopeNotes(notes: OwnNote[], planId?: string): OwnNote[] {
    const v = need(vault, 'notes');
    const excluded = new Set<string>();
    for (const entry of v.all()) {
      if (entry.type !== 'vjs-attempt' || (planId && entry.id.startsWith(`attempt:${planId}:`))) continue;
      excluded.add(entry.data.nf1);
      excluded.add(entry.data.nf2);
    }
    return notes.filter(n => n.state === 'ready' && !recordingEnvelope.has(n.id) && !excluded.has(v.get(n.id)?.data.nf ?? ''));
  }

  /** privacy-2026-11 fix 6: the deposit wallet's first funder, when the mirror window carries it */
  const funderOf = (m: TxMeta): { funder?: string } => {
    const f = depositFunder(m);
    return f ? { funder: new PublicKey(f).toBase58() } : {};
  };

  function depositFaces() {
    const p = params;
    const cache = new Map<bigint, bigint>();
    return (value: bigint) => {
      if (!p) return value;
      let face = cache.get(value);
      if (face === undefined) {
        face = depositFaceForValue(value, p);
        cache.set(value, face);
      }
      return face;
    };
  }

  function poolData(forGuard = false): { deposits: PoolDeposit[]; exits: PoolExit[] } {
    const deposits: PoolDeposit[] = [];
    const exits: PoolExit[] = [];
    // Pool logs carry the credited value. The guard also compares public deposit denominations.
    const faceOf = depositFaces();
    for (const ev of replica.events) {
      // a migration's payer is our relayer for everyone: each migrated note counts as its own source
      if (ev.kind === 'deposit') {
        if (forGuard && isFixedEnvelopePool(need(params, 'params'))) {
          const source = ev.depositor;
          if (ev.log.migrated || !source?.funder || toHex(source.pool) !== toHex(deps.pool.config)) continue;
          deposits.push({ address: new PublicKey(source.signer).toBase58(), funder: new PublicKey(source.funder).toBase58(), door: faceOf(ev.log.door), noteValue: ev.log.door, time: ev.meta.unixTs, g: ev.log.tree });
        } else {
          deposits.push({ address: ev.log.migrated ? `mig:${toHex(ev.log.x)}` : new PublicKey(ev.meta.feePayer).toBase58(), door: ev.log.migrated ? ev.log.door : faceOf(ev.log.door), noteValue: ev.log.door, time: ev.meta.unixTs, g: ev.log.tree, ...(ev.log.migrated ? {} : funderOf(ev.meta)) });
        }
      }
      if (ev.kind === 'vjs' && ev.meta.vOut > 0n) exits.push({ recipient: new PublicKey(ev.meta.recipient).toBase58(), amount: ev.meta.vOut, time: ev.meta.unixTs });
    }
    return { deposits, exits };
  }

  /** The unspent notes of the tree the next deposit lands in: those a top-up's door may pair with in one VJS. */
  function topUpNotes(): bigint[] {
    const notes = ownNotes().filter((n) => n.state !== 'spent');
    const cur = poolData().deposits.reduce((m, d) => Math.max(m, d.g), notes.reduce((m, n) => Math.max(m, Number(n.g ?? 0n)), 0));
    const era = notes.reduce((m, n) => ((n.era ?? 0n) > m ? (n.era ?? 0n) : m), 0n);
    return notes.filter((n) => Number(n.g ?? 0n) === cur && (n.era ?? 0n) === era).map((n) => n.v);
  }

  /**
   * restore-record 2026-10-15: the deposits found from the words alone (wallet/scan.ts, recoverable mode) have no
   * deposit or migration entry. Their notes name the wallet that paid each one (the fee payer of its transaction), the
   * door (the note holds the minted value), the landing time and the tree, all from the chain.
   */
  function recoveredDeposits(v: Vault): { address: string; door: bigint; time: number; g: number; migrated: boolean }[] {
    const faceOf = depositFaces();
    const out: { address: string; door: bigint; time: number; g: number; migrated: boolean }[] = [];
    for (const e of v.all()) {
      if (e.type !== 'note' || e.data.kind !== '1' || e.data.index === undefined || !e.data.landedAt) continue;
      const migrated = e.data.migrated === '1';
      // a migration counts as its own source, as in poolData (an older restored note lacks X: left out, as before)
      const address = migrated ? (e.data.x ? `mig:${e.data.x}` : '') : e.data.address;
      if (!address) continue;
      const minted = BigInt(e.data.v);
      out.push({ address, door: migrated ? minted : faceOf(minted), time: Number(e.data.landedAt), g: Number(e.data.g ?? '0'), migrated });
    }
    return out;
  }

  /** WP10d: the user's deposit wallets, the wallets that funded them (read at deposit time) and the payments received */
  function linkRecord(): { depositWallets: string[]; funders: string[]; fundersUnknown: string[]; received: bigint[]; exitedTo: Map<string, PriorExits> } {
    const v = need(vault, 'record');
    const depositWallets: string[] = [];
    const funders: string[] = [];
    const fundersUnknown: string[] = [];
    const received: bigint[] = [];
    const exitedTo = new Map<string, PriorExits>();
    for (const e of v.all()) {
      // WP10e item 4: what this wallet sent to each exit wallet (local only): the payer sums by destination
      if (e.type === 'exited' && e.data.to && e.data.v) { const x = exitedTo.get(e.data.to) ?? { total: 0n, parts: 0 }; exitedTo.set(e.data.to, { total: x.total + BigInt(e.data.v), parts: x.parts + 1 }); }
      if ((e.type === 'deposit' || e.type === 'migration') && e.data.address) depositWallets.push(e.data.address);
      if (e.type === 'deposit' && e.data.funders) funders.push(...e.data.funders.split(',').filter(Boolean));
      // fix3: a deposit whose funders could not be read; one never broadcast (notSentAt) tied that wallet to nothing.
      // An entry without the field (older vaults) means what it meant before: the funders it lists.
      if (e.type === 'deposit' && (e.data.fundersUnknown === '1' || (isFixedEnvelopePool(need(params, 'params')) && !e.data.funders)) && !e.data.notSentAt && e.data.address && !fundersUnknown.includes(e.data.address)) fundersUnknown.push(e.data.address);
      if (e.type === 'note' && e.data.received === '1') received.push(BigInt(e.data.v));
      if (e.type === 'received' && e.data.v) received.push(BigInt(e.data.v));
    }
    // restore-record: the funders of a recovered deposit were read at deposit time and the words cannot bring them
    // back: unknown, so an exit to another wallet asks first (fix3's rule)
    for (const d of recoveredDeposits(v)) {
      depositWallets.push(d.address);
      if (!d.migrated && !fundersUnknown.includes(d.address)) fundersUnknown.push(d.address);
    }
    // merge-2026-11-08 repair: such a wallet keeps the mark (its other funders stay unknown), but the synced windows
    // carry its first funder (fix 6): an exit to that funder is the user's own withdrawal (the exit guard and the
    // dilution), not a stranger's that leaves undiluted once confirmed
    if (fundersUnknown.length) {
      const first = windowFunders();
      for (const a of fundersUnknown) {
        const f = first.get(a);
        if (f && !funders.includes(f)) funders.push(f);
      }
    }
    return { depositWallets, funders, fundersUnknown, received, exitedTo };
  }

  /** merge-2026-11-08 repair: each deposit wallet's first funder, as the synced windows carry it (fix 6), local only */
  function windowFunders(): Map<string, string> {
    const out = new Map<string, string>();
    for (const ev of replica.events) {
      if (ev.kind !== 'deposit' || ev.log.migrated) continue;
      if (isFixedEnvelopePool(need(params, 'params'))) {
        const a = ev.depositor;
        if (a?.funder && toHex(a.pool) === toHex(deps.pool.config)) out.set(new PublicKey(a.signer).toBase58(), new PublicKey(a.funder).toBase58());
        continue;
      }
      const f = depositFunder(ev.meta);
      if (f) out.set(new PublicKey(ev.meta.feePayer).toBase58(), new PublicKey(f).toBase58());
    }
    return out;
  }

  function ownRecord(): GuardInput['own'] {
    const v = need(vault, 'record');
    const deposits: PoolDeposit[] = [];
    const addresses: string[] = [];
    const exits: PoolExit[] = [];
    const payees: { id: string; time: number }[] = [];
    const inflows: { time: number; amount: bigint }[] = [];
    // WP10f item 3: when payments reached this wallet (a received note's landing, a redeemed link's landing)
    const received: { time: number }[] = [];
    // merge-2026-11-08 repair: the funders read for each one-time deposit address (the windows carry the first only)
    const links: { address: string; funder: string }[] = [];
    // merge-2026-11-08 repair (review, session 3): every funder the record names for a deposit address, the connected
    // wallet's included, for the guard's sum check one hop back only (GuardInput.own.fundedBy)
    const fundedBy: { address: string; funder: string }[] = [];
    const attempted = new Set<string>();
    for (const e of v.all()) {
      if (e.type === 'inflow') inflows.push({ time: Number(e.data.time), amount: BigInt(e.data.amount) });
      if (e.type === 'note' && e.data.received === '1' && e.data.landedAt) received.push({ time: Number(e.data.landedAt) });
      if (e.type === 'received' && e.data.at) received.push({ time: Number(e.data.at) });
      if ((e.type === 'deposit' || e.type === 'migration') && e.data.address) {
        addresses.push(e.data.address);
        if (e.data.landedAt) deposits.push({ address: e.data.address, door: BigInt(e.data.door), time: Number(e.data.landedAt), g: Number(e.data.g ?? '0') });
      }
      if (e.type === 'deposit' && (e.data.otk !== undefined || isFixedEnvelopePool(need(params, 'params'))) && e.data.address && e.data.funders && !e.data.notSentAt) {
        for (const f of e.data.funders.split(',').filter(Boolean)) links.push({ address: e.data.address, funder: f });
      }
      if (e.type === 'deposit' && e.data.address && e.data.funders && !e.data.notSentAt) {
        for (const f of e.data.funders.split(',').filter(Boolean)) fundedBy.push({ address: e.data.address, funder: f });
      }
      if (e.type === 'vjs-attempt' && e.data.landedAt) {
        if (e.data.nf1) attempted.add(e.data.nf1);
        if (e.data.exitTo) exits.push({ recipient: e.data.exitTo, amount: BigInt(e.data.vOut), time: Number(e.data.landedAt) });
        if (e.data.payee) payees.push({ id: e.data.payee, time: Number(e.data.landedAt) });
      }
      if (e.type === 'request' && e.data.paidPayee && e.data.paidAt) payees.push({ id: e.data.paidPayee, time: Number(e.data.paidAt) });
    }
    // restore-record: the recovered deposits, and the exits read back from the chain (an 'exited' entry with its time)
    // that no landed attempt of this device names
    for (const d of recoveredDeposits(v)) {
      addresses.push(d.address);
      deposits.push({ address: d.address, door: d.door, time: d.time, g: d.g });
    }
    for (const e of v.all()) {
      if (e.type === 'exited' && e.data.at && e.data.to && e.data.v && !attempted.has(e.id.slice('exited:'.length))) exits.push({ recipient: e.data.to, amount: BigInt(e.data.v), time: Number(e.data.at) });
    }
    // merge-2026-11-08 repair: the deposit addresses whose funders could not be read (fix3's list, a restore from the
    // words included): the guard puts them in any group of the sender's
    return { addresses, deposits, exits, inflows, payees, received, links, fundersUnknown: linkRecord().fundersUnknown, fundedBy };
  }

  function rootContext(): RootContext {
    const cp = replica.latestCheckpoint();
    if (!cp) throw new PlanError('no-checkpoint', 'no checkpoint yet: sync first');
    const p = need(params, 'params');
    const t = replica.checkpointView(cp.tree, cp.count);
    return {
      root: cp.root, siblings: (i) => t.siblings(i), tLo: cp.slot, tHi: cp.slot + BigInt(p.windowSlots),
      bDep: BigInt(cp.count), bExit: BigInt(cp.count), g: BigInt(cp.tree), era: p.era,
    };
  }

  /**
   * F2 (2026-11-30): the envelope face of a private envelope send, in lamports, by planPayment's own rule: the amount of
   * a payment to a Styx address, the amount less F of a claim link (it carries F), the credited value of a claim or a
   * refund. undefined when it is no face: the guard then counts by value, as before.
   */
  /** D75: an envelope payment is its face plus the fees it passes on (none, F or 2F) */
  function envelopeFaceOf(amount: bigint, p: PoolParams): bigint | undefined {
    const reserve = envelopeReserveOf(amount, p);
    return reserve === null ? undefined : amount - reserve;
  }

  const isWholeFace = (amount: bigint) => ENVELOPE_DENOMINATIONS_SOL.some(sol => BigInt(sol) * LAMPORTS_PER_SOL === amount);

  function guardFor(kind: GuardInput['kind'], amount: bigint, recipient: string | undefined, spends: OwnNote[], planId = '', phase: 'plan' | 'send' | 'recheck' = 'plan', requestAt?: number, ownDepositExit = false): GuardVerdict {
    const p = need(params, 'params');
    const strict = isFixedEnvelopePool(p);
    const cp = replica.latestCheckpoint();
    const g = cp ? cp.tree : Number(p.g);
    const landingTime = strict ? Math.min(now(), strictClock?.unixTs ?? now()) : now() + (deps.landingSeconds ?? 5);
    const discreetEarliestLanding = cp && !strict ? Number(cp.unixTs) + Math.ceil((p.epochSlots * p.slotMs) / 1000) : undefined;
    const own = kind === 'exit' && recipient !== undefined && ownWithdrawal(recipient);
    const releaseKey = sha256(new Uint8Array([...need(nk, 'keys'), ...new TextEncoder().encode('p01-guard-release-key')]));
    const record = ownRecord();
    const pool = poolData(true);
    // F2 (2026-11-30): an envelope send on a net envelope pool spends one note of the exact face; the guard counts only
    // deposits of that face. A request payment spends notes with change, as an exit does: counted by value, as before
    const face = strict && kind === 'internal' && requestAt === undefined && isNetEnvelopePool(p) ? envelopeFaceOf(amount, p) : undefined;
    // D75 C2: a withdrawal of exactly a whole face hides among the withdrawals of that amount since the latest receipt
    const sameAmountExits = strict && kind === 'exit' && isWholeFace(amount);
    const v = guardSend({ kind, amount, ...(face !== undefined ? { face } : {}), ...(sameAmountExits ? { sameAmountExits } : {}), landingTime, discreetEarliestLanding, g, params: p, recipient, own: record, pool, ownWithdrawal: own || (strict && kind === 'exit'), releaseKey });
    if (strict) {
      // Low traffic is advisory for private envelopes. Retain the evidence for the sender's warning.
      if (kind === 'internal') {
        for (const reason of v.reasons) {
          if (reason.blocking && ['crowd', 'timing', 'top-up-sum', 'top-up-combo'].includes(reason.code)) {
            reason.blocking = false;
            v.notice = true;
          }
        }
        if (v.notice && !v.reasons.some(r => r.blocking)) {
          v.verdict = 'send';
          v.waitSeconds = 0;
        }
      }
      // A reused public destination is visible on chain. A fulfilled private request is recognizable to its issuer.
      for (const reason of v.reasons) if (reason.code === 'recurrence') reason.blocking = true;
      if (verified?.slot == null || !strictClock || !cp || BigInt(cp.tree) !== p.g || spends.some(note => note.g !== p.g)) {
        v.reasons.push({ code: 'guard-data', blocking: true, detail: 'The wallet needs a current checkpoint confirmed by the pool.' });
      }
      if (kind === 'exit' && recipient) {
        const lr = linkRecord();
        if (lr.exitedTo.has(recipient) && !v.reasons.some(r => r.code === 'recurrence')) v.reasons.push({ code: 'recurrence', blocking: true, detail: 'This wallet has already paid that public destination.' });
        const sl = selfLinkOf(recipient, lr);
        if (sl) v.reasons.push(sl.kind === 'funders-unknown'
          ? { code: 'funders-unknown', blocking: true, detail: 'The funding history of a deposit address is incomplete.' }
          : { code: 'self-link', blocking: true, detail: 'The destination is a deposit address of this wallet or funded one.' });
        if (publicExitRisk(amount, recipient, lr, p)) v.reasons.push({ code: 'exact-exit', blocking: true, detail: 'The public amount matches a received payment or falls outside the standard withdrawal sizes.' });
      }
      if (requestAt !== undefined && requestTimeCheck({ requestSeenAt: requestAt, now: landingTime, amount, params: p, ownDeposits: record.deposits, ownAddresses: record.addresses, poolDeposits: pool.deposits })) {
        v.reasons.push({ code: 'request-time', blocking: true, detail: 'Too few other wallets have funded this request amount since it was seen.' });
      }
      // Founder 2026-12-07 (ownDepositExit.ts): a confirmed withdrawal of the user's own deposits to their own wallet.
      // Decided here, on every check, from the vault's facts of this moment: the notes this payment spends, the
      // connected wallet, the deposit wallets. When it does not hold, nothing above is touched.
      if (ownDepositExit && kind === 'exit' && recipient !== undefined) {
        const vv = need(vault, 'record');
        const all = vv.all();
        const lr = linkRecord();
        const refusal = ownDepositExitRefusal({ confirmed: true, destination: recipient, connected, depositWallets: lr.depositWallets, spends: spends.map(n => spendOrigin(vv.get(n.id), all)) });
        if (refusal === null) {
          v.reasons = relaxOwnDepositExit(v.reasons, publicExitRisk(amount, recipient, lr, p));
          v.ownDepositExit = true;
          if (v.reasons.some(r => r.blocking)) { v.verdict = 'hold'; v.waitSeconds = null; }
          else { v.verdict = 'send'; v.waitSeconds = 0; }
        }
      }
      if (v.verdict === 'send' && v.reasons.some(r => r.blocking)) { v.verdict = 'hold'; v.waitSeconds = null; }
    }
    const young = spends.some((n) => (n.landedAt ?? 0) > now() - YOUNG_SECONDS);
    const seen = young && !v.youngNote ? { ...v, youngNote: true } : v;
    let out: GuardVerdict = strict || own || seen.verdict === 'send' ? seen : { ...seen, verdict: 'send', notice: true, waitSeconds: 0 };
    // Point 84 (founder 2026-10-07): the user's own withdrawal waits for the guard at most until the time limit drawn at
    // its click (withdraw, exitDiluted); before the click, a hold says it would wait at most the longest limit
    if (!strict && own && seen.verdict === 'hold') {
      const c = clicks.get(recipient!);
      if (c && now() >= c.at + c.cap) out = { ...seen, verdict: 'send', capped: true, waitSeconds: 0 };
      else out = { ...seen, waitSeconds: Math.min(seen.waitSeconds ?? Number.POSITIVE_INFINITY, c ? c.at + c.cap - now() : OWN_EXIT_CAP_MAX_SECONDS) };
    }
    // WP10d point 55: the decision goes to the local listeners only (the flow record); nothing is sent anywhere
    emit({
      kind: 'guardDecision', planId, phase, payment: kind, verdict: out.verdict, crowd: out.crowd, threshold: out.threshold, waitSeconds: out.waitSeconds,
      reasons: out.reasons.map((r) => ({ code: r.code, blocking: r.blocking, crowd: r.crowd, detail: r.detail })), at: now(),
    });
    return out;
  }

  function held(planId: string, g: GuardVerdict): never {
    emit({ kind: 'guardHold', planId, crowd: g.crowd, threshold: g.threshold, waitSeconds: g.waitSeconds, reasons: g.reasons.map(r => r.detail) });
    throw new GuardHoldError(g);
  }

  /** Refresh public inputs before work and before every transmission. Never downgrade a strict wallet in place. */
  async function strictCheck(args: GuardArgs, id: string, phase: 'send' | 'recheck', expected?: PoolParams, at?: Attempt) {
    if (!isFixedEnvelopePool(need(params, 'params')) && !isFixedEnvelopePool(await deps.chain.params())) return;
    await sync();
    const p = need(params, 'params');
    if (!isFixedEnvelopePool(p)) throw new PlanError('pool-changed', 'The envelope profile changed. Reopen the wallet.');
    const pinned = prepared.get(id)?.envelopeInputs;
    if (pinned) {
      const ready = new Set(availableEnvelopeNotes(ownNotes(), id).map(n => n.id));
      if (pinned.some(noteId => !ready.has(noteId))) throw new PlanError('envelope-note', 'A selected input is no longer available.');
    }
    const g = guardFor(args.kind, args.amount, args.recipient, args.spends, id, phase, args.requestAt, args.ownDepositExit);
    if (g.verdict !== 'send') held(id, g);
    if (expected && (p.era !== expected.era || p.F !== expected.F || p.C_note !== expected.C_note || p.V_min !== expected.V_min || p.V_exit !== expected.V_exit || p.windowSlots !== expected.windowSlots || p.epochSlots !== expected.epochSlots)) {
      throw new PlanError('pool-changed', 'The payment terms changed. Review a fresh plan.');
    }
    if (at && strictClock && strictClock.slot > at.statement.tHi) throw new PlanError('stale', 'This payment window expired. Review a fresh plan.');
    if (at && [at.statement.nf1, at.statement.nf2].some(nf => replica.nullifiers.has(toHex(nf)))) throw new PlanError('spent', 'The pool has already spent an input of this payment.');
  }

  /**
   * WP10d point 58, WP10e item 4: the default exit shown with a plan is the one exitDiluted then sends (drawn once from
   * the CSPRNG): the shifted exit (linkChecks.shiftedExit, range EXIT_SHIFT_BPS, a core constant), up from the rest of
   * the ready private balance or down keeping the rest private, never a running total at that wallet that matches a
   * received payment within the fees.
   */
  type Dilution = { pieces: bigint[]; kept: bigint; total: bigint; topUp: bigint; noOtherBalance: boolean };
  const dilutions = new Map<string, Dilution>();
  function dilutionFor(address: string, amount: bigint): Dilution {
    const key = `${address}:${amount}`;
    const had = dilutions.get(key);
    if (had) return had;
    const rand = () => { const b = randomBytes(rng, 4); return (((b[0] << 24) >>> 0) + (b[1] << 16) + (b[2] << 8) + b[3]) / 4_294_967_296; };
    const lr = linkRecord();
    const ready = ownNotes().filter((n) => n.state === 'ready').reduce((s, n) => s + n.v, 0n);
    const F = need(params, 'params').F;
    // the residual said plainly (point 66): nothing else in the private balance to mix this exit with
    const d = { ...shiftedExit(amount, lr.received, ready, F, rand, lr.exitedTo.get(address), need(params, 'params').V_exit), noOtherBalance: ready - amount - F < EXIT_GRID };
    dilutions.set(key, d);
    return d;
  }

  /**
   * Point 82: the user's OWN withdrawal, which keeps the exit guard and the dilution: a payout to the connected wallet,
   * to an address it withdrew to before, or to one of its deposit wallets or their funders (the self-link).
   */
  function ownWithdrawal(address: string): boolean {
    if (address === connected) return true;
    const lr = linkRecord();
    // fix3: funders that could not be read ask for a confirmation; they do not make every address the user's own
    const sl = selfLinkOf(address, lr);
    return (!!sl && sl.kind !== 'funders-unknown') || lr.exitedTo.has(address);
  }

  function publicExitRisk(amount: bigint, recipient: string, lr: ReturnType<typeof linkRecord>, p: PoolParams) {
    // D75 C2: a whole face is the common withdrawal of a fixed-envelope pool, the received one included; it waits for
    // withdrawals of the same amount instead (guardFor, sameAmountExits) and is not refused as the received amount
    if (isFixedEnvelopePool(p) && isWholeFace(amount)) return null;
    return exactExitRisk(amount, lr.received, p.F, lr.exitedTo.get(recipient));
  }

  function requestFirstSeen(text: string, supplied?: number): number {
    const key = text.trim();
    const observed = requestSeen.get(key) ?? now();
    const seen = isFixedEnvelopePool(need(params, 'params')) ? observed : Math.min(supplied ?? observed, observed);
    requestSeen.set(key, seen);
    return seen;
  }

  /** WP10d points 54, 58 and 59: the self-link, the exact-exit and the request-time checks on the local record */
  function linkChecks(plan: PaymentPlan, requestSeenAt?: number): PaymentPlan {
    const p = need(params, 'params');
    const lr = linkRecord();
    if (plan.to.kind === 'address') {
      const sl = selfLinkOf(plan.to.address, lr);
      if (sl) plan.selfLink = sl;
      // point 82: the exact-amount check and the shifted withdrawal are for the user's own withdrawal only; paying
      // someone else's address, the amount is the payee's
      const risk = (isFixedEnvelopePool(p) || ownWithdrawal(plan.to.address)) ? publicExitRisk(plan.amount, plan.to.address, lr, p) : null;
      if (risk) { plan.exactExit = risk; plan.dilution = dilutionFor(plan.to.address, plan.amount); }
    }
    if (plan.to.kind === 'request') {
      const seen = requestFirstSeen(plan.to.text, requestSeenAt);
      const own = ownRecord();
      const w = requestTimeCheck({ requestSeenAt: seen, now: now(), amount: plan.amount, params: p, ownDeposits: own.deposits, ownAddresses: own.addresses, poolDeposits: poolData(true).deposits });
      if (w) plan.requestTime = w;
    }
    return plan;
  }

  /** D76: the secret a static entry was made from: the pool's under the config it names, or (unmarked) the words' own */
  function staticSecret(data: Record<string, string>): Uint8Array {
    const ms = need(msMem, 'static');
    if (data.keys !== POOL_KEYS) return ms;
    return data.pool && data.pool !== toHex(deps.pool.config)
      ? poolSecret(ms, { deployment: deps.pool.deployment, config: fromHex(data.pool) })
      : need(pms, 'static');
  }

  /**
   * the static addresses to scan: those in the vault (with beta_d), and 1..STATIC_GAP after a restore from the words.
   * D76: an entry is scanned under the secret it was made from (staticSecret); after a restore, each d under this
   * pool's own secret and under the words' secret itself.
   */
  async function staticScan(v: Vault): Promise<StaticScan | undefined> {
    const secrets = { pool: need(pms, 'static'), legacy: need(msMem, 'static') };
    const ds = new Map<string, { d: number; ms: Uint8Array; beta?: Uint8Array }>();
    for (const e of v.all()) {
      if (e.type !== 'static') continue;
      const kind = e.data.keys === POOL_KEYS ? 'pool' : 'legacy';
      ds.set(`${kind}:${Number(e.data.d)}`, { d: Number(e.data.d), ms: staticSecret(e.data), beta: fromHex(e.data.beta) });
    }
    // recoverable mode: beta_d derives from the secret, so a payment to a static address is spendable from the words alone
    if (await deps.storage.get(RESTORED_KEY)) {
      for (let d = 1; d <= STATIC_GAP; d++) {
        for (const kind of ['pool', 'legacy'] as const) {
          const ms = secrets[kind];
          if (!ds.has(`${kind}:${d}`)) ds.set(`${kind}:${d}`, { d, ms, beta: mode === 'recoverable' ? betaStatic(ms, d) : undefined });
        }
      }
    }
    if (ds.size === 0) return undefined;
    return { pool: deps.pool.config, keys: [...ds.values()].map((k) => ({ d: k.d, sk: staticKeys(k.ms, k.d).sk, beta: k.beta })) };
  }

  /** WP10c: the job id of a statement on the worker (relayer/index.ts jobIdOf), computed on the device */
  const jobIdHex = (statement: Uint8Array) => toHex(sha256(statement).subarray(0, 16));

  /**
   * fix-2026-10-11 D1: hands one submission to the relayer. A refusal (4xx) throws as before. A failure that says nothing
   * of the submission is never taken for "not sent" (2026-10-10 18:05Z: the site's forward gave up after 15 s, answered
   * 503, and the worker had taken the job: it landed, and the client sent it again): the wallet says it is still
   * processing, asks the job's status where the relayer serves one, and sends the same bytes again only while the job
   * is not known there (the worker answers a copy of a job it holds with that job: relayer/index.ts). Returns the first
   * failure when the relayer never acknowledged the job (the caller throws it if nothing lands), else null.
   */
  async function handOver(body: Uint8Array, planId: string, id: string, tHi: bigint, o: { resendMs?: number; catchUpRetryMs?: number }, beforeSubmit: () => Promise<void>): Promise<unknown> {
    let first: unknown;
    // w1fix-2026-10-17: a relayer still catching up with the pool kept nothing (transport/http.ts isCatchingUp): the
    // same bytes again after a growing wait, said plainly, while the statement can still land
    const t0 = Date.now();
    for (let k = 0; ; k++) {
      await beforeSubmit();
      try { await deps.relayer.submit(body); return null; } catch (e) {
        if (!isCatchingUp(e)) { if (refusalStatus(e) !== null) throw e; first = e; break; }
      }
      const wait = Math.min((o.catchUpRetryMs ?? CATCH_UP_RETRY_MS) * 2 ** Math.min(k, 16), CATCH_UP_RETRY_MAX_MS);
      const c = await deps.chain.clock().catch(() => null);
      if ((c && c.slot + CATCH_UP_STOP_SLOTS >= tHi) || Date.now() - t0 + wait > CATCH_UP_MAX_MS) {
        throw new PlanError('catching-up', 'the relayer is still catching up with the pool: nothing was sent, try again in a few minutes');
      }
      emit({ kind: 'relayerCatchingUp', planId, retryInMs: wait });
      await new Promise((r) => setTimeout(r, wait));
    }
    emit({ kind: 'stillProcessing', planId });
    for (let k = 0; k < HANDOVER_RESENDS; k++) {
      await new Promise((r) => setTimeout(r, (o.resendMs ?? 3_000) * 2 ** k));
      const s = deps.relayer.status ? await deps.relayer.status(id).catch(() => null) : null;
      if (s && s.state !== 'unknown') return null; // the relayer holds it (or already ended it): follow it
      // The first transmission may have landed. Follow that attempt if a new one is no longer permitted.
      try { await beforeSubmit(); } catch { return first; }
      try { await deps.relayer.submit(body); return null; } catch (e) { if (refusalStatus(e) !== null) return first; }
    }
    return first;
  }

  /**
   * WP10c (the live flood of 2026-10-06): wait for a landing while following the job on the worker when it serves
   * a status. Queued or running: the wait goes on past waitLandingMs (up to queueWaitMs), so a long queue never makes
   * the wallet prove again for a job still on its way; refused or failed: return at once, so the next attempt proves
   * on the newest checkpoint without waiting out the landing wait. Without a status, the chain alone decides.
   * speed2-2026-10-15 item 4: a status that names the landed transaction is checked on the chain (chain.landingOf: that
   * transaction carries this payment's VJS) and the landing is its slot; otherwise the feed still decides.
   */
  async function waitLanding(landed: Promise<bigint>, id: string, planId: string, tHi: bigint, nf1: string, o: { waitLandingMs?: number; statusPollMs?: number; queueWaitMs?: number }): Promise<bigint | null> {
    const t0 = Date.now();
    const soft = t0 + (o.waitLandingMs ?? 120_000);
    const hard = t0 + Math.max(o.queueWaitMs ?? 1_800_000, o.waitLandingMs ?? 120_000);
    const poll = o.statusPollMs ?? LANDING_POLL_MS;
    let lastPos = -1;
    for (;;) {
      const left = Math.min(poll, Math.max(0, soft - Date.now()) || poll);
      const r = await Promise.race([landed, new Promise<null>((ok) => setTimeout(() => ok(null), left))]);
      if (r !== null) return r;
      let s: { state: string; reason?: string; position?: number; signature?: string } | null = null;
      if (deps.relayer.status) s = await deps.relayer.status(id).catch(() => null);
      if (s?.state === 'landed' && s.signature && deps.chain.landingOf) {
        const slot = await deps.chain.landingOf(s.signature, nf1).catch(() => null);
        if (slot !== null) return slot;
      }
      // a refusal because the note is already in flight or reserved (an earlier attempt of this payment, still on its
      // way) is waited out like a running job: the earlier attempt may land (its landing resolves this wait)
      const inFlight = !!s && s.state === 'refused' && /^(nullifier|reserved)$/.test((s as { reason?: string }).reason ?? '');
      if (s && (s.state === 'refused' || s.state === 'failed') && !inFlight) return null;
      // in flight elsewhere: waited for up to the landing wait only (the earlier attempt may be a held discreet one)
      if (inFlight && Date.now() >= soft) return null;
      // a discreet job the relayer holds for its random release is alive too, until its t_hi (WP10d live finding
      // 2026-10-07: a held exit part landed after the landing wait and the wallet had already retried)
      const alive = !!s && (s.state === 'queued' || s.state === 'running' || s.state === 'landed' || s.state === 'discreet' || inFlight);
      const pos = s?.state === 'running' ? 0 : s?.state === 'queued' && typeof s.position === 'number' ? s.position : -1;
      if (pos >= 0 && pos !== lastPos) { lastPos = pos; emit({ kind: 'queued', planId, position: pos }); }
      if (Date.now() >= (alive ? hard : soft)) return null;
      // a job still listed past its statement's t_hi can no longer land
      if (alive && s!.state !== 'landed') { const c = await deps.chain.clock().catch(() => null); if (c && c.slot > tHi) return null; }
    }
  }

  let currentSync: Promise<SyncedEvent[]> | undefined;
  function sync(): Promise<SyncedEvent[]> {
    if (!currentSync) currentSync = syncOnce().finally(() => { currentSync = undefined; });
    return currentSync;
  }

  async function syncOnce(): Promise<SyncedEvent[]> {
    const v = need(vault, 'sync');
    verified = null;
    strictClock = undefined;
    const live = await deps.chain.params();
    if (isFixedEnvelopePool(need(params, 'params')) && (!isFixedEnvelopePool(live) || live.era !== params!.era)) throw new PlanError('pool-changed', 'The envelope profile changed. Reopen the wallet.');
    params = { ...live, doors: [...live.doors] };
    await replica.pull(deps.mirror);
    const confirmed = await verifySynced();
    const clock = isFixedEnvelopePool(live) ? await deps.chain.clock() : undefined;
    // A rebuild replaces the event objects. Replay its history, including a window pulled before a failed sync.
    const start = replica.events[scannedCount - 1] === lastScanned ? scannedCount : 0;
    const evs = replica.events.slice(start);
    const era = need(params, 'params').era;
    const hasPayment = evs.some(e => e.kind === 'vjs');
    // A saved detection may become spendable after a backup is restored even when the pool was idle.
    const needStaticKeys = hasPayment || v.all().some(e => e.type === 'static-detected' && !e.data.noteId);
    const statics = needStaticKeys ? await staticScan(v) : undefined;
    const recover = mode === 'recoverable' && (hasPayment || evs.some(e => e.kind === 'deposit'));
    let from = recover ? await readNumber(SCAN_FROM_KEY) : 0n;
    const hits = await scanEvents(h, nk!, v, evs, era, statics, recover ? recoverScan(from) : undefined);
    // recoverable mode: an index found moves the window, and the same events are scanned again until none is new
    for (;;) {
      if (!recover) break;
      const found = hits.reduce((mx, x) => (x.index !== undefined && x.index + 1n > mx ? x.index + 1n : mx), 0n);
      if (found <= from) break;
      from = found;
      await deps.storage.put(SCAN_FROM_KEY, new TextEncoder().encode(from.toString()));
      await raiseCounter(deps.storage, DEP_CTR_KEY, found + RECOVER_GAP);
      hits.push(...(await scanEvents(h, nk!, v, evs, era, statics, recoverScan(from))));
    }
    // a note found and spent in the same batch (always the case right after a restore) is marked spent from the
    // nullifiers the replica holds; the scan alone marks only notes it knew before the batch
    for (const e of v.all()) {
      if (e.type === 'note' && e.data.nf && e.data.spent !== '1' && replica.nullifiers.has(e.data.nf)) await v.update(e.id, { data: { spent: '1' } });
    }
    // restore-record 2026-10-15: the user's own exits, read back from the chain: a VJS that spent a note of this wallet
    // and paid out (v_out > 0) to a wallet. Kept like a landed exit (WP10e item 4), with its time, so later exits sum by
    // destination and the guard sees them again after a restore; an exit this device recorded is not written twice
    const mine = new Set<string>();
    for (const e of v.all()) if (e.type === 'note' && e.data.nf) mine.add(e.data.nf);
    for (const ev of replica.events) {
      if (ev.kind !== 'vjs' || ev.meta.vOut <= 0n || !(mine.has(toHex(ev.log.nf1)) || mine.has(toHex(ev.log.nf2)))) continue;
      const id = `exited:${toHex(ev.log.nf1)}`;
      if (v.get(id)) continue;
      await v.writePending([{ id, type: 'exited', value: '0', clear: { kind: 'never' }, data: { to: new PublicKey(ev.meta.recipient).toBase58(), v: ev.meta.vOut.toString(), at: String(ev.meta.unixTs) } }]);
    }
    for (const hit of hits) if (hit.kind === 'deposit') emit({ kind: 'depositConfirmed', noteId: hit.noteId, door: hit.v, slot: hit.slot });
    const crowd = replica.depositCount;
    for (const n of ownNotes()) {
      if (n.state === 'ready' && hits.some((x) => x.noteId === n.id)) emit({ kind: 'noteReady', noteId: n.id, v: n.v });
      if (n.state === 'maturing') emit({ kind: 'maturity', noteId: n.id, secondsLeft: maturityLeft(n).seconds, crowd });
    }
    // an attempt can no longer land only once the synced windows pass its t_hi: the clock alone would
    // clear a note that landed in an epoch the mirror has not completed yet
    const synced = replica.latestCheckpoint();
    if (synced) await v.clearExpired(Number(synced.slot), 0);
    if (clock && confirmed.complete && confirmed.slot !== null && clock.slot >= confirmed.slot && clock.slot < confirmed.slot + BigInt(live.windowSlots)) strictClock = clock;
    verified = { slot: confirmed.slot };
    scannedCount = start + evs.length;
    lastScanned = replica.events[scannedCount - 1];
    return evs;
  }

  /**
   * The synced windows against the chain (global reads only): the latest checkpoint's root must be the
   * root of the synced leaves and must match the chain's checkpoint table; the accumulator must match
   * whenever no VJS landed after the synced windows, and can never be behind them. verify3 F7: the row's slot too (the
   * same read, no extra call), so no mirror can move the wallet's clock; returns the slot the chain confirmed, or null
   * when no row could be read. A strict spend also requires the mirror to cover every confirmed pool spend.
   */
  async function verifySynced(): Promise<{ slot: bigint | null; complete: boolean }> {
    const cp = replica.latestCheckpoint();
    let confirmed: bigint | null = null;
    let finalizedAccumulator: AccumulatorState | undefined;
    if (cp) {
      if (toHex(replica.checkpointView(cp.tree, cp.count).root()) !== toHex(cp.root)) throw new SyncError('checkpoint root does not match the synced leaves');
      const snapshot = await deps.chain.finalizedState?.(cp.number);
      finalizedAccumulator = snapshot?.accumulator;
      const row = snapshot ? snapshot.row : await deps.chain.checkpointRow?.(cp.number);
      if (row && (row.tree !== cp.tree || row.count !== cp.count || toHex(row.root) !== toHex(cp.root) || (row.slot !== undefined && row.slot !== cp.slot))) throw new SyncError('checkpoint does not match the chain');
      if (row && row.slot !== undefined) confirmed = cp.slot;
    }
    let acc = finalizedAccumulator ?? await deps.chain.accumulator();
    // the mirror builds a window once its epoch is finalized on the worker's node, and this read may reach a node a
    // slot behind it: read the chain once more after a pause before calling it a mismatch. Nothing is applied
    // meanwhile; still behind, it is one, and the kept windows are read again (founder go 2026-10-15)
    if (acc.index < replica.accIndex) {
      await new Promise((r) => setTimeout(r, REREAD_MS));
      acc = await deps.chain.accumulator();
    }
    if (acc.index < replica.accIndex) throw new SyncError('the mirror shows more VJS than the pool accumulator');
    if (acc.index === replica.accIndex) replica.verify(acc);
    return { slot: confirmed, complete: acc.index === replica.accIndex };
  }

  /**
   * The wait the screens show for a maturing note, display only (the rule, maturitySeconds in the guard, is unchanged).
   * fix/maturity-display 2026-10-15: the measured model (wallet/maturity.ts): the next checkpoint row, the end of the
   * mirror window that holds it, then the page's fetch, at the chain's slot time and P(8). The 2026-10-15 release
   * showed the next row only, about 1 min for about 3 min on devnet. A range when the mirror's grid is not known.
   */
  let gridMemo: { n: number; E: number; v: ReturnType<typeof gridFirstSlot> } = { n: -1, E: 0, v: null };
  function maturityLeft(n: OwnNote): { seconds: number; minSeconds?: number } {
    const p = need(params, 'params');
    const cp = replica.latestCheckpoint();
    if (gridMemo.n !== replica.windowSlots.length || gridMemo.E !== p.epochSlots) gridMemo = { n: replica.windowSlots.length, E: p.epochSlots, v: gridFirstSlot(replica.windowSlots, p.epochSlots) };
    return maturityShown({
      now: now(), landedAt: n.landedAt ?? 0, checkpoint: cp ? { slot: cp.slot, unixTs: Number(cp.unixTs) } : null, syncedEpochs: replica.nextEpoch,
      epochSlots: p.epochSlots, slotMs: observedSlotMs(replica.checkpoints) ?? p.slotMs, grid: gridMemo.v, chainMaturitySeconds: p.chainMaturitySeconds ?? 0,
    });
  }

  return {
    on(l: StyxListener) { listeners.add(l); return () => listeners.delete(l); },
    hashes: h,
    /**
     * `ms` (words mode, wallet-2026-11-04): a master secret the caller already drew from the CSPRNG (easy.ts
     * newWordsBalance), because the store's name and seal derive from it; never from a wallet signature either.
     */
    async create(o: { mode?: WalletMode; ms?: Uint8Array } = {}): Promise<CreatedWallet> {
      if (o.ms && o.ms.length !== 32) throw new Error('ms: 32 bytes');
      const ms = o.ms ? o.ms.slice() : newMasterSecret(rng); // from the CSPRNG, never from a wallet signature
      const m = o.mode ?? 'everlasting';
      await deps.storage.put(MS_KEY, ms);
      await deps.storage.put(MODE_KEY, new TextEncoder().encode(m));
      await open(ms, m);
      return { words: wordsOf(ms), mode: m };
    },
    /** Restore from the 24 words, and the latest backups when given (each decrypted under bk). */
    async restore(o: { words: string[]; mode?: WalletMode; backups?: Uint8Array[] }) {
      const ms = msFromWords(o.words);
      const m = o.mode ?? 'everlasting';
      await deps.storage.put(MS_KEY, ms);
      await deps.storage.put(MODE_KEY, new TextEncoder().encode(m));
      await deps.storage.put(RESTORED_KEY, new TextEncoder().encode('1'));
      // recoverable mode: the indices handed out before are not known yet; new ones start past the first gap
      if (m === 'recoverable') await deps.storage.put(DEP_CTR_KEY, new TextEncoder().encode(RECOVER_GAP.toString()));
      await open(ms, m);
      for (const b of o.backups ?? []) await vault!.importEntries(restoreEntries(keys!.bk, b));
      if (o.backups?.length) await repairNotes(vault!);
    },
    async unlock() {
      const ms = await deps.storage.get(MS_KEY);
      if (!ms) throw new Error('no wallet on this device');
      const m = new TextDecoder().decode((await deps.storage.get(MODE_KEY)) ?? new Uint8Array()) as WalletMode;
      await open(ms, m === 'recoverable' ? 'recoverable' : 'everlasting');
    },
    lock() { keys = null; nk = null; msMem = null; pms = null; vault = null; depositReceipts.clear(); verified = null; unsubscribeLogs?.(); unsubscribeLogs = null; },
    mode: () => mode,
    nk: () => need(nk, 'nk'),
    vault: () => need(vault, 'vault'),
    poolParams: () => need(params, 'params'),
    replica,
    sync,
    notes: ownNotes,
    depositStatus(signature: string) {
      const id = depositReceipts.get(signature);
      const entry = id && vault?.get(id);
      if (!entry) return null;
      const note = entry.data.noteId && ownNotes().find(n => n.id === entry.data.noteId);
      if (!note || note.state === 'pending') return { state: 'submitted' as const, credited: BigInt(entry.value) };
      if (note.state !== 'maturing') return { state: note.state, credited: note.v };
      const wait = maturityLeft(note);
      return { state: note.state, credited: note.v, secondsLeft: wait.seconds, secondsLeftMin: wait.minSeconds };
    },
    async preload() { await deps.relayer.submitter(); },
    connect(address: string) { connected = address; emit({ kind: 'walletConnected', address }); },
    balance(): Balance {
      const notes = ownNotes().filter((n) => n.state !== 'spent');
      const ready = notes.filter((n) => n.state === 'ready').reduce((s, n) => s + n.v, 0n);
      // founder 2026-12-07: whether the note can leave by the own-deposit withdrawal to the connected wallet
      // (ownDepositExit.ts); the field is absent when it cannot, so a wallet with no connected wallet reads as before
      const vv = need(vault, 'vault');
      const entries = connected === null ? [] : vv.all();
      const ownExit = (n: OwnNote) => connected !== null && ownDepositExitRefusal({ confirmed: true, destination: connected, connected, depositWallets: [], spends: [spendOrigin(vv.get(n.id), entries)] }) === null;
      const envelopes = params && isFixedEnvelopePool(params) ? availableEnvelopeNotes(notes).flatMap(n => {
        const feeReserve = feeReserveOf(n);
        const faceSol = noteFace(n, feeReserve);
        return faceSol === null ? [] : [{ id: n.id, faceSol, feeReserve, ...(ownExit(n) ? { ownDepositExit: true as const } : {}) }];
      }) : undefined;
      const readyFeeReserve = notes.reduce((sum, n) => sum + (n.state === 'ready' ? feeReserveOf(n) : 0n), 0n);
      const crowd = replica.depositCount;
      const maturing = notes.filter((n) => n.state === 'maturing').map((n) => {
        const m = maturityLeft(n);
        const feeReserve = feeReserveOf(n);
        return { id: n.id, v: n.v, ...(feeReserve ? { feeReserve } : {}), secondsLeft: m.seconds, ...(m.minSeconds !== undefined ? { secondsLeftMin: m.minSeconds } : {}), crowd };
      });
      const v1 = heldV1();
      const v1L = v1.reduce((s, n) => s + n.lamports, 0n);
      const v2L = ready + maturing.reduce((s, n) => s + n.v, 0n);
      return { totalLamports: v1L + v2L, v1: { notes: v1, lamports: v1L }, v2: { ready, ...(envelopes ? { envelopes } : {}), ...(readyFeeReserve ? { readyFeeReserve } : {}), maturing, lamports: v2L }, backup: need(vault, 'vault').backupState() };
    },
    /**
     * Deposit one door from a one-time address. The new secrets are written, pending, to the vault and a local medium BEFORE the signature.
     * WP10f item 2 (forensics pass 2: 10M + 50M doors from one wallet in the same second published the amount): one door
     * per deposit action. Outside the fixed-envelope profile a wallet that deposited less than SPREAD_MIN_S ago is refused; several doors go spread over
     * time (planDeposit, depositSpreadSeconds).
     * framedesign-2026-10-20 (founder decision: several deposits in a row, an explicit choice per funding, after a warning
     * that they can be added up and linked to the payment): `chain` names one such funding (32 hex digits drawn by the
     * screen at the user's confirm). The doors of one chain go back to back; the first still waits out the hour after
     * any other deposit of this wallet, and any deposit outside the chain still waits out the hour after it.
     */
    async deposit(door: bigint, signer0: DepositSigner, o?: { chain?: string; expectedFee?: bigint | null }): Promise<string> {
      // privacy-2026-11 fix 2: a deposit ends the top-ups drawn so far; the next payment draws its own door
      topUpDraws.clear();
      const v = need(vault, 'deposit');
      const p = need(params, 'params');
      if (!p.doors.includes(door)) throw new PlanError('door', 'deposits are made in doors only');
      const quote = isNetEnvelopePool(p) ? envelopeDepositQuote(door, p) : null;
      if (o?.expectedFee !== undefined && (quote?.fee ?? null) !== o.expectedFee) {
        throw new PlanError('deposit-quote', 'The pool deposit quote changed. Review the new amount before signing.');
      }
      if (o?.chain !== undefined && !CHAIN.test(o.chain)) throw new PlanError('deposit-spacing', 'a chained funding is named by 32 hex digits');
      if (v.backupState().blockNewNotes) throw new PlanError('backup', 'back up the wallet before adding new notes');
      // option d (wallet-2026-11-04): the one-time deposits of this balance are spaced like the deposits of one wallet,
      // from every deposit of the balance, and a wallet's own deposit waits out the hour after a one-time one too: two
      // keys funded from one wallet minutes apart would show their sum one hop back
      const oneTime = !!signer0.oneTimeKeys || !!signer0.oneTime;
      const spaced = (e: { data: Record<string, string> }) => (oneTime ? true : e.data.address === signer0.address || e.data.otk !== undefined);
      // a deposit the wallet never sent (notSentAt, below) published nothing and does not count; one of the same chain
      // does not hold the next. merge-2026-11-08 repair (D17): from the latest of its press, its broadcast and its
      // landing (a one-time deposit pressed an hour ago may have gone out a minute ago)
      const last = lastDeposit(v, spaced, { chain: o?.chain, presses: true });
      if (last > 0 && now() - last < SPREAD_MIN_S) throw spacingError(last);
      // option d: the key is drawn only once the deposit is allowed, so a refused deposit uses up no key. D17: the key
      // checks the spacing again once funded, right before it signs (its entry's id is known below)
      const at: { id: string; chain?: string } = { id: '', chain: o?.chain };
      const signer = signer0.oneTimeKeys ? await drawOneTimeKey(signer0.oneTimeKeys, v, broadcastGate(v, at)) : signer0;
      const sec = await depositSecrets();
      const { x } = depositX(h, nk!, 0n, sec.beta, sec.psi, sec.r);
      const id = `dep:${toHex(x)}`;
      at.id = id;
      // option d: a one-time key is funded while its deposit waits, so its funders are read after the funding; until
      // then they are unknown (fix3's safe side: an exit to another wallet asks first)
      const fr = signer.oneTime ? { funders: '', unknown: true } : await fundersOf(signer);
      const data: Record<string, string> = { x: toHex(x), door: door.toString(), address: signer.address, beta: toHex(sec.beta), psi: toHex(sec.psi), r: toHex(sec.r), funders: fr.funders, ...(fr.unknown ? { fundersUnknown: '1' } : {}), ...(o?.chain ? { chain: o.chain } : {}), ...(signer.oneTime ? { otk: signer.oneTime.index.toString() } : {}), sentAt: String(now()) };
      if (quote) data.expectedEnvelopeFee = quote.fee.toString();
      await v.writePending([{ id, type: 'deposit', value: (quote?.noteValue ?? mintedValue(door, p.depositFeeBps)).toString(), clear: { kind: 'never' }, data }]);
      emit({ kind: 'backupWritten', ids: [id] });
      const send = () => sendPendingDeposit(v, id, door, x, signer, quote?.fee, quote ? quote.noteValue - door : undefined);
      return signer.oneTime ? withFundingKey(signer.address, send) : send();
    },
    /**
     * Option d (wallet-2026-11-04): the one-time deposits this device started that were neither sent (depositedAt) nor
     * seen landing, nor cancelled before any funding (notSentAt): their key may hold its funding. Local only, no read.
     */
    pendingOneTime(): { id: string; door: bigint; address: string; index: bigint; sentAt: number }[] {
      const v = need(vault, 'pending');
      return v
        .all()
        .filter((e) => e.type === 'deposit' && e.data.otk !== undefined && e.status !== 'confirmed' && !e.data.landedAt && !e.data.notSentAt && !e.data.depositedAt)
        .map((e) => ({ id: e.id, door: BigInt(e.data.door), address: e.data.address, index: BigInt(e.data.otk), sentAt: Number(e.data.sentAt || 0) }));
    },
    /**
     * Option d: finishes one-time deposit `id` with the same key and the same note secrets (a page closed while it
     * waited for its funding). The signer refuses a key that already spent its funding (`resume`).
     */
    async resumeOneTime(id: string, keys2: OneTimeKeys, accepted?: { address: string; expectedFee: bigint; noteValue?: bigint }): Promise<string> {
      // privacy-2026-11 fix 2: a deposit ends the top-ups drawn so far (merge-2026-11-08 repair: a resume is a deposit too)
      topUpDraws.clear();
      const v = need(vault, 'resume');
      const e = v.get(id);
      if (!e || e.type !== 'deposit' || e.data.otk === undefined || e.status === 'confirmed' || e.data.landedAt || e.data.notSentAt || e.data.depositedAt) throw new PlanError('deposit-key', 'no one-time deposit waits under this id');
      const index = BigInt(e.data.otk);
      // D76: a key drawn before is the words' secret's own, a key drawn since is this pool's; the entry names its address
      const seed = [need(pms, 'resume'), keys!.ms].map((ms) => depositKeySeed(ms, index)).find((s) => new PublicKey(ed25519.getPublicKey(s)).toBase58() === e.data.address);
      if (!seed) throw new PlanError('deposit-key', 'this deposit was not made with a key of these words');
      const address = e.data.address;
      // merge-2026-11-08 repair (D17): spaced like any deposit of the balance, from every other one (not its own press),
      // here and again once the key holds its funding
      const chain = e.data.chain;
      const last = lastDeposit(v, () => true, { chain, except: id, presses: true });
      if (last > 0 && now() - last < SPREAD_MIN_S) throw spacingError(last);
      const face = BigInt(e.data.door);
      return withFundingKey(address, async () => {
        let expectedFee = e.data.expectedEnvelopeFee === undefined ? undefined : BigInt(e.data.expectedEnvelopeFee);
        // D75: the credit beyond the door this deposit was quoted with (its entry's value): F or 3F
        let prepaid = expectedFee === undefined ? undefined : BigInt(e.value) - face;
        const live = await deps.chain.params();
        const net = isNetEnvelopePool(live);
        const quote = net && live.doors.includes(face) ? envelopeDepositQuote(face, live) : undefined;
        const credit = quote !== undefined && quote.noteValue - face !== prepaid;
        const changed = quote !== undefined && (quote.fee !== expectedFee || credit);
        // a new credit is taken only when the accepted quote names it
        if (changed && (!accepted || accepted.expectedFee !== quote.fee || accepted.address !== address || (credit && accepted.noteValue !== quote.noteValue))) {
          const previousTotal = face + KAPPA + (expectedFee === undefined ? 0n : (prepaid ?? live.F) + expectedFee);
          throw Object.assign(new Error('The deposit terms changed. Review a new quote before signing.'), {
            code: 'deposit-quote', quote: { ...quote, address, previousTotal },
          });
        }
        if (accepted && !changed) throw new PlanError('deposit-quote', 'The deposit quote changed again. Review it again.');
        if (changed || e.data.repriced === '1') {
          if (!keys2.verifyRequote) throw Object.assign(new Error('Cannot verify the funding history'), { code: 'requote-unverified' });
          await keys2.verifyRequote(address, Number(e.data.sentAt));
          const current = await deps.chain.params();
          if (vault !== v || v.get(id) !== e) throw new PlanError('deposit-key', 'The pending deposit changed during verification');
          const again = isNetEnvelopePool(current) ? envelopeDepositQuote(face, current) : undefined;
          if (!again || again.fee !== quote?.fee || again.noteValue !== quote.noteValue) {
            throw new PlanError('deposit-quote', 'The quote changed during verification. Review it again.');
          }
          if (changed) {
            expectedFee = quote.fee;
            prepaid = quote.noteValue - face;
            await v.update(id, { value: quote.noteValue.toString(), data: { expectedEnvelopeFee: expectedFee.toString(), repriced: '1' } });
          }
        }
        assertDepositTerms(face, expectedFee, { netEnvelopeDeposits: net, depositFeeBps: live.depositFeeBps, envelopePrepaid: envelopePrepaid(live) }, prepaid);
        const pending = v.get(id);
        const spacing = broadcastGate(v, { id, chain });
        const signer = keys2.bind({ index, seed, address }, { resume: true, beforeBroadcast() {
          if (vault !== v || v.get(id) !== pending) throw new PlanError('deposit-key', 'The pending deposit changed before signing');
          spacing();
        } });
        if (signer.address !== address || signer.oneTime?.index !== index) throw new Error('one-time signer: not the key asked');
        return sendPendingDeposit(v, id, face, fromHex(e.data.x), signer, expectedFee, prepaid);
      }, !!accepted || e.data.repriced === '1');
    },
    /**
     * WP10f item 2 (replaces the single approval for several doors of founder point 22): several doors from one wallet
     * at once publish their sum, so more than one door is refused before anything is written or asked; one door is a
     * deposit. Further doors go one at a time, hours apart (planDeposit, depositSpreadSeconds).
     */
    async depositMany(doors: bigint[], signer: DepositSigner): Promise<string[]> {
      if (doors.length === 0) return [];
      if (doors.length > 1) throw new PlanError('deposit-split', 'several doors from one wallet at once would show the amount: deposit them one at a time, hours apart (planDeposit)');
      return [await this.deposit(doors[0], signer)];
    },
    /**
     * WP10f item 2: the doors of a top-up of `targetLamports`, largest first, each after a random spread of
     * SPREAD_MIN_S to SPREAD_MAX_S (the CSPRNG) since the previous one: spreadSeconds[0] = 0.
     */
    planDeposit(o: { targetLamports: bigint }): { pieces: bigint[]; spreadSeconds: number[] } {
      const p = need(params, 'params');
      const ps = planTopUp({ targetLamports: o.targetLamports, balanceLamports: 0n, doors: p.doors, rng });
      const immediate = isFixedEnvelopePool(p);
      return { pieces: ps.map((x) => x.door), spreadSeconds: ps.map((x, i) => (immediate || i === 0 ? 0 : x.delaySeconds - ps[i - 1].delaySeconds)) };
    },
    /** WP10f item 2: a random wait between two deposits of one wallet, SPREAD_MIN_S to SPREAD_MAX_S (the CSPRNG) */
    depositSpreadSeconds(): number {
      if (params && isFixedEnvelopePool(params)) return 0;
      const b = randomBytes(rng, 4);
      return SPREAD_MIN_S + Math.floor(((((b[0] << 24) >>> 0) + (b[1] << 16) + (b[2] << 8) + b[3]) / 4_294_967_296) * (SPREAD_MAX_S - SPREAD_MIN_S));
    },
    /**
     * The doors a scheduled send deposits so that one VJS pays `amountLamports` (topup.planPaymentTopUp over the unspent
     * notes of the tree the next deposit lands in); `oneDoor`: a single door or null (sdkux-2026-10-17).
     * privacy-2026-11 fix 2: the door is drawn (topup.topUpChoices); the draw is kept for the same payment and the same
     * choices until the next deposit of this wallet, so what a screen shows (the door, its fee) is what the click
     * deposits, and a next payment draws again. `maxDoorSum`: what the deposit wallet can pay (topup.topUpChoices).
     */
    planPaymentTopUp(o: { amountLamports: bigint; oneDoor?: boolean; maxDoorSum?: bigint }): bigint[] | null {
      const p = need(params, 'params');
      const notes = topUpNotes();
      const choices = topUpChoices({ amountLamports: o.amountLamports, params: p, notes, oneDoor: o.oneDoor, maxDoorSum: o.maxDoorSum });
      if (choices === null) return null;
      const k = `${o.amountLamports}:${o.oneDoor ? 1 : 0}:${choices.map((c) => c.join('+')).join('|')}`;
      let drawn = topUpDraws.get(k);
      if (!drawn) {
        drawn = choices[drawIndex(rng, choices.length)];
        topUpDraws.set(k, drawn);
      }
      return [...drawn];
    },
    /**
     * privacy-2026-11 fix 5: the amount of the next move of this balance into another one (moveAmount.moveAmount): the
     * largest one-VJS payment of its ready notes with a clean change; null when nothing can move now.
     */
    moveAmount(): bigint | null {
      return moveAmount(ownNotes(), need(params, 'params'));
    },
    /** The largest payment one deposit makes possible next to those notes (topup.oneDoorReach; sdkux-2026-10-17). */
    oneDoorReach(): bigint {
      return oneDoorReach({ params: need(params, 'params'), notes: topUpNotes() });
    },
    /**
     * framedesign-2026-10-20 (founder: a partner balance withdraws to the user's own wallet): the self-link of an address
     * against this balance's own record (its deposit wallets and their funders, WP10d point 54), local only. The user's
     * main balance answers it for the frame, whose own record never deposited.
     */
    selfLinkFor(address: string) {
      return selfLinkOf(address, linkRecord());
    },
    /** The largest payment a top-up of at most two pieces makes possible (topup.twoDoorReach; framedesign-2026-10-20). */
    twoDoorReach(): bigint {
      return twoDoorReach({ params: need(params, 'params'), notes: topUpNotes() });
    },
    /** How this wallet reaches our relayer, with the line the user sees before a send. */
    route: routeInfo,
    /**
     * migrate_v1 of one held v1 note of the 0.1, 1 or 10 SOL pool into v2 (founder 2026-10-04 point 4): the
     * residual is shown first; the new note's secrets are written to the vault and a local medium BEFORE the
     * v1 proof bound to PDA(era, X) is made or handed to the relayer (M19). Returns the new note's id; it
     * lands as a deposit of the denomination and matures like one.
     */
    async migrate(v1NoteId: string, o: { residualShown: boolean }): Promise<string> {
      if (!o.residualShown) throw new PlanError('residual', 'show the migration residual before moving a v1 note');
      const v = need(vault, 'migrate');
      const p = need(params, 'params');
      if (!deps.v1Prover || !deps.relayer.migrate) throw new PlanError('migrate', 'moving v1 notes is not available here');
      const note = (deps.v1Notes?.() ?? []).find((n) => n.id === v1NoteId);
      if (!note || !V1_POOL_DENOMINATIONS.includes(note.lamports)) throw new PlanError('migrate', 'only a v1 note of the 0.1, 1 or 10 SOL pool moves into v2');
      if (v.backupState().blockNewNotes) throw new PlanError('backup', 'back up the wallet before adding new notes');
      const sec = await depositSecrets();
      const { x } = depositX(h, nk!, 0n, sec.beta, sec.psi, sec.r);
      const id = `mig:${toHex(x)}`;
      await v.writePending([{ id, type: 'migration', value: note.lamports.toString(), clear: { kind: 'never' }, data: { x: toHex(x), era: p.era.toString(), door: note.lamports.toString(), address: `mig:${toHex(x)}`, beta: toHex(sec.beta), psi: toHex(sec.psi), r: toHex(sec.r), v1NoteId } }]);
      emit({ kind: 'backupWritten', ids: [id] });
      const relayerKey = new PublicKey(await deps.relayer.submitter());
      const pr = await deps.v1Prover.proveToRecipient(v1NoteId, migrationPda(p.era, x), relayerKey);
      if (pr.pool.denomination !== note.lamports) throw new PlanError('migrate', 'the v1 proof names another pool');
      const body = encodeMigration({
        pool: pr.pool, c7Buffer: pr.c7Buffer, uploads: pr.uploads,
        args: { nullifier: pr.nullifier, merkleRoot: pr.merkleRoot, subtreeRoot: pr.subtreeRoot, siblings: pr.siblings, directions: pr.directions, era: p.era, x },
      });
      emit({ kind: 'routeNotice', ...(({ oblivious, notice }) => ({ oblivious, message: notice }))(routeInfo()) });
      await deps.relayer.migrate(body);
      emit({ kind: 'migrationSent', v1NoteId, noteId: id, lamports: note.lamports });
      return id;
    },
    /**
     * sweep_migrate for every move into v2 that has not landed (founder 2026-10-04 points 4 and 25). Once
     * uploaded, the v1 proof is public: when someone else lands it first through the ordinary v1 unshield,
     * its payout (the denomination minus the 0.5% v1 fee) sits at PDA(era, X) and our relayer sweeps it
     * into X's note, found by the next sync at the swept amount. Hands over only era and X, which the
     * migrate request already carried. Returns the ids of the moves it asked for.
     */
    async sweepMigrations(): Promise<string[]> {
      const v = need(vault, 'sweep');
      const p = need(params, 'params');
      if (!deps.relayer.sweep) throw new PlanError('migrate', 'sweeping a moved note is not available here');
      const todo = v.all().filter((e) => e.type === 'migration' && !e.data.noteId && e.data.x);
      if (todo.length) emit({ kind: 'routeNotice', ...(({ oblivious, notice }) => ({ oblivious, message: notice }))(routeInfo()) });
      for (const e of todo) {
        await deps.relayer.sweep(encodeSweep({ era: BigInt(e.data.era ?? p.era.toString()), x: fromHex(e.data.x) }));
        emit({ kind: 'sweepRequested', noteId: e.id });
      }
      return todo.map((e) => e.id);
    },
    /** A one-time request (never a reusable public code); its secrets are backed up BEFORE the text is returned. */
    async createRequest(o: { amountLamports?: bigint; expiry?: bigint } = {}): Promise<{ id: string; text: string }> {
      const v = need(vault, 'request');
      if (v.backupState().blockNewNotes) throw new PlanError('backup', 'back up the wallet before adding new notes');
      // a fresh 12-felt owner blind and request secret per request; recoverable mode: beta_i and req_i of the next index
      const i = mode === 'recoverable' ? await nextIndex() : null;
      const beta = i !== null ? betaI(need(pms, 'request'), i) : freshNoteSecrets(rng).beta;
      const S = i !== null ? reqI(need(pms, 'request'), i) : freshRequestSecret(rng);
      const oo = h.owner(nk!, 0n, beta);
      const amount = o.amountLamports ?? 0n;
      const id = `req:${toHex(randomBytes(rng, 8))}`;
      // founder 2026-10-16: an expiry, when set, is kept so the request's text (and its short link) is made again
      const data = { S: toHex(S), beta: toHex(beta), o: toHex(oo), amount: amount.toString(), ...(o.expiry ? { expiry: o.expiry.toString() } : {}) };
      await v.writePending([{ id, type: 'request', value: amount.toString(), clear: { kind: 'until-paid' }, data }]);
      emit({ kind: 'backupWritten', ids: [id] });
      return { id, text: encodeRequest({ version: REQUEST_VERSION, o: oo, S, amount, expiry: o.expiry ?? 0n }) };
    },
    /**
     * A static X-Wing address (advanced). Its blind beta_d (fresh in everlasting mode, derived in recoverable mode) is
     * written to the vault and a local backup medium BEFORE the address is returned (M19 (iii) and (iv)); never cleared.
     */
    async staticAddress(): Promise<{ d: number; text: string }> {
      const v = need(vault, 'static address');
      if (v.backupState().blockNewNotes) throw new PlanError('backup', 'back up the wallet before adding new notes');
      // D76: from this pool's own secret only
      const ms = need(pms, 'static address');
      const d = 1 + v.all().filter((e) => e.type === 'static').reduce((mx, e) => Math.max(mx, Number(e.data.d)), 0);
      const beta = mode === 'recoverable' ? betaStatic(ms, d) : freshNoteSecrets(rng).beta;
      const o = h.owner(nk!, BigInt(d), beta);
      const id = `static:${d}`;
      await v.writePending([{ id, type: 'static', value: '0', clear: { kind: 'never' }, data: { d: String(d), beta: toHex(beta), o: toHex(o), keys: POOL_KEYS, pool: toHex(deps.pool.config) } }]);
      emit({ kind: 'backupWritten', ids: [id] });
      return { d, text: encodeStatic({ d, o, pk: staticKeys(ms, d).pk }) };
    },
    /**
     * D76: true when `text` is a static address of this wallet made from this pool's own secret, so a screen that kept
     * an older address (made from the words' secret itself, still scanned) shows a new one instead.
     */
    isCurrentStatic(text: string): boolean {
      const v = need(vault, 'static address');
      let d: number;
      try { d = decodeStatic(text).d; } catch { return false; }
      const e = v.get(`static:${d}`);
      if (!e || e.type !== 'static' || e.data.keys !== POOL_KEYS) return false;
      return text === encodeStatic({ d, o: fromHex(e.data.o), pk: staticKeys(staticSecret(e.data), d).pk });
    },
    /**
     * Short links (founder 2026-10-16, shortLink.ts): s and the owner token of one long link, from this wallet's own
     * key, the same on every device of the wallet; the owner token never travels in the link.
     */
    shortLinkSecrets(kind: ShortLinkKind, text: string, counter = 0): { s: Uint8Array; owner: Uint8Array; r: Uint8Array } {
      return shortLinkSecrets(shortLinkWalletKey(need(msMem, 'short link')), shortLinkPayload(kind, text), counter);
    },
    /**
     * The X lock (founder 2026-10-17, xlock.ts): the owner token of one lock id, from this wallet's own key, the same on
     * every device of the wallet: only it cancels the lock.
     */
    xLockOwner(lockId: Uint8Array): Uint8Array {
      return xLockOwner(xLockWalletKey(need(msMem, 'x lock')), lockId);
    },
    /** verify3 F7: this session's latest sync verified against the chain */
    syncVerified(): boolean { return verified !== null; },
    /**
     * The requests and link payments this wallet is done with (a request paid; a link payment claimed, taken back, or
     * past its expiry at a checkpoint slot the chain's row confirmed, when no holder can claim it any more and only the
     * take-back works): the app deletes their short links with the owner token (every link has one lifetime,
     * shortLink.ts). verify3 F7: nothing before this session's latest sync verified against the chain.
     */
    shortLinksDone(): { kind: 'request' | 'claim'; text: string }[] {
      const v = need(vault, 'short links');
      if (!verified) return [];
      const out: { kind: 'request' | 'claim'; text: string }[] = [];
      for (const e of v.all()) {
        if (e.type !== 'request' || e.data.paid !== '1' || !e.data.S || !e.data.o) continue;
        out.push({ kind: 'request', text: encodeRequest({ version: REQUEST_VERSION, o: fromHex(e.data.o), S: fromHex(e.data.S), amount: BigInt(e.data.amount ?? '0'), expiry: BigInt(e.data.expiry ?? '0') }) });
      }
      const slot = verified.slot;
      for (const c of this.claimRefunds()) {
        const over = c.claimed || c.refunded || (slot !== null && slot >= c.tExp);
        if (c.link && over) out.push({ kind: 'claim', text: c.link });
        // xlock2: a locked link's short link too, and at once when its lock is cancelled (nobody can claim it then)
        if (c.locked && (over || c.locked.cancelled)) out.push({ kind: 'claim', text: c.locked.text });
      }
      return out;
    },
    /** xlock2: the sender cancelled this link payment's lock at the worker (deleted or already gone): said, kept */
    async xLockCancelled(refundId: string): Promise<void> {
      const e = need(vault, 'x lock').get(refundId);
      if (!e || e.type !== 'claim-refund' || !lockDraftOf(e.data)) throw new PlanError('no-refund', 'no such locked link payment on this device');
      await vault!.update(refundId, { data: { xlC: '1' } });
    },
    /** The four costs the wallet shows before a self-submission (SD 8 "Refusal"). */
    selfSubmitCosts() {
      return {
        fundLamports: SELF_SUBMIT_FUND_LAMPORTS,
        fShareBackLamports: SELF_SUBMIT_F_SHARE_LAMPORTS,
        lines: [
          'The transfer that funds the new key is public: it links the paying address to this payment (and, for a payout, to its recipient).',
          `The new key fronts ${SELF_SUBMIT_FUND_LAMPORTS} lamports for the proof buffer and the network fees and gets back ${SELF_SUBMIT_F_SHARE_LAMPORTS} lamports of the fee plus the rent refunds; moving them anywhere is a second link.`,
          'Its fee payer and buffer differ from those of our relayer, so it hides only among other self-submitted payments.',
          'It sends the transactions from the IP address of this device through the RPC you use.',
        ],
      };
    },
    /**
     * Self-submission when our relayer refuses (SD 8 "Refusal"): only after the four costs were shown; a fresh key of
     * the wallet's own (written to the vault and a local backup before it is funded) is the submitter the proof binds;
     * `run` lands the flow from that key (createChainRunner with signer = the key, over the user's RPC).
     */
    async selfSubmit(plan: PaymentPlan, o: { costsShown: boolean; fund: (key: string, lamports: bigint) => Promise<void>; run: (sub: Submission, signer: Keypair) => Promise<string>; waitLandingMs?: number }): Promise<SendResult> {
      if (isFixedEnvelopePool(need(params, 'params')) || isFixedEnvelopePool(await deps.chain.params())) throw new PlanError('self-submit-disabled', 'Envelope payments require a relayer independent of the paying wallet.');
      if (!o.costsShown) throw new PlanError('costs', 'show the four costs of self-submission first');
      const v = need(vault, 'self-submission');
      const seed = randomBytes(rng, 32);
      const kp = Keypair.fromSeed(seed);
      const id = `selfkey:${kp.publicKey.toBase58()}`;
      await v.writePending([{ id, type: 'self-key', value: '0', clear: { kind: 'never' }, data: { seed: toHex(seed), key: kp.publicKey.toBase58() } }]);
      emit({ kind: 'backupWritten', ids: [id] });
      await o.fund(kp.publicKey.toBase58(), SELF_SUBMIT_FUND_LAMPORTS);
      const pp = await this.prepare(plan, { submitter: kp.publicKey.toBytes() });
      return this.send(pp, { waitLandingMs: o.waitLandingMs, via: async (body) => { await o.run(decodeSubmission(body), kp); } });
    },
    /**
     * Route, plan inputs and run the guard; nothing leaves the device.
     * `confirmOwnDepositExit` (founder 2026-12-07, ownDepositExit.ts): the user accepted the plain warning that this
     * withdrawal returns publicly to their own wallet. It plans the withdrawal of the one envelope note `envelopeNoteId`,
     * whole (its value less the fee, no change), to `to.address`, and is refused unless that note is the user's own
     * deposit and the address is the connected wallet or one of their deposit wallets. Without it nothing changes.
     */
    planPayment(o: { to: PayTo; amountLamports: bigint; envelopeNoteId?: string; confirmOwnDepositExit?: boolean; source?: 'v2-balance' | 'public-wallet' | 'v1-note' | 'auto'; requestSeenAt?: number }): PaymentPlan {
      const p = need(params, 'params');
      if (o.to.kind === 'claim' && isFixedEnvelopePool(p) && !isEnvelopeClaimAmount(o.amountLamports, p)) {
        throw new PlanError('envelope-amount', 'Select a supported net envelope value and include the claim fee.');
      }
      // privacy-2026-11 fix 10: a link payment carries at least the link minimum, so its claim keeps a note after F
      if (o.to.kind === 'claim' && o.amountLamports < linkMinimum(p)) throw new PlanError('link-minimum', `a payment link carries at least ${linkMinimum(p)} lamports, so its claim keeps something after the fee`);
      const notes = ownNotes();
      const envelopeSend = o.to.kind === 'claim' || o.to.kind === 'static';
      let selected: OwnNote[] | undefined;
      const ownExit = o.confirmOwnDepositExit === true;
      if (ownExit) {
        if (o.to.kind !== 'address' || o.envelopeNoteId === undefined || !isFixedEnvelopePool(p)) throw new PlanError('own-deposit-exit', 'An own-deposit withdrawal names one envelope note and a Solana address.');
        const note = availableEnvelopeNotes(notes).find(n => n.id === o.envelopeNoteId);
        if (!note) throw new PlanError('envelope-note', 'Select one available envelope note.');
        // the whole note leaves: its value less the fee, no change and no second note
        if (o.amountLamports !== note.v - p.F) throw new PlanError('own-deposit-exit', 'An own-deposit withdrawal returns the whole note less the fee.');
        const vv = need(vault, 'record');
        const refusal = ownDepositExitRefusal({ confirmed: true, destination: o.to.address, connected, depositWallets: linkRecord().depositWallets, spends: [spendOrigin(vv.get(note.id), vv.all())] });
        if (refusal) throw new PlanError('own-deposit-exit', `This withdrawal is not a withdrawal of your own deposit to your own wallet (${refusal}).`);
        selected = [note];
      } else if (o.envelopeNoteId !== undefined || (isNetEnvelopePool(p) && envelopeSend)) {
        if (!envelopeSend || !isFixedEnvelopePool(p)) throw new PlanError('envelope-note', 'A selected envelope requires a private envelope payment.');
        const delivery = o.to.kind === 'claim' ? 'claim' : 'direct';
        const ready = availableEnvelopeNotes(notes);
        // D75: a payment passes on what its note carries beyond the face, less the fee it spends (envelopeAmount)
        const matching = ready.filter(n => {
          if (o.envelopeNoteId !== undefined && n.id !== o.envelopeNoteId) return false;
          const reserve = feeReserveOf(n);
          const face = noteFace(n, reserve);
          if (face === null) return false;
          try {
            return envelopeAmount(face, p, delivery, reserve) === o.amountLamports;
          } catch {
            return false;
          }
        });
        if (matching.length !== 1) throw new PlanError('envelope-note', 'Select one available note of the exact envelope face.');
        selected = envelopeInputs(matching[0], ready, o.amountLamports + p.F, p, feeReserveOf);
      }
      const v2Ready = notes.filter((n) => n.state === 'ready').reduce((s, n) => s + n.v, 0n);
      const route = routeSend({
        amount: o.amountLamports, source: selected ? 'v2-balance' : o.source ?? 'v2-balance', to: o.to.kind === 'address' ? { kind: 'address', address: o.to.address } : { kind: 'request' },
        v2Ready, v1Notes: heldV1(), publicLamports: 0n, params: p, v1PoolAccounts: deps.v1PoolAccounts ?? [],
      });
      const id = `pay:${toHex(randomBytes(rng, 8))}`;
      if (route.route === 'refused') {
        return { id, route, amount: o.amountLamports, to: o.to, guard: { verdict: 'hold', crowd: 0, threshold: 0, reasons: [], waitSeconds: null, youngNote: false }, fee: p.F, abandonLamports: 0n };
      }
      const payee = payeeOf(o.to, o.amountLamports);
      if (route.migration && route.migration.v1NoteIds.length > 0) {
        // the held v1 notes move first (prepare refuses 'migrate-first'): no VJS can be planned before they land and
        // mature; the guard shown now is re-run on the real plan right before the handoff
        let vpTry: VjsPlan | null = null;
        try { vpTry = planVjs(notes, payee, p, id); } catch (e) { if (!(e instanceof PlanError) || e.code !== 'insufficient') throw e; }
        if (!vpTry) {
          const kind: GuardInput['kind'] = o.to.kind === 'address' ? 'exit' : 'internal';
          const recipient = o.to.kind === 'address' ? o.to.address : undefined;
          return linkChecks({ id, route, amount: o.amountLamports, to: o.to, guard: guardFor(kind, o.amountLamports, recipient, [], id), fee: p.F, abandonLamports: 0n }, o.requestSeenAt);
        }
      }
      const vp = planVjs(selected ?? notes, payee, p, id, selected?.[0].id);
      const spends = vp.inputs.filter((n): n is OwnNote => !!n);
      const requestAt = o.to.kind === 'request' ? requestFirstSeen(o.to.text, o.requestSeenAt) : undefined;
      const recipient = o.to.kind === 'address' ? o.to.address : isFixedEnvelopePool(p) && payee.kind === 'request' ? toHex(payee.request.o) : undefined;
      const ga: GuardArgs = { kind: o.to.kind === 'address' ? 'exit' : 'internal', amount: o.amountLamports, recipient, spends, requestAt, ...(ownExit ? { ownDepositExit: true } : {}) };
      const g = guardFor(ga.kind, ga.amount, ga.recipient, ga.spends, id, 'plan', requestAt, ownExit);
      const plan: PaymentPlan = { id, route, amount: o.amountLamports, to: o.to, guard: g, fee: vp.fee, abandonLamports: vp.delta, ...(ownExit ? { ownDepositExit: true } : {}) };
      if (g.youngNote) plan.youngNoteWarning = `This payment spends money that arrived less than an hour ago. ${g.crowd} other people have entered since. Topping up ahead of time makes payments harder to tie to you.`;
      linkChecks(plan, o.requestSeenAt);
      prepared.set(id, { plan, payee, startedAt: 0, submitter: new Uint8Array(32), guard: ga, envelopeInputs: selected?.map(n => n.id) });
      return plan;
    },
    /**
     * Start proving as soon as the payment is fully specified (reading (b)); cancel discards the proof on the device.
     * WP10d: an exit back to the user's own deposit wallet or its funder (point 54) and an exact exit that its amount
     * gives away (point 58) are built only after the user confirmed the plain warning (confirmSelfLink, confirmExactExit).
     */
    async prepare(plan: PaymentPlan, o: { submitter?: Uint8Array; confirmSelfLink?: boolean; confirmExactExit?: boolean } = {}): Promise<PreparedPayment> {
      const st = prepared.get(plan.id);
      if (!st || plan.route.route !== 'v2') throw new PlanError('plan', 'only a planned v2 payment is prepared');
      if (plan.route.migration) throw new PlanError('migrate-first', 'move the v1 note into your private balance first (migrate), then pay once it is ready');
      await strictCheck(st.guard, plan.id, 'send');
      if (o.submitter && isFixedEnvelopePool(need(params, 'params'))) throw new PlanError('self-submit-disabled', 'Envelope payments require the configured relayer.');
      if (!isFixedEnvelopePool(need(params, 'params')) && plan.guard.verdict === 'hold') {
        emit({ kind: 'guardHold', planId: plan.id, crowd: plan.guard.crowd, threshold: plan.guard.threshold, waitSeconds: plan.guard.waitSeconds, reasons: plan.guard.reasons.map((r) => r.detail) });
        throw new GuardHoldError(plan.guard);
      }
      if (!isFixedEnvelopePool(need(params, 'params')) && plan.selfLink && !o.confirmSelfLink) {
        if (plan.selfLink.kind === 'funders-unknown') throw new PlanError('funders-unknown', 'the wallets that funded one of your deposit wallets could not be read, so this address cannot be checked against them: confirm the warning first');
        throw new PlanError('self-link', 'this address is one of your deposit wallets or funded one: confirm the warning first');
      }
      if (!isFixedEnvelopePool(need(params, 'params')) && plan.exactExit && !o.confirmExactExit) throw new PlanError('exact-exit', 'an exact withdrawal of this amount can be matched to the payment you received: confirm the warning first, or withdraw in standard parts');
      st.submitter = o.submitter ?? await deps.relayer.submitter();
      const ri = routeInfo();
      emit({ kind: 'routeNotice', oblivious: ri.oblivious, message: ri.notice });
      st.pad = padKey();
      st.ctx = { w: deps.w, h, rng, vault: vault!, sk: keys!.sk, nk: nk!, self: keys!.self, mode, params: params!, pool: deps.pool.config, deployment: deps.pool.deployment, submitter: st.submitter, padPk: st.pad ? ed25519.getPublicKey(st.pad) : undefined };
      const notes = ownNotes();
      const pinned = st.envelopeInputs?.map(id => {
        const note = notes.find(n => n.id === id && n.state === 'ready');
        if (!note) throw new PlanError('envelope-note', 'A selected input is no longer available. Review your envelopes.');
        return note;
      });
      st.vp = planVjs(pinned ?? notes, st.payee, params!, plan.id, pinned?.[0].id);
      st.guard.spends = st.vp.inputs.filter((n): n is OwnNote => !!n);
      st.next = await startAttempt(st.ctx, st.vp, st.submitter, plan.id, st.guard);
      st.startedAt = st.next.startedAt;
      return { plan, proofStartedAt: st.startedAt, cancel: () => { st.next?.cancel(); prepared.delete(plan.id); } };
    },
    /** Send: guard first (hold never sends), then per attempt: prove, write the backup, hand to the relayer, wait for the landing. */
    /**
     * xlock2-2026-10-18: `xLock`, a link payment locked to an X account (xlock.ts): its draft, whose put the worker
     * stored before this send, joins the payment's take-back entry at the handoff, before anything leaves, so every copy
     * of the link from this vault is the locked one and the cancel finds its lock; the result carries the locked text.
     */
    async send(pp: PreparedPayment, o: { mode?: 'immediate' | 'discreet'; xLock?: LockDraft; waitLandingMs?: number; via?: (body: Uint8Array) => Promise<unknown>; discreetWaitMs?: number; discreetPollMs?: number; statusPollMs?: number; queueWaitMs?: number; resendMs?: number; catchUpRetryMs?: number } = {}): Promise<SendResult> {
      const st = prepared.get(pp.plan.id);
      if (!st || !st.ctx || !st.vp || !st.next) throw new PlanError('cancelled', 'this payment was cancelled');
      const sendMode = o.mode ?? 'immediate';
      // the guard runs again right before every handoff, on the record and pool data of that moment:
      // a deposit made between the plan and the click is checked too (principal goal (b))
      const recheck = (phase: 'send' | 'recheck') => {
        const g = guardFor(st.guard.kind, st.guard.amount, st.guard.recipient, st.guard.spends, pp.plan.id, phase, st.guard.requestAt, st.guard.ownDepositExit);
        if (g.verdict === 'hold' || (g.verdict === 'discreet' && sendMode !== 'discreet')) {
          emit({ kind: 'guardHold', planId: pp.plan.id, crowd: g.crowd, threshold: g.threshold, waitSeconds: g.waitSeconds, reasons: g.reasons.map((r) => r.detail) });
          throw new GuardHoldError(g);
        }
      };
      const g0 = pp.plan.guard;
      if (!isFixedEnvelopePool(need(params, 'params')) && (g0.verdict === 'hold' || (g0.verdict === 'discreet' && sendMode !== 'discreet'))) {
        emit({ kind: 'guardHold', planId: pp.plan.id, crowd: g0.crowd, threshold: g0.threshold, waitSeconds: g0.waitSeconds, reasons: g0.reasons.map((r) => r.detail) });
        throw new GuardHoldError(g0);
      }
      try {
        await strictCheck(st.guard, pp.plan.id, 'send', st.ctx.params);
      } catch (error) {
        if (isFixedEnvelopePool(st.ctx.params)) { st.next.cancel(); prepared.delete(pp.plan.id); }
        throw error;
      }
      if (o.via && isFixedEnvelopePool(need(params, 'params'))) throw new PlanError('self-submit-disabled', 'Envelope payments require the configured relayer.');
      if (!isFixedEnvelopePool(need(params, 'params'))) recheck('send');
      if (o.xLock && (st.payee.kind !== 'claim' || !st.payee.linkKey)) throw new PlanError('x-lock', 'only a link payment can be locked to an X account');
      const ctx = st.ctx;
      const vp = st.vp;
      for (let attempt = 0; attempt <= MAX_AUTO_RETRIES; attempt++) {
        if (!prepared.has(pp.plan.id)) throw new PlanError('cancelled', 'this payment was cancelled');
        // a retry syncs first so it names the newest checkpoint: the failed attempt's window may be too old for the
        // relayer's freshness check (WP10 devnet finding, run-live-3a: three 'stale' refusals in a row)
        if (attempt > 0) { try { await sync(); } catch { /* a failed sync leaves the state already synced */ } }
        let cur: Running = attempt === 0 ? st.next! : await startAttempt(ctx, vp, st.submitter, pp.plan.id, st.guard);
        // a discreet statement must reach the relayer before t_lo + E, and the newest checkpoint a wallet can name
        // is often older than that (it shows once its epoch completes): wait for a fresh one and re-prove on it,
        // never hand over a late one (WP10 devnet finding, run-live-6d: "refused: discreet-late")
        if (sendMode === 'discreet') {
          const e = BigInt(need(params, 'params').epochSlots);
          const until = Date.now() + (o.discreetWaitMs ?? 900_000);
          for (;;) {
            const { slot } = await deps.chain.clock();
            if (slot + DISCREET_MARGIN_SLOTS < cur.at.statement.tLo + e) break;
            if (Date.now() > until) { cur.cancel(); throw new PlanError('discreet-late', 'no checkpoint is fresh enough for a discreet send yet: try again in a few minutes'); }
            await new Promise((r) => setTimeout(r, o.discreetPollMs ?? 5_000));
            try { await sync(); } catch { /* the state already synced */ }
            const cp = replica.latestCheckpoint();
            if (cp && cp.slot > cur.at.statement.tLo) {
              cur.cancel();
              cur = await startAttempt(ctx, vp, st.submitter, pp.plan.id, st.guard);
            }
          }
        }
        st.next = cur;
        const { at, pub } = cur;
        const proof = await cur.proof;
        if (!prepared.has(pp.plan.id)) { proof.fill(0); throw new PlanError('cancelled', 'this payment was cancelled'); }
        const beforeSubmit = () => strictCheck(st.guard, pp.plan.id, 'recheck', ctx.params, at);
        await beforeSubmit();
        if (!isFixedEnvelopePool(need(params, 'params'))) recheck('recheck');
        if (st.envelopeInputs) {
          // Cover the async write before the durable attempt appears, including two sends in this wallet.
          const ids = st.envelopeInputs;
          const ready = new Set(availableEnvelopeNotes(vp.inputs.filter((n): n is OwnNote => !!n), pp.plan.id).map(n => n.id));
          if (ids.some(id => !ready.has(id))) throw new PlanError('envelope-note', 'A selected input is already in use.');
          ids.forEach(id => recordingEnvelope.add(id));
          try { await writeHandoff(ctx, vp, at); }
          finally { ids.forEach(id => recordingEnvelope.delete(id)); }
        } else await writeHandoff(ctx, vp, at);
        // the lock's draft beside the link's opening, under the same rule: no local medium, nothing handed over
        if (o.xLock) await vault!.update(`refund:${toHex(at.statement.cm1)}`, { data: lockDraftData(o.xLock) });
        const extra: Record<string, string> = { landedAt: '' };
        if (st.payee.kind === 'exit') { extra.exitTo = new PublicKey(st.payee.recipient).toBase58(); extra.vOut = vp.vOut.toString(); }
        if (st.payee.kind === 'request') extra.payee = toHex(st.payee.request.o);
        await vault!.update(`attempt:${vp.id}:${at.i}`, { data: extra });
        emit({ kind: 'backupWritten', ids: [`attempt:${vp.id}:${at.i}`] });
        const nf1 = toHex(at.statement.nf1);
        const landed = new Promise<bigint>((ok) => landings.set(nf1, ok));
        const body = encodeSubmission({ mode: sendMode, kind: 'real', statement: pub, proof, records: at.records, recipient: at.recipient, claimSig: padSig(st.pad, proof, pub, st.submitter) });
        let unacked: unknown = null;
        try {
          if (o.via) { await beforeSubmit(); await o.via(body); }
          else unacked = await handOver(body, pp.plan.id, jobIdHex(pub), at.statement.tHi, o, beforeSubmit);
        } catch (error) { landings.delete(nf1); throw error; }
        emit({ kind: 'transactionSent', planId: pp.plan.id, attempt: attempt + 1 });
        const slot = await waitLanding(landed, jobIdHex(pub), pp.plan.id, at.statement.tHi, nf1, o);
        landings.delete(nf1);
        // never acknowledged and nothing landed in the landing wait: the relayer's failure, as before (no new proof)
        if (slot === null && unacked) throw unacked;
        if (slot !== null) {
          await vault!.update(`attempt:${vp.id}:${at.i}`, { data: { landedAt: String(now()) } });
          if (st.payee.kind === 'request' && isFixedEnvelopePool(ctx.params)) {
            await vault!.update(`reqk:${st.payee.requestId}`, { data: { paidPayee: toHex(st.payee.request.o), paidAt: String(now()) } });
          }
          // WP10e item 4: a landed exit is kept locally with its wallet (never cleared): later exits sum by destination
          if (st.payee.kind === 'exit') await vault!.writePending([{ id: `exited:${toHex(at.statement.nf1)}`, type: 'exited', value: '0', clear: { kind: 'never' }, data: { to: extra.exitTo, v: vp.vOut.toString(), ...(isFixedEnvelopePool(ctx.params) ? { at: String(now()) } : {}) } }]).catch(() => {});
          // the landing consumed both nullifiers: the inputs are spent now, not only once the synced windows show the
          // pool transaction (WP10 devnet finding: a second payment in the same epoch picked the spent note again)
          const used = new Set([toHex(at.statement.nf1), toHex(at.statement.nf2)]);
          for (const e of vault!.all()) if (e.type === 'note' && e.data.spent !== '1' && e.data.nf && used.has(e.data.nf)) await vault!.update(e.id, { data: { spent: '1' } });
          prepared.delete(pp.plan.id);
          emit({ kind: 'confirmed', planId: pp.plan.id, slot });
          const out: SendResult = { planId: pp.plan.id, attempts: attempt + 1, slot, nf1: at.statement.nf1, cm: [at.statement.cm1, at.statement.cm2] };
          if (st.payee.kind === 'claim') out.claimLink = encodeClaimLink(claimLinkOf(st.payee, at));
          if (o.xLock && out.claimLink) out.lockedLink = lockClaimLink(out.claimLink, o.xLock);
          return out;
        }
        emit({ kind: 'failed', planId: pp.plan.id, reason: residualR4, retryable: attempt < MAX_AUTO_RETRIES });
      }
      prepared.delete(pp.plan.id);
      throw new PlanError('ask-user', 'two automatic retries failed: ask the user');
    },
    residualR4,
    /**
     * Point 84 (founder 2026-10-07): the user's own withdrawal of `amountLamports` to `address`, from the click. While the
     * guard holds it (the deposit crowd, or the exit crowd after a received payment) nothing is proved or handed over:
     * it waits, re-checked after each sync, and leaves at the latest at the time limit drawn at the click
     * (OWN_EXIT_CAP_MIN_SECONDS to OWN_EXIT_CAP_MAX_SECONDS, the CSPRNG; no caller sets it). Then it is proved and sent
     * like any payment, the plain warnings confirmed by the caller as for prepare. A payout to someone else's address is
     * a send and leaves at once (point 82). `signal` cancels it while it waits. On fixed-envelope pools a held
     * withdrawal instead returns GuardHoldError immediately and a later call must satisfy every guard again.
     */
    async withdraw(o: { address: string; amountLamports: bigint; confirmSelfLink?: boolean; confirmExactExit?: boolean; signal?: AbortSignal; onHold?: (h: { leavesBy: number; guard: GuardVerdict }) => void; pollMs?: number; waitLandingMs?: number }): Promise<SendResult> {
      need(params, 'params');
      if (isFixedEnvelopePool(params!)) await sync();
      const c = click(o.address);
      const stop = () => { if (o.signal?.aborted) throw new PlanError('cancelled', 'this withdrawal was cancelled'); };
      try {
        for (;;) {
          stop();
          const plan = this.planPayment({ to: { kind: 'address', address: o.address }, amountLamports: o.amountLamports });
          if (plan.route.route !== 'v2') throw new PlanError(plan.route.reason ?? 'plan', 'this withdrawal cannot be paid from the private balance as it stands');
          if (isFixedEnvelopePool(need(params, 'params')) && plan.guard.verdict !== 'send') held(plan.id, plan.guard);
          if (plan.guard.verdict !== 'hold') {
            const pp = await this.prepare(plan, { confirmSelfLink: o.confirmSelfLink, confirmExactExit: o.confirmExactExit });
            if (o.signal?.aborted) { pp.cancel(); stop(); }
            return await this.send(pp, { mode: plan.guard.verdict === 'discreet' ? 'discreet' : 'immediate', waitLandingMs: o.waitLandingMs });
          }
          emit({ kind: 'guardHold', planId: plan.id, crowd: plan.guard.crowd, threshold: plan.guard.threshold, waitSeconds: plan.guard.waitSeconds, reasons: plan.guard.reasons.map((r) => r.detail) });
          o.onHold?.({ leavesBy: c.at + c.cap, guard: plan.guard });
          const ms = Math.min(o.pollMs ?? 20_000, Math.max(0, c.at + c.cap - now()) * 1000);
          await new Promise<void>((r) => { const t = setTimeout(r, ms); o.signal?.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); });
          stop();
          try { await sync(); } catch { /* the state already synced */ }
        }
      } finally {
        clicks.delete(o.address);
      }
    },
    /**
     * WP10d point 58: withdraw `amountLamports` to `address` as standard-size exits (linkChecks.dilutedExit), each one
     * a discreet send (a random landing inside its window, shared with every other discreet exit), one after the other;
     * the rest stays private. Each part goes through the guard and the self-link confirmation like any exit. No
     * trusted party: the relayer only releases each part at the random slot the wallet's statement allows. Point 84: a
     * part the guard holds waits at most its time limit (OWN_EXIT_CAP_MIN_SECONDS to OWN_EXIT_CAP_MAX_SECONDS) from the
     * moment it is due; the start of the first part within EXIT_SPREAD_SECONDS is kept (WP10e point 65).
     */
    async exitDiluted(o: { address: string; amountLamports: bigint; confirmSelfLink?: boolean; onSchedule?: (startsAt: number[]) => void; readyWaitMs?: number; pollMs?: number; waitLandingMs?: number; discreetWaitMs?: number; discreetPollMs?: number; queueWaitMs?: number; onPiece?: (k: number, r: SendResult) => void }): Promise<{ pieces: bigint[]; kept: bigint; results: SendResult[] }> {
      need(params, 'params');
      const d = dilutionFor(o.address, o.amountLamports);
      dilutions.delete(`${o.address}:${o.amountLamports}`);
      if (d.pieces.length === 0) throw new PlanError('exit-too-small', 'no safe amount fits this withdrawal: keep it private for now, or withdraw it exactly after the warning');
      // the first part leaves at a uniform random moment of the next EXIT_SPREAD_SECONDS (drawn from the CSPRNG): the
      // exit then starts at any time of that span, not right after the payment it comes from; each next part follows
      // once the change of the previous one is ready, at a random slot of its own discreet window. WP10e point 64: the
      // span and the discreet mode are constants of the core; no caller can shorten or skip them.
      const spread = EXIT_SPREAD_SECONDS;
      const b4 = randomBytes(rng, 4);
      const first = now() + Math.floor(((((b4[0] << 24) >>> 0) + (b4[1] << 16) + (b4[2] << 8) + b4[3]) / 4_294_967_296) * spread);
      const startsAt = d.pieces.map((_, k) => (k === 0 ? first : 0));
      o.onSchedule?.(startsAt);
      const results: SendResult[] = [];
      for (let k = 0; k < d.pieces.length; k++) {
        const strict = isFixedEnvelopePool(need(params, 'params'));
        if (strict) {
          await strictCheck({ kind: 'exit', recipient: o.address, amount: d.pieces[k], spends: [] }, 'withdraw', 'send');
        }
        const wakeBy = Date.now() + Math.max(0, startsAt[k] - now()) * 1000 + 1_000;
        while (now() < startsAt[k]) {
          if (strict && Date.now() >= wakeBy) throw new PlanError('clock', 'Update the wallet clock and retry the withdrawal.');
          await new Promise((r) => setTimeout(r, Math.min(60_000, (startsAt[k] - now()) * 1000)));
        }
        const until = Date.now() + (o.readyWaitMs ?? 900_000);
        // WP10f item 3 and point 84: a part the guard holds (the exit crowd after a received payment, or any crowd
        // check) is waited out here, re-checked after each sync, never sent while held, and leaves at the latest at the
        // time limit drawn when the part is due (click; no caller sets it)
        const c = click(o.address);
        try {
          let plan: PaymentPlan | null = null;
          for (;;) {
            try { plan = this.planPayment({ to: { kind: 'address', address: o.address }, amountLamports: d.pieces[k] }); } catch (e) { if (!(e instanceof PlanError) || e.code !== 'insufficient') throw e; plan = null; }
            if (plan && plan.route.route === 'v2' && plan.guard.verdict !== 'hold') break;
            if (plan && isFixedEnvelopePool(need(params, 'params')) && plan.route.route === 'v2') held(plan.id, plan.guard);
            if (plan && plan.route.route === 'v2') emit({ kind: 'guardHold', planId: plan.id, crowd: plan.guard.crowd, threshold: plan.guard.threshold, waitSeconds: plan.guard.waitSeconds, reasons: plan.guard.reasons.map((r) => r.detail) });
            else if (Date.now() > until) throw new PlanError('not-ready', `part ${k + 1} of ${d.pieces.length}: the change of the previous part is not ready yet; try again in a few minutes`);
            const left = c.at + c.cap - now();
            await new Promise((r) => setTimeout(r, plan && left > 0 ? Math.min(o.pollMs ?? 20_000, left * 1000) : o.pollMs ?? 20_000));
            try { await sync(); } catch { /* the state already synced */ }
          }
          // the wallet's own shifted part: its amount was drawn to match no received payment (WP10e item 4), so the
          // exact-exit warning, which is about the amount the user typed, does not apply to it
          if (plan.exactExit === 'equals-received') throw new PlanError('exact-exit', 'this part would complete a received payment at that wallet: the withdrawal stopped');
          const pp = await this.prepare(plan, { confirmSelfLink: o.confirmSelfLink, confirmExactExit: true });
          const r = await this.send(pp, { mode: 'discreet', waitLandingMs: o.waitLandingMs, discreetWaitMs: o.discreetWaitMs, discreetPollMs: o.discreetPollMs, queueWaitMs: o.queueWaitMs });
          results.push(r);
          o.onPiece?.(k, r);
        } finally {
          clicks.delete(o.address);
        }
        try { await sync(); } catch { /* the state already synced */ }
      }
      return { pieces: d.pieces, kept: d.kept, results };
    },
    /**
     * Record an amount an exchange sent to one of the user's one-time addresses (SD 9: the exchange-withdrawal trap,
     * against inflows in the local record or declared only; no per-address query). Kept in the vault, never sent anywhere.
     */
    async declareInflow(o: { amountLamports: bigint; time?: number }): Promise<string> {
      const v = need(vault, 'inflow');
      const id = `inflow:${toHex(randomBytes(rng, 8))}`;
      await v.writePending([{ id, type: 'inflow', value: '0', clear: { kind: 'never' }, data: { amount: o.amountLamports.toString(), time: String(o.time ?? now()) } }]);
      return id;
    },
    /**
     * Claim a link payment (SD 4.5; WP10e point 63, a bearer link): the holder proves the claim branch (PK = the link's
     * one-time key, before t_exp) into a Styx note of its own, signs the statement digest with the key the link
     * carries, and hands it to our relayer. No key of the holder appears anywhere: on chain the redemption names the
     * link's one-time key only. Whoever holds the link can do this, once. The payer, who made the link, sees when it is
     * redeemed (inherent, WP10d r65); the amount stays hidden on chain.
     */
    async claim(linkText: string, o: { waitLandingMs?: number; catchUpRetryMs?: number } = {}): Promise<SendResult> {
      const v = need(vault, 'claim');
      const p = need(params, 'params');
      let link: ClaimLink;
      try { link = decodeClaimLink(linkText); } catch (e) { throw new PlanError('claim-link', (e as Error).message); }
      // privacy-2026-11 fix 10: a link whose claim would keep nothing (under V_min after F) is not claimed: nothing is
      // proved or sent, its note stays where it is (a claim would pay F and abandon the rest to the vault)
      if (mergeCredit(link.v, p) === 0n) throw new PlanError('link-credits-nothing', 'this link is too small to claim: after the fee nothing would be kept');
      const key = link.key!;
      const cmHex = toHex(link.cm);
      const ev = replica.events.find((e) => e.kind === 'vjs' && (toHex(e.log.cm1) === cmHex || toHex(e.log.cm2) === cmHex));
      if (!ev || ev.kind !== 'vjs') throw new PlanError('claim-unlanded', 'the claim note has not landed yet: sync first');
      const idx = toHex(ev.log.cm1) === cmHex ? ev.log.idx1 : ev.log.idx2;
      const note = claimNoteFromLink(link, { idx, g: BigInt(ev.log.outTree), era: p.era, landedAt: ev.meta.unixTs });
      // the leaf the link's fields and key open (tag 2 = okind 1); a changed key or field gives another leaf
      if (toHex(h.leaf(link.v, 0n, 2n, link.rho, h.noteX(h.claimOwner(pkLimbs(link.pkB), link.oRef, link.tExp), link.psi, link.r), link.r)) !== cmHex) throw new PlanError('claim-link', 'this link does not open the note it names: it was changed');
      if (v.backupState().blockNewNotes) throw new PlanError('backup', 'back up the wallet before adding new notes');
      const submitter = await deps.relayer.submitter();
      const ri = routeInfo();
      emit({ kind: 'routeNotice', oblivious: ri.oblivious, message: ri.notice });
      const ctx: BuilderContext = { w: deps.w, h, rng, vault: v, sk: keys!.sk, nk: nk!, self: keys!.self, mode, params: p, pool: deps.pool.config, deployment: deps.pool.deployment, submitter };
      const id = `claim:${toHex(randomBytes(rng, 8))}`;
      const vp = planVjs([note], { kind: 'merge' }, p, id);
      const ga: GuardArgs = { kind: 'internal', amount: vp.change, recipient: undefined, spends: [note] };
      await strictCheck(ga, id, 'send', p);
      const run = await startAttempt(ctx, vp, submitter, id, ga);
      const proof = await run.proof;
      const beforeSubmit = () => strictCheck(ga, id, 'recheck', p, run.at);
      await beforeSubmit();
      // the link's one-time key signs; a tampered link (a key that does not own this note) is refused here, before
      // any hand-over: the pool would refuse it too (claim_sig against the statement's PK)
      const sig = ed25519.sign(deps.w.vjs_digest(proof, run.pub, deps.pool.deployment, submitter, PROFILE_V61), key);
      await writeHandoff(ctx, vp, run.at);
      const nf1 = toHex(run.at.statement.nf1);
      const landed = new Promise<bigint>((ok) => landings.set(nf1, ok));
      const unacked = await handOver(encodeSubmission({ mode: 'immediate', kind: 'real', statement: run.pub, proof, records: run.at.records, recipient: run.at.recipient, claimSig: sig }), id, jobIdHex(run.pub), run.at.statement.tHi, o, beforeSubmit).catch(e => { landings.delete(nf1); throw e; });
      emit({ kind: 'transactionSent', planId: id, attempt: 1 });
      const slot = await Promise.race([landed, new Promise<null>((r) => setTimeout(() => r(null), o.waitLandingMs ?? 120_000))]);
      landings.delete(nf1);
      if (slot === null && unacked) throw unacked;
      if (slot === null) { emit({ kind: 'failed', planId: id, reason: residualR4, retryable: true }); throw new PlanError('ask-user', 'the claim did not land: ask the user'); }
      // WP10d point 58: a received amount (the exit checks keep the wallet from withdrawing it exactly); its own entry,
      // never cleared, since the attempt entry goes once the windows pass its t_hi (live finding 2026-10-07)
      await v.writePending([{ id: `received:${cmHex}`, type: 'received', value: '0', clear: { kind: 'never' }, data: { v: link.v.toString(), at: String(now()) } }]).catch(() => {});
      emit({ kind: 'confirmed', planId: id, slot });
      return { planId: id, attempts: 1, slot, nf1: run.at.statement.nf1, cm: [run.at.statement.cm1, run.at.statement.cm2], credited: vp.change };
    },
    /**
     * The link payments this wallet made (the vault's 'claim-refund' openings, backed up at the handoff): the amount,
     * the expiry slot, the link itself to share again (WP10e: a bearer link, when this device made it), whether its
     * note was spent (claimed by a holder of the link, or taken back) and whether this wallet took it back.
     */
    claimRefunds(): ClaimRefund[] {
      const v = need(vault, 'claim refunds');
      const spent = new Set<string>();
      for (const ev of replica.events) if (ev.kind === 'vjs') { spent.add(toHex(ev.log.nf1)); spent.add(toHex(ev.log.nf2)); }
      return v.all().filter((e) => e.type === 'claim-refund').map((e) => {
        const at = claimLanding(fromHex(e.data.cm));
        const nf = at ? toHex(h.nullifierOfLeaf(fromHex(e.data.cm), fromHex(e.data.rho), fromHex(e.data.psi), BigInt(at.idx), at.g, BigInt(e.data.era))) : null;
        const refunded = e.data.refunded === '1';
        const free = e.data.linkKey ? encodeClaimLink({ v: BigInt(e.data.v), psi: fromHex(e.data.psi), r: fromHex(e.data.r), oRef: fromHex(e.data.oRef), tExp: BigInt(e.data.tExp), key: fromHex(e.data.linkKey), cm: fromHex(e.data.cm), rho: fromHex(e.data.rho) }) : null;
        // xlock2: a link locked to an X account is only ever given out locked (sealed again from its draft, the same text)
        const draft = lockDraftOf(e.data);
        return {
          id: e.id, lamports: BigInt(e.data.v), tExp: BigInt(e.data.tExp),
          link: draft ? null : free,
          locked: draft && free ? { text: lockClaimLink(free, draft), lockId: draft.lockId, integrator: draft.integrator, cancelled: e.data.xlC === '1' } : null,
          // verify10: rebuilt from the words alone (wallet/scan.ts), with no draft: it may have been locked
          lockUnknown: !draft && e.data.rb === '1',
          landed: !!at, claimed: !refunded && nf !== null && spent.has(nf), refunded,
        };
      });
    },
    /**
     * The payer takes back an unclaimed link payment once t_exp has passed (refund branch rb 1: d_ref = 0 and beta_ref,
     * which only the payer holds) into a Styx note of its own. The pool refuses it before t_exp and after a claim.
     */
    async refundClaim(refundId: string, o: { waitLandingMs?: number; catchUpRetryMs?: number } = {}): Promise<SendResult> {
      const v = need(vault, 'refund');
      const p = need(params, 'params');
      const e = v.get(refundId);
      if (!e || e.type !== 'claim-refund') throw new PlanError('no-refund', 'no such link payment on this device');
      if (e.data.refunded === '1') throw new PlanError('refunded', 'this link payment was already taken back');
      // privacy-2026-11 fix 10: the take-back is a merge too; one that would keep nothing is not made
      if (mergeCredit(BigInt(e.data.v), p) === 0n) throw new PlanError('link-credits-nothing', 'this link payment is too small to take back: after the fee nothing would be kept');
      const cm = fromHex(e.data.cm);
      const at = claimLanding(cm);
      if (!at) throw new PlanError('claim-unlanded', 'the link payment has not landed yet: sync first');
      const link: ClaimLink = { v: BigInt(e.data.v), psi: fromHex(e.data.psi), r: fromHex(e.data.r), oRef: fromHex(e.data.oRef), tExp: BigInt(e.data.tExp), pkB: fromHex(e.data.pkB), cm, rho: fromHex(e.data.rho) };
      const rc = rootContext();
      if (rc.tLo < link.tExp) throw new PlanError('claim-not-expired', 'the payee can still claim it: wait for the expiry');
      const note = refundNote(link, fromHex(e.data.betaRef), { idx: at.idx, g: at.g, era: BigInt(e.data.era) });
      if (v.backupState().blockNewNotes) throw new PlanError('backup', 'back up the wallet before adding new notes');
      const submitter = await deps.relayer.submitter();
      const ri = routeInfo();
      emit({ kind: 'routeNotice', oblivious: ri.oblivious, message: ri.notice });
      const ctx: BuilderContext = { w: deps.w, h, rng, vault: v, sk: keys!.sk, nk: nk!, self: keys!.self, mode, params: p, pool: deps.pool.config, deployment: deps.pool.deployment, submitter };
      const id = `takeback:${toHex(randomBytes(rng, 8))}`;
      const pad = padKey();
      if (pad) ctx.padPk = ed25519.getPublicKey(pad);
      const vp = planVjs([note], { kind: 'merge' }, p, id);
      const ga: GuardArgs = { kind: 'internal', amount: vp.change, recipient: undefined, spends: [note] };
      await strictCheck(ga, id, 'send', p);
      const run = await startAttempt(ctx, vp, submitter, id, ga);
      const proof = await run.proof;
      const beforeSubmit = () => strictCheck(ga, id, 'recheck', p, run.at);
      await beforeSubmit();
      await writeHandoff(ctx, vp, run.at);
      const nf1 = toHex(run.at.statement.nf1);
      const landed = new Promise<bigint>((ok) => landings.set(nf1, ok));
      const unacked = await handOver(encodeSubmission({ mode: 'immediate', kind: 'real', statement: run.pub, proof, records: run.at.records, recipient: run.at.recipient, claimSig: padSig(pad, proof, run.pub, submitter) }), id, jobIdHex(run.pub), run.at.statement.tHi, o, beforeSubmit).catch(e => { landings.delete(nf1); throw e; });
      emit({ kind: 'transactionSent', planId: id, attempt: 1 });
      const slot = await Promise.race([landed, new Promise<null>((r) => setTimeout(() => r(null), o.waitLandingMs ?? 120_000))]);
      landings.delete(nf1);
      if (slot === null && unacked) throw unacked;
      if (slot === null) { emit({ kind: 'failed', planId: id, reason: residualR4, retryable: true }); throw new PlanError('ask-user', 'the take-back did not land: ask the user'); }
      await v.update(refundId, { data: { refunded: '1' } });
      emit({ kind: 'confirmed', planId: id, slot });
      return { planId: id, attempts: 1, slot, nf1: run.at.statement.nf1, cm: [run.at.statement.cm1, run.at.statement.cm2], credited: vp.change };
    },
  };

  /** where a claim note landed (its leaf index and tree), from the synced VJS logs, or null */
  function claimLanding(cm: Uint8Array): { idx: number; g: bigint } | null {
    const cmHex = toHex(cm);
    const ev = replica.events.find((x) => x.kind === 'vjs' && (toHex(x.log.cm1) === cmHex || toHex(x.log.cm2) === cmHex));
    if (!ev || ev.kind !== 'vjs') return null;
    return { idx: toHex(ev.log.cm1) === cmHex ? ev.log.idx1 : ev.log.idx2, g: BigInt(ev.log.outTree) };
  }

  function claimLinkOf(pc: Extract<Payee, { kind: 'claim' }>, at: Attempt): ClaimLink {
    return { v: pc.amount, psi: pc.psi, r: pc.r, oRef: h.owner(nk!, 0n, pc.betaRef), tExp: pc.tExp, pkB: pc.pkB, key: pc.linkKey, cm: at.statement.cm1, rho: at.statement.nf1 };
  }

  function payeeOf(to: PaymentPlan['to'], amount: bigint): Payee {
    if (to.kind === 'address') return { kind: 'exit', recipient: new PublicKey(to.address).toBytes(), amount };
    if (to.kind === 'claim') {
      const cp = replica.latestCheckpoint();
      const p = need(params, 'params');
      if (!cp) throw new PlanError('no-checkpoint', 'no checkpoint yet: sync first');
      // t_exp after the claim maturity (the creation's t_hi plus the epochs that checkpoint the note), then 7 days, on
      // the hour grid (claim.ts claimExpiry, sdkv2-2026-10-17)
      const tExp = claimExpiry(cp.slot, BigInt(p.windowSlots), to.expiresInSlots);
      // restore-record 2026-10-15: in recoverable mode the link's secrets come from a seed the claim record carries
      // under this wallet's claim pad, so the words alone can take an unclaimed link payment back
      if (mode === 'recoverable') {
        const seed = randomBytes(rng, 16);
        const s = claimSecrets(keys!.self, seed);
        const lk = newLinkKey(() => s.linkKey);
        return { kind: 'claim', pkB: lk.pkB, linkKey: lk.key, tExp, betaRef: s.betaRef, psi: s.psi, r: s.r, amount, seed };
      }
      const s1 = freshNoteSecrets(rng);
      const s2 = freshNoteSecrets(rng);
      // WP10e point 63: a bearer link: a one-time key from the CSPRNG owns the note and travels inside the link
      const lk = newLinkKey((n) => randomBytes(rng, n));
      return { kind: 'claim', pkB: lk.pkB, linkKey: lk.key, tExp, betaRef: s1.beta, psi: s2.psi, r: s2.r, amount };
    }
    if (to.kind === 'static') return { kind: 'static', address: decodeStatic(to.text), amount };
    const request = decodeRequest(to.text);
    if (request.amount !== 0n && request.amount !== amount) throw new PlanError('amount', 'the request names another amount');
    return { kind: 'request', request, requestId: toHex(request.S.subarray(0, 16)), amount };
  }
}

export type StyxWallet = ReturnType<typeof createStyxWallet>;
export { fromHex };
