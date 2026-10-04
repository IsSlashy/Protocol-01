"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import type { Connection, Transaction } from "@solana/web3.js";
import {
  ChevronDown,
  Coins,
  Download,
  Loader2,
  RefreshCw,
  TriangleAlert,
  Shuffle,
} from "lucide-react";
import {
  buildPoolPayoutMessage,
  derivePoolPayoutKeypair,
  derivePoolPayoutRoot,
  exportPoolSeed,
  loadEncryptedNotes,
  loadPayouts,
  knownSpentNoteKeys,
  mergeScanWithLocal,
  NOTES_CHANGED_EVENT,
  resolveSpentNotes,
  recordPayout,
  recordSpentNote,
  SPENT_NOTES_CHANGED_EVENT,
  scanPool,
  shieldToPool,
  contributeToPool,
  requestIssuedNote,
  fetchIssuableNote,
  resumeContribution,
  recoverStuckFunds,
  storeEncryptedNote,
  sweepPayout,
  unshieldFromPool,
  exchangeNoteForIssued,
  scanPoolLocal,
  type PayoutRecord,
  type ShieldOutcome,
} from "@/lib/privacy/shieldClient";
import type {
  PoolNoteView,
  PoolRecoverResponse,
  PoolSizeView,
} from "@/lib/privacy/worker/poolHandlers";
import {
  denominationsForRecovery,
  depositBlockFor,
  findPoolV3,
  poolsOpenForDeposit,
  estimateShieldPrefundLamports,
  shieldValueLamports,
  type DepositBlock,
  type PoolToken,
  relayedWithdrawalAffordability,
} from "@/lib/privacy/pool/denominatedPool";
import {
  WalletExposureRefusedError,
  funderConfigured,
  operatorFeeAtomic,
} from "@/lib/privacy/pool/ephemeralFunder";
import { clearContribution } from "@/lib/privacy/pendingContribution";
import { StaleWorkerError } from "@/lib/privacy/sealedStore";
import { SHIELD_PHASES, WITHDRAW_PHASES } from "@/lib/pay/flowProgress";
import {
  requiresSweepHomeConfirmation,
  SWEEP_HOME_WARNING,
} from "@/lib/pay/sweepDestination";
import FlowProgress from "./FlowProgress";
import IssuedNoteOnlyCopy from "./IssuedNoteOnlyCopy";
import { localizePoolError } from "./errorCodes";
import SuccessBurst from "./SuccessBurst";
import {
  HANDOFFS_CHANGED_EVENT,
  forgetHandoff,
  handoffKeys,
  recordHandoff,
} from "@/lib/pay/handoffs";
import StaleWorkerNotice from "./StaleWorkerNotice";
import NoteTag from "./NoteTag";
import ChainIdsReveal from "./ChainIdsReveal";
import type { NoteTag as NoteTagValue } from "@/lib/privacy/pool/noteTag";
import { truncate } from "./util";
import { useT } from "@/i18n";
import { useNoteState } from "@/app/_styx/scene/useNoteState";
import { isStyxV2 } from "@/lib/pay-v2/switch";
import FreeAmountTopUp from "./v2/FreeAmountTopUp";

/** The live V4 SOL pools. Shielding snaps to one of these: a denominated pool
 *  cannot hold an arbitrary amount, and that is the whole point: every note in
 *  a pool looks identical. */
// Denominations are no longer a hardcoded SOL list: they come from the pool
// configs for whichever token the header selected. The list used to be SOL-only
// while the header could say USDC, so the panel shielded SOL and said USDC.
//
// 🚨 THERE ARE NOW TWO LISTS AND THEY ARE NOT INTERCHANGEABLE.
//
//   `poolsOpenForDeposit(token)`  — what the picker may OFFER. Deposit-side.
//   `denominationsForRecovery(token)` — every pool, for the float sweep and for
//                                       anything that reads existing notes.
//
// They are two named functions in `denominatedPool.ts` rather than one list and
// a filter here, because the one time this panel derived recovery's list from
// the selector, a user with ~1 SOL of proof-buffer rent stranded in the 0.1 SOL
// pool clicked Recover and was told nothing was stranded. And the picker's
// filter is a CONVENIENCE: the guarantee is `handlePoolShieldPrepare`, which
// throws `PoolClosedToDepositsError` for a blocked pool whoever asks.

/**
 * The denomination put in front. Every other pool stays one click away and
 * nothing is disabled — this is a default, not a restriction.
 *
 * Why concentrate: an anonymity set does not add up across pools, it splits.
 * Measured on devnet 2026-08-12, the SOL pools held 8, 6, 0, 0, 0 and 0 unspent
 * notes. Six denominations means six sets, four of them empty, and a deposit
 * into an empty pool is the only one there — it pairs with its withdrawal
 * trivially, whatever the protocol does.
 *
 * Founder ruling 2026-08-12. Per-token, because the USDC pools have their own
 * ladder and their own occupancy.
 */
const PRIMARY_DENOMINATION_BY_TOKEN: Record<PoolToken, number> = { SOL: 1, USDC: 100 };

/** A payout address the user can still move funds out of. */
interface PayoutView extends PayoutRecord {
  lamports: number;
}

/** Identifies a note across rescans. Same shape as `SendForm` and `SubscribePanel`. */
function noteKey(n: PoolNoteView): string {
  return `${n.pool}:${n.leafIndex}`;
}

/**
 * How long a revealed pool seed stays printed with nothing pressed. Long enough
 * to select it and paste it into a server environment variable, short enough
 * that it is gone before the next thing the operator does on this screen. Held
 * by `PoolPanel.test.tsx`, "the seed clears itself within five minutes of the
 * press" — the test bounds it from above and does not pin this number.
 */
const SEED_VISIBLE_MS = 60_000;

/** A base58 run long enough to be a signature or an address. 32 is the
 *  shortest a Solana address prints as; a signature is longer still. */
const CHAIN_ID_RUN = /[1-9A-HJ-NP-Za-km-z]{32,}/g;

/**
 * An error message with every on-chain identifier taken out of it.
 *
 * A message from web3.js is not written for this screen: the confirmation
 * failure carries the transaction's signature word for word ("Signature <sig>
 * has expired: block height exceeded"). Printed on the sweep's red line, that
 * puts the sweep transaction on screen — the one thing UI-1 keeps behind the
 * reveal, because the sweep leads back to the withdrawal. The sentence is
 * still the library's, so the user still learns what went wrong; only the id
 * goes (`PoolPanel.test.tsx`, "a sweep whose confirmation expired says so
 * without printing the signature").
 */
function withoutChainIds(message: string): string {
  return message.replace(CHAIN_ID_RUN, "(id hidden)");
}

/** The claim-code shape `/api/issue-note` accepts (route.ts, the 402 check). */
const RECOVERY_CODE = /^[A-Za-z0-9_-]{8,64}$/;

/** Set once the disclosure has been shown expanded; after that it starts
 *  collapsed with its one-line summary still visible. The content itself never
 *  goes away, only the delivery changes. */

export default function PoolPanel({
  meta,
  owner,
  connection,
  signOne,
  signMessage: signMessageProp,
  token,
  onBusyChange,
  tools = false,
}: {
  token: PoolToken;
  meta: string;
  owner: PublicKey;
  connection: Connection;
  signOne: ((tx: Transaction) => Promise<Transaction>) | null;
  /**
   * Message signer for the payout-address root. Optional: the connected browser
   * wallet is picked up from the adapter when this is absent. It exists so the
   * QR-paired P01 keypair path, which has no wallet-adapter session and whose
   * local nacl signer lives in `PayApp`, can supply one instead of losing the
   * ability to withdraw. Until it does, withdrawal is disabled on that path
   * rather than silently falling back to naming the wallet.
   */
  signMessage?: ((message: Uint8Array) => Promise<Uint8Array>) | null;
  /**
   * Raised while this panel is running something that locks funds or must not
   * be perceived as vanished. PayApp badges the tab with it, so a user who
   * navigates away mid-operation can find their way back instead of assuming it
   * died and starting a second one, which would lock a second proof buffer.
   */
  onBusyChange?: (busy: boolean) => void;
  /**
   * v2 switch on (founder 2026-10-04 point 21): only the old-note tools (recover a failed attempt, check every
   * note, restore by recovery code, withdrawn payouts waiting to be moved), one short line each, for /app's
   * Advanced section. Off, the classic panel, unchanged.
   */
  tools?: boolean;
}) {
  /* Every sentence in this panel used to be English written into the JSX,
     on a site that serves French by country. They are `pay.pool.*` now; see
     the block header in i18n/en.ts for why. Figures stay interpolated at the
     call site: a number in a dictionary rots as silently as one in JSX. */
  const t = useT();
  /** Every pool of this token, closed or not. The recovery sweep's list. */
  const denominations = denominationsForRecovery(token);
  /** Only the pools a new deposit can actually reach. The picker's list. */
  const depositable = poolsOpenForDeposit(token).map((p) => p.denomination);
  // Prefer the configured primary, then whatever is still open, and only then
  // fall back to a blocked denomination — which happens for USDC, where every
  // pool is closed. The panel must still render (and still withdraw) in that
  // state, so the fallback exists; the Shield button refuses it by name below.
  const primaryDenomination = depositable.includes(PRIMARY_DENOMINATION_BY_TOKEN[token])
    ? PRIMARY_DENOMINATION_BY_TOKEN[token]
    : (depositable[0] ?? denominations[0]!);
  const [denomination, setDenomination] = useState(primaryDenomination);
  const [notes, setNotes] = useState<PoolNoteView[]>([]);
  /** Notes this browser withdrew, keyed `pool:leafIndex`. Seeded from local
   *  storage so it survives a reload, which is the case that actually bit:
   *  session state forgot, and the list offered a spent note again. Never
   *  un-set: a spent note cannot become unspent. */
  const [spentLocally, setSpentLocally] = useState<ReadonlySet<string>>(new Set());
  /** True while the list comes from local storage, whose `spent` is a default
   *  rather than a reading. Cleared once the chain walk has answered. */
  const [notesProvisional, setNotesProvisional] = useState(false);
  /** Blob count for the balance card. State, not a render-time read: the store
   *  index is a worker-derived label now, so reading it is async. */
  const [storedNotes, setStoredNotes] = useState(0);
  /** Notes handed to someone and not yet claimed. They STAY in this list on
   *  purpose: sealing consumes nothing, both sides hold a spendable copy, and
   *  hiding them would tell the user their money is gone while it is still
   *  entirely theirs. What changes is that the row says so, and Withdraw is
   *  how they take it back. */
  const [handedOver, setHandedOver] = useState<ReadonlySet<string>>(new Set());
  const [poolSizes, setPoolSizes] = useState<PoolSizeView[]>([]);
  const [scanning, setScanning] = useState(false);
  const [scanStep, setScanStep] = useState<string | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  /** True from the first partial scan result until the scan settles: the list
   *  on screen came from the fast blinded pass while the legacy epoch search —
   *  the only pass that can find pre-2026-07-25 notes — is still running. The
   *  UI must say so; a partial list presented as complete reads as lost money
   *  to anyone holding an older note. */
  const [checkingOlderNotes, setCheckingOlderNotes] = useState(false);

  const [shielding, setShielding] = useState(false);
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /**
   * [READY-1] The question a Shield click stops on instead of paying: "notYet"
   * when the deployment says no note can be handed over right now (Continue,
   * or a labelled own deposit), "unknown" when it could not say (the labelled
   * own deposit only). Pinned by `__tests__/components/PoolPanel.test.tsx`
   * "READY-1".
   */
  const [readinessAsk, setReadinessAsk] = useState<"notYet" | "unknown" | null>(null);
  /**
   * The spend an exchange error is about, when it failed after its withdrawal
   * landed: shown under the error line behind the reveal, and only while the
   * line still shows that error's sentence (`PoolPanel.test.tsx`, "an exchange
   * that spent but did not collect keeps the spend off the error line until
   * asked").
   */
  const [errorSpend, setErrorSpend] = useState<{ message: string; sig: string } | null>(null);
  const [result, setResult] = useState<ShieldOutcome | null>(null);
  /**
   * Set when the deposit was a CONTRIBUTION rather than a deposit of the buyer's
   * own note.
   *
   * \u26d4 THE SUCCESS SCREEN SAYS "Your N SOL note is in the pool". On this path
   * the note the buyer funded belongs to the treasury, and the note the buyer
   * holds was deposited earlier for somebody else, so it is said. What is NOT
   * shown since UI-1 is the funded leaf, nor the deposit that created it: the
   * card used to print it beside the held note, which joined the buyer's
   * payment to the note they hold for anyone who saw the screen
   * (`__tests__/components/PoolPanel.test.tsx`, "a contribution").
   */
  const [contributed, setContributed] = useState<{
    disclosure: string;
    /** The code this note was issued against: the only way to fetch it again
     *  (`IssuedNoteOnlyCopy`). */
    claimCode?: string;
  } | null>(null);
  /** "Restore the note": a recovery code typed back in (`IssuedNoteOnlyCopy`). */
  const [restoreCode, setRestoreCode] = useState("");
  const [restoring, setRestoring] = useState(false);
  const [restoreOutcome, setRestoreOutcome] = useState<
    { ok: true; tag?: NoteTagValue } | { ok: false; message: string } | null
  >(null);
  const [busyNote, setBusyNote] = useState<string | null>(null);
  /**
   * The note-in exchange that just completed: the note given up, the note
   * received, and the withdrawal that paid for it. Rendered as its own card
   * because it is neither a deposit nor a withdrawal and both of those cards
   * would say something false about it.
   */
  const [exchanged, setExchanged] = useState<{
    spendSig: string;
    denomination: number;
    /** The note received, by its tag: never the spent or the issued leaf,
     *  which side by side are the join the exchange exists to break (UI-1,
     *  `PoolPanel.test.tsx` "state 5: the exchange card"). */
    issuedTag?: NoteTagValue;
    disclosure: string;
    /** The code the received note was issued against (`IssuedNoteOnlyCopy`). */
    claimCode?: string;
  } | null>(null);
  const [withdrawn, setWithdrawn] = useState<
    {
      txSig: string;
      denomination: number;
      payout: string;
      /** Who paid the rent and fees — decides which sentence the user is owed
       *  about this withdrawal. `unshieldFromPool` answers 'funder' or
       *  'relayer' since FUND-1; 'wallet' stays as the pessimistic reading of
       *  anything else. */
      fundedBy: "wallet" | "funder" | "relayer";
      /** Why the funder did not serve, when one was configured. Rendered, not
       *  swallowed: a 429, a 409 and an operator switching it off all put the
       *  wallet back on chain and are otherwise indistinguishable. */
      funderFallbackReason?: string;
      /**
       * 🚨 WHICH CIRCUIT ACTUALLY CARRIED THIS WITHDRAWAL, AND THE CARD READS
       * IT. `unshieldFromPool` reports it (`shieldClient.ts`, `version:
       * prep.version`); this state used to drop it, so the card said "carries
       * no commitment" after a C1 + C3 spend, which republishes the value the
       * deposit published. A pre-blinding note reaches that pair on the second
       * press, after `confirmPreBlindingSpend`'s disclosure (V3-1,
       * `poolHandlers.ts`). Anything that is not exactly `'v4'` is rendered as
       * the pessimistic case (`PoolPanel.test.tsx`, "the withdrawal card names
       * the circuit that ran").
       */
      version?: "v3" | "v4";
    } | null
  >(null);
  const [recovering, setRecovering] = useState(false);
  const [recovered, setRecovered] = useState<string | null>(null);
  /**
   * What this deposit is for, asked before it happens.
   *
   * `null` = not asked yet. `'handoff'` = the note is destined for somebody
   * else, which is what a deposit is good for. `'self'` = the depositor intends
   * to spend it themselves, which works and links every spend back to them
   * through the deposit — stated here, where changing course is free, rather
   * than at the refusal after ~1 SOL of rent has been committed.
   */
  /** True once Deposit was pressed with no intent chosen: show the question. */
  /** Operator setup surface, off unless `?treasury=1` is in the URL. Read once
   *  in an effect rather than during render, so server and client agree. */
  const [treasuryMode, setTreasuryMode] = useState(false);
  /**
   * [sweep 1, record 34] True once a Deposit click in treasury mode has been
   * stopped and is waiting for the labelled confirmation below.
   *
   * ⛔ `?treasury=1` IS NOT A PERMISSION, IT IS A QUERY PARAMETER. It made the
   * ordinary Deposit button a public wallet → ephemeral → leaf deposit with an
   * ephemeral → wallet sweep, skipped the inventory swap and READY-1's stock
   * question, and said nothing at the button — the only treasury copy on the
   * page is about exporting the seed. Anyone who got a user to open a link
   * carrying the parameter got that user's next deposit published and tied to
   * their wallet. The operator act is still available; it now costs one
   * labelled press (`PoolPanel.test.tsx`, "?treasury=1 and the Deposit
   * button").
   */
  const [treasuryAsk, setTreasuryAsk] = useState(false);
  useEffect(() => {
    try {
      setTreasuryMode(new URLSearchParams(window.location.search).get("treasury") === "1");
    } catch {
      // No window (SSR) or a locked-down environment: stay off, which is the
      // correct default for a control that reveals a spend key.
    }
  }, []);
  /**
   * [READY-1] Ask the deployment on mount, and use nothing it says. Its
   * readiness is one sample per 10-minute bucket, taken after the bucket's
   * first GET, so a click that was the first to ask would always read "not
   * known". The click still asks for itself ("asks the deployment on mount, so
   * the bucket is sampled before the click, and the click asks again").
   */
  useEffect(() => {
    void Promise.resolve()
      .then(() => fetchIssuableNote())
      .catch(() => undefined);
  }, []);
  const [seedHex, setSeedHex] = useState<string | null>(null);
  const [seedLegacy, setSeedLegacy] = useState(false);
  const [seedError, setSeedError] = useState<string | null>(null);
  /**
   * [sweep 2 round 1, screen lens] The revealed pool seed LEAVES the page.
   *
   * 🚨 `setSeedHex` HAD ONE CALL SITE, the reveal. Once printed, the 64 hex
   * characters that derive every note of this identity stayed for the whole
   * session: no Hide, no timeout, and PayApp keeps a visited tab mounted under
   * `class="hidden"` (PayApp.tsx, `show(t)`), so they stayed in the DOM after
   * the operator left the Shield tab. The reader is a LATER screenshot, screen
   * share or recording, or a saved copy of the page; the operator records demos
   * on this URL.
   *
   * What takes it off now, each held by `PoolPanel.test.tsx`, "the revealed
   * pool seed leaves the page":
   *   · the Hide button beside it;
   *   · PayApp hiding the tab (an ancestor gaining `hidden`);
   *   · the browser tab going to the background, or the page being left;
   *   · `SEED_VISIBLE_MS` after the press, with nothing pressed;
   *   · the identity changing under a mounted panel.
   * A seed that arrives AFTER the tab was hidden is dropped before it is ever
   * committed ("a seed that arrives after the tab was hidden is never printed").
   *
   * ⛔ WHAT THIS IS NOT. It does nothing against whoever can run script in this
   * page or drive it remotely: they can press the button themselves. The
   * one-press reveal is deliberate — the operator has to read the value — and
   * pressing again prints it again.
   */
  const seedBoxRef = useRef<HTMLDivElement | null>(null);
  const clearSeed = useCallback(() => {
    setSeedHex(null);
    setSeedLegacy(false);
    setSeedError(null);
  }, []);
  /** True when nobody can be looking at the seed box: the page is in the
   *  background, or an ancestor hides it the way PayApp's keep-alive does. */
  const seedBoxHidden = useCallback((): boolean => {
    if (typeof document === "undefined" || document.visibilityState === "hidden") return true;
    for (let el: HTMLElement | null = seedBoxRef.current; el; el = el.parentElement) {
      if (el.classList.contains("hidden") || el.hidden || el.style.display === "none") return true;
    }
    return false;
  }, []);
  useEffect(() => {
    if (seedHex === null) return;
    if (seedBoxHidden()) {
      clearSeed();
      return;
    }
    const timer = window.setTimeout(clearSeed, SEED_VISIBLE_MS);
    const onVisibility = () => {
      if (seedBoxHidden()) clearSeed();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", clearSeed);
    // PayApp hides a tab by putting `hidden` on a wrapper this panel does not
    // own and is not told about, so the ancestors are watched instead.
    let observer: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined") {
      observer = new MutationObserver(onVisibility);
      for (let el = seedBoxRef.current?.parentElement ?? null; el; el = el.parentElement) {
        observer.observe(el, { attributes: true, attributeFilter: ["class", "hidden", "style"] });
      }
    }
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", clearSeed);
      observer?.disconnect();
    };
  }, [seedHex, seedBoxHidden, clearSeed]);
  // A seed belongs to one identity. PayApp unmounts this panel on disconnect;
  // this covers an identity that changes while it stays mounted. Keyed on the
  // address TEXT: `Keypair.publicKey` hands out a new object on every read, and
  // an object dependency would clear the seed on every parent render.
  const seedOwnerKey = owner.toBase58();
  useEffect(() => clearSeed, [meta, seedOwnerKey, clearSeed]);

  // Open on the first visit, collapsed afterwards. The one-line summary stays
  // on screen either way, so nothing true ever leaves the page.
  /**
   * ⚠️ CLOSED BY DEFAULT NOW, AND NOTHING IS HIDDEN BY IT.
   *
   * This used to open itself on a visitor's first visit and remember it in
   * localStorage. The intent was right — the disclosure is owed — but the
   * result was that every panel greeted a first-time user with four or five
   * paragraphs above the control they came for, which is how a disclosure
   * stops being read.
   *
   * What is owed is that the fact is ON THE SCREEN and one gesture away, not
   * that it is unfolded. The summary line stays visible at all times and
   * carries the whole point in one sentence; the paragraphs are unchanged,
   * word for word, behind it. Nothing here is softened, only folded.
   */
  const [disclosureOpen, setDisclosureOpen] = useState(false);

  // ── Payout addresses ─────────────────────────────────────────────────────
  // The root is held in component state and nowhere else: never localStorage,
  // never the worker. It is re-derivable from the wallet at any time, so losing
  // it on reload costs one signature, not funds.
  const { publicKey: adapterPubkey, signMessage: adapterSignMessage } = useWallet();
  const signMessage =
    signMessageProp ??
    (adapterPubkey && adapterPubkey.equals(owner) ? adapterSignMessage ?? null : null);
  const [payoutRoot, setPayoutRoot] = useState<Uint8Array | null>(null);
  const [payouts, setPayouts] = useState<PayoutView[]>([]);
  const [sweeping, setSweeping] = useState<string | null>(null);
  const [sweepTo, setSweepTo] = useState("");
  /** Payout address whose sweep-to-the-wallet has been confirmed once. Held per
   *  address, not as a boolean, so arming one payout cannot arm the next. */
  const [sweepHomeArmed, setSweepHomeArmed] = useState<string | null>(null);
  const [sweepError, setSweepError] = useState<string | null>(null);

  // One boolean for the whole panel, derived rather than raised by hand in every
  // try/finally: a single missed exit path would leave the tab badged forever.
  // The cleanup also clears it when the panel unmounts, which is exactly the
  // case that motivated the badge, a user switching tabs mid-operation.
  const panelBusy = shielding || !!busyNote || !!sweeping || recovering;
  useEffect(() => {
    onBusyChange?.(panelBusy);
    return () => onBusyChange?.(false);
  }, [panelBusy, onBusyChange]);

  /** The last sweep: what the line says, and its transaction, which renders
   *  only behind the payout list's reveal (`ChainIdsReveal`; PoolPanel.test.tsx,
   *  "the sweep line keeps the sweep transaction off the screen until asked"). */
  const [swept, setSwept] = useState<{ text: string; txSig: string } | null>(null);

  // Drop the root whenever the wallet changes: a payout key belongs to exactly
  // one wallet, and keeping a stale root across a switch would show one wallet
  // the other's addresses.
  // A version-skewed worker could not open some sealed records (see
  // StaleWorkerNotice): the spent set, handoff badges or payout history above
  // are then SHORT, not empty-because-empty. Latched with `|| next` rather
  // than assigned, because three independent async reads feed it and a fresh
  // read of one store must not clear what another detected; reset only on a
  // wallet switch, alongside the sets it describes. A reload heals it anyway.
  const [staleWorker, setStaleWorker] = useState(false);
  // Same symptom, different cure: the worker RESTARTED under this tab and
  // lost the seeds mid-session, so nothing sealed opens until the user signs
  // again — a reload alone changes nothing, so the reload line must never
  // claim this state. Latched and reset exactly like `staleWorker`.
  const [lostSession, setLostSession] = useState(false);

  const ownerKey = owner.toBase58();
  useEffect(() => {
    setPayoutRoot(null);
    setPayouts([]);
    // Spent notes are per wallet and persisted, so re-read them on a switch
    // rather than carrying one wallet's history into another's list. The store
    // is encrypted and the worker opens it, so the read is async — the stale
    // guard keeps a slow answer from painting one wallet's spends onto another.
    setSpentLocally(new Set());
    setStaleWorker(false);
    setLostSession(false);
    let stale = false;
    void knownSpentNoteKeys(meta, ownerKey)
      .then((res) => {
        if (!stale) {
          setSpentLocally(res.keys);
          setStaleWorker((prev) => prev || res.staleWorker);
          setLostSession((prev) => prev || res.lostSession);
        }
      })
      .catch(() => {});
    setHandedOver(new Set());
    void handoffKeys(meta, ownerKey)
      .then((res) => {
        if (!stale) {
          setHandedOver(res.keys);
          setStaleWorker((prev) => prev || res.staleWorker);
          setLostSession((prev) => prev || res.lostSession);
        }
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [meta, ownerKey]);

  // A handoff sealed on the Send tab must reach this list without a reload:
  // visited panels stay mounted, so reading once on mount reads once a session.
  useEffect(() => {
    let stale = false;
    const catchUp = () => {
      void handoffKeys(meta, ownerKey)
        .then((res) => {
          if (!stale) {
            setHandedOver(res.keys);
            setStaleWorker((prev) => prev || res.staleWorker);
            setLostSession((prev) => prev || res.lostSession);
          }
        })
        .catch(() => {});
    };
    window.addEventListener(HANDOFFS_CHANGED_EVENT, catchUp);
    return () => {
      stale = true;
      window.removeEventListener(HANDOFFS_CHANGED_EVENT, catchUp);
    };
  }, [meta, ownerKey]);
  // [2026-09-12] The subscribe tab, the exchange and a withdrawal all record
  // the note they consumed in the local spent store; this is what makes the
  // row leave THIS list the moment the transaction lands, instead of after
  // the next chain scan finds the nullifier (founder: "au moment où elle est
  // dépensée ou envoyée, elle doit disparaître").
  useEffect(() => {
    let stale = false;
    const catchUp = () => {
      void knownSpentNoteKeys(meta, ownerKey)
        .then((res) => {
          if (!stale) setSpentLocally((prev) => new Set([...prev, ...res.keys]));
        })
        .catch(() => {});
    };
    window.addEventListener(SPENT_NOTES_CHANGED_EVENT, catchUp);
    return () => {
      stale = true;
      window.removeEventListener(SPENT_NOTES_CHANGED_EVENT, catchUp);
    };
  }, [meta, ownerKey]);

  // Same shape for the encrypted-backup count. It became state in the async
  // store conversion, and its only writer sat inside `rescan` — so a note
  // imported on the Receive tab (`storeEncryptedNote`, the one writer outside
  // this panel) froze the count until a rescan, a shield, a withdraw or a
  // reload. Stale-low is the wrong direction: a received note's blob is its
  // ONLY record, and no rescan re-derives it.
  useEffect(() => {
    let stale = false;
    const catchUp = () => {
      void loadEncryptedNotes(meta, ownerKey)
        .then((blobs) => {
          if (!stale) setStoredNotes(blobs.length);
        })
        .catch(() => {});
    };
    window.addEventListener(NOTES_CHANGED_EVENT, catchUp);
    return () => {
      stale = true;
      window.removeEventListener(NOTES_CHANGED_EVENT, catchUp);
    };
  }, [meta, ownerKey]);

  const rescan = useCallback(async () => {
    setScanning(true);
    setScanError(null);
    // Whether the scan's fast pass painted anything before a failure — decides
    // what the error message below must admit about the list on screen.
    let paintedFromPartialScan = false;
    try {
      // FIRST PAINT, no network. Notes shielded from this browser are already in
      // local storage, encrypted under the pool seed, and carry pool, leaf index,
      // denomination and commitment. Drawing them costs milliseconds; the chain
      // walk below costs tens of seconds on the public devnet RPC and the user
      // was watching "Scanning the 0.1 SOL pool..." the whole time.
      //
      // Nothing here has seen a nullifier PDA, so `spent` on these is a default
      // and not a reading: a note withdrawn on another device, or in an earlier
      // session, paints as spendable. `notesProvisional` says so, and the
      // Withdraw button stays disabled until the chain walk below answers.
      let localNotes: PoolNoteView[] = [];
      try {
        const local = await scanPoolLocal(meta, owner.toBase58());
        if (local.notes.length > 0) {
          localNotes = local.notes;
          setNotes(local.notes);
          setNotesProvisional(true);
        }
      } catch {
        // A missing or unreadable blob store is not an error worth showing:
        // the authoritative scan runs next regardless.
      }

      // Ask the chain which of these are already spent. The full pool walk would
      // answer eventually and does not finish in any time a user waits, while
      // this is one getAccountInfo per locally known note, so a note spent in an
      // earlier session or on another device drops out within seconds. It only
      // ever confirms spent, never un-spends, so a failed read leaves the note
      // exactly where it was. Fire and forget: the filter below does the rest.
      // MERGED into the previous set, never assigned over it: the read is async
      // now, and a plain set could race a `handleUnshield` write and briefly
      // resurrect the note it just recorded. One-way growth cannot.
      void resolveSpentNotes(meta, owner.toBase58())
        .then(() => knownSpentNoteKeys(meta, owner.toBase58()))
        .then((res) => {
          setSpentLocally((prev) => new Set([...prev, ...res.keys]));
          setStaleWorker((prev) => prev || res.staleWorker);
          setLostSession((prev) => prev || res.lostSession);
        })
        .catch(() => {});
      // The encrypted-backup count for the balance card. Async for the same
      // reason as the spent set: the store index is a worker-derived label.
      void loadEncryptedNotes(meta, owner.toBase58())
        .then((blobs) => setStoredNotes(blobs.length))
        .catch(() => {});
      // SECOND PAINT, chain-read: the scan streams the blinded pass's results
      // as each pool is walked — real spent readings, milliseconds of hashing —
      // while the legacy epoch search (~41 s of pure CPU per derivation, the
      // only pass that can find a pre-blinding note) still runs. Painting them
      // here is what turns the measured 41-82 s wait into seconds; the line
      // gated by `checkingOlderNotes` is what keeps the early paint honest.
      const res = await scanPool(meta, "SOL", setScanStep, (partial) => {
        paintedFromPartialScan = true;
        setCheckingOlderNotes(true);
        setNotes(mergeScanWithLocal(partial.notes, localNotes));
        setPoolSizes(partial.poolSizes);
      });
      // MERGE, not replace: the chain scan re-derives from the pool seed, so a
      // RECEIVED note (secrets from the sender's seed) is invisible to it, and
      // replacing wholesale made received money vanish exactly when the slow
      // scan finished. The chain wins every leaf it can see; see the helper.
      setNotes(mergeScanWithLocal(res.notes, localNotes));
      setNotesProvisional(false);
      setPoolSizes(res.poolSizes);
    } catch (e) {
      const msg = (e as Error).message || t("pay.pool.errScan");
      // If the fast pass painted and the scan then died, the list on screen is
      // real but may be missing older notes — say exactly that, not less.
      setScanError(
        paintedFromPartialScan
          ? msg +
              " The notes shown are from an unfinished scan and older notes may be missing — rescan to finish the check."
          : msg,
      );
    } finally {
      setScanning(false);
      setScanStep(null);
      setCheckingOlderNotes(false);
    }
    // `ownerKey` alongside `meta`, matching every sibling effect in this file.
    // The callback closes over `owner`, and today the two always change together
    // — PayApp passes `identity.meta` and `solPub` from the same source under the
    // same guard — so omitting it was benign rather than wrong. It was still a
    // trap set for later: the day `meta` becomes stable across wallets, a stale
    // `owner` would scan one wallet's pools and paint them as another's, with
    // nothing in this file to say why.
  }, [meta, ownerKey]);

  useEffect(() => {
    void rescan();
  }, [rescan]);

  /**
   * Unlock this wallet's payout addresses: one message signature, cached for the
   * session. Throws (rather than falling back to the wallet as recipient) when
   * no message signer is available, see the `signMessage` prop.
   */
  const requirePayoutRoot = useCallback(async (): Promise<Uint8Array> => {
    if (payoutRoot) return payoutRoot;
    if (!signMessage) {
      throw new Error(
        t("pay.pool.errCannotSignMsgPayout"),
      );
    }
    const message = buildPoolPayoutMessage({
      walletPubkey: ownerKey,
      origin: typeof window !== "undefined" ? window.location.origin : "",
    });
    // Signed once per session. This wallet's Ed25519 determinism was already
    // proven before this panel could render: PayApp signs the identity message
    // twice and refuses the whole session if the two differ (PayApp.tsx:186-196).
    // Determinism is a property of the signer, not of the message, so it carries.
    const sig = await signMessage(new TextEncoder().encode(message));
    const root = derivePoolPayoutRoot(sig);
    sig.fill(0);
    setPayoutRoot(root);
    return root;
  }, [payoutRoot, signMessage, ownerKey]);

  /**
   * List every payout address that still holds something.
   *
   * Two independent sources, unioned on purpose. The local records survive an
   * RPC that has pruned the pool's history; re-deriving from the scanned notes
   * survives a cleared browser. Either one alone would hide funds in the case
   * the other covers.
   */
  const refreshPayouts = useCallback(
    async (root: Uint8Array, opts?: { everyNote?: boolean }) => {
      const byAddress = new Map<string, PayoutRecord>();
      const stored = await loadPayouts(meta, ownerKey);
      // A skewed or restarted worker hides the sealed records; the
      // re-derivation from scanned notes below still finds every address a
      // spent note names, so the list stays as complete as this tab can make
      // it — and the notice says why it may still be short.
      setStaleWorker((prev) => prev || stored.staleWorker);
      setLostSession((prev) => prev || stored.lostSession);
      for (const rec of stored.records) byAddress.set(rec.address, rec);
      for (const n of notes) {
        // 🚨 SPENT NOTES ONLY, UNLESS THE DEEP CHECK ASKED.
        //
        // A payout address is the cleartext recipient of the note's
        // withdrawal (`handleUnshield` passes it as `recipient`), so for a
        // note still sitting in the pool it is the payee of a withdrawal that
        // has not happened. Deriving it here and asking the provider about it
        // named that payee IN ADVANCE, from the session that also reads
        // `getBalance(owner)` — the pre-query pattern `subscriptionRecovery.ts`
        // and RECOVER-1 both refuse. Nothing is lost by skipping it either:
        // only a spend puts lamports at that address, so the row would be
        // filtered out anyway (`PoolPanel.test.tsx`, "names no payout address
        // of a note that has not been spent").
        //
        // `everyNote` is the labelled deep check below, for the browser that
        // lost BOTH its payout records and its spent marks and is waiting on a
        // chain walk to say which notes are spent.
        if (!opts?.everyNote && !n.spent && !spentLocally.has(noteKey(n))) continue;
        const address = derivePoolPayoutKeypair(root, n.pool, n.leafIndex).publicKey.toBase58();
        if (!byAddress.has(address)) {
          byAddress.set(address, {
            pool: n.pool,
            leafIndex: n.leafIndex,
            address,
            txSig: "",
            denomination: n.denomination,
            tag: n.tag,
          });
        }
      }
      const recs = [...byAddress.values()];
      if (recs.length === 0) {
        setPayouts([]);
        return;
      }
      // 🚨 ONE REQUEST PER ADDRESS, NEVER ONE BATCH OVER ALL OF THEM.
      //
      // This was `getMultipleAccountsInfo(every address)`. A payout address is
      // derived per note precisely so that two withdrawals of the same person
      // look unrelated on chain; naming them together in a single request
      // hands the provider the grouping the derivation exists to withhold.
      // The comment above `handleUnshield` already said so about the automatic
      // refresh — it is the same request here.
      //
      // ⚠️ THIS DOES NOT MAKE THE READ PRIVATE. The requests still leave one
      // IP within a second of each other and the provider can still correlate
      // them; what is gone is the single record that STATES the grouping.
      // Measured cost: one round trip per address instead of one for all of
      // them, in sequence (`PoolPanel.test.tsx`, "asks about each payout
      // address in its own request"). The list is bounded by the notes this
      // wallet has spent plus its stored payout records.
      const found: PayoutView[] = [];
      for (const r of recs) {
        const info = await connection.getAccountInfo(new PublicKey(r.address));
        const lamports = info?.lamports ?? 0;
        if (lamports > 0) found.push({ ...r, lamports });
      }
      setPayouts(found);
    },
    [connection, notes, spentLocally, meta, ownerKey],
  );

  /** `everyNote` comes from the labelled deep-check button and from nothing
   *  else. Called through an arrow, never `onClick={handleShowPayouts}`: the
   *  click event would arrive as `everyNote` and be truthy, the same trap the
   *  RECOVER-1 buttons carry a comment about. */
  async function handleShowPayouts(everyNote: boolean) {
    setSweepError(null);
    try {
      await refreshPayouts(await requirePayoutRoot(), { everyNote });
    } catch (e) {
      setSweepError(withoutChainIds((e as Error).message || t("pay.pool.errSweepRead")));
    }
  }

  async function handleSweep(p: PayoutView) {
    setSweepError(null);
    setSwept(null);
    const destination = sweepTo.trim();
    if (!destination) {
      setSweepError(t("pay.pool.errSweepAddress"));
      return;
    }
    let to: PublicKey;
    try {
      to = new PublicKey(destination);
    } catch {
      setSweepError(t("pay.pool.errNotSolanaAddress"));
      return;
    }
    // 🚨 THE CHEAPEST WAY BACK TO THIS USER RUNS THROUGH THIS BUTTON.
    //
    // The withdrawal's recipient is a plain 32-byte instruction argument, in
    // cleartext, at a fixed offset. So the walk is: read the spend, read the
    // payout address out of its bytes, ask for that address's two transactions,
    // read the second one's destination. Three RPC calls — the same price as
    // the payer walk this whole effort is about closing, on the same
    // transaction, and no probe measured it until P10.
    //
    // Everything upstream of here can be perfect and one click on this button
    // publishes the link anyway. It used to be a ONE-CLICK button that prefilled
    // the wallet, which is worse than a default: it is a recommendation.
    //
    // So the address is typed, and typing the connected wallet costs a second,
    // explicit confirmation. Not a warning next to the action — a stop in front
    // of it. Sweeping home is a legitimate thing to want and stays available;
    // it just cannot happen by momentum.
    if (
      requiresSweepHomeConfirmation({
        destination: to.toBase58(),
        ownerKey,
        payoutAddress: p.address,
        armedFor: sweepHomeArmed,
      })
    ) {
      setSweepHomeArmed(p.address);
      setSweepError(SWEEP_HOME_WARNING);
      return;
    }
    setSweepHomeArmed(null);
    setSweeping(p.address);
    try {
      const root = await requirePayoutRoot();
      const payout = derivePoolPayoutKeypair(root, p.pool, p.leafIndex);
      // Belt and braces: a mismatch here would mean the derivation drifted and
      // the transaction would be signed by a key that owns nothing.
      if (payout.publicKey.toBase58() !== p.address) {
        throw new Error(t("pay.pool.errPayoutMismatch"));
      }
      const { txSig, lamports } = await sweepPayout({ connection, payout, destination: to });
      setSwept({ text: `Swept ${(lamports / 1e9).toFixed(4)} SOL`, txSig });
      // 🚨 THE DESTINATION DOES NOT STAY BESIDE THE AMOUNT.
      //
      // "Swept 0.9940 SOL" next to the address that received it, above the
      // note-tagged payout rows, IS the sweep: the transaction that leads back
      // to the withdrawal. UI-1 put the sweep transaction behind the reveal
      // for exactly that reason, and leaving the destination in the field
      // beside it gave the pair away to a screenshot anyway
      // (`PoolPanel.test.tsx`, "clears the destination once the sweep has gone
      // through").
      setSweepTo("");
      // No refresh: `sweepPayout` sends the balance minus the fee, so the
      // address it emptied is the row that goes, and every OTHER payout
      // address is unchanged. Re-reading them all after every sweep is the
      // batch this lane removed in the first place.
      setPayouts((prev) => prev.filter((row) => row.address !== p.address));
    } catch (e) {
      // web3.js puts the signature verbatim into the confirmation failure
      // ("Signature <sig> has expired: block height exceeded"), and this line
      // renders under the payout rows, where UI-1 keeps the sweep transaction
      // behind the reveal (`PoolPanel.test.tsx`, "a sweep whose confirmation
      // expired says so without printing the signature").
      setSweepError(withoutChainIds((e as Error).message || t("pay.pool.errSweepFailed")));
    } finally {
      setSweeping(null);
    }
  }

  async function handleShield(chosen?: "continue" | "own" | "treasuryPublic") {
    // Only these literals are a choice; anything else (an event) is none.
    const choice = chosen === "continue" || chosen === "own" ? chosen : undefined;
    /** Set by the labelled treasury button and by nothing else. */
    const treasuryConfirmed = chosen === "treasuryPublic";
    if (!signOne) {
      setError(t("pay.pool.errCannotSignTx"));
      return;
    }
    setError(null);
    setResult(null);
    // A card's issued-note state belongs to the click that set it: left over,
    // an own deposit after a contribution would carry the only-copy warning
    // and the earlier recovery code.
    setContributed(null);
    setReadinessAsk(null);
    setTreasuryAsk(false);
    setShielding(true);
    try {
      // [sweep 1, record 34] Before the balance read, before the proof, before
      // anything is signed: a treasury deposit is public and named, so it
      // takes a press that says so. See `treasuryAsk`.
      if (treasuryMode && !treasuryConfirmed) {
        setTreasuryAsk(true);
        return;
      }
      // ── Can this wallet afford it, BEFORE the two-minute proof ────────────
      //
      // 🚨 THE WORST FEEDBACK LOOP IN THE APP, AND A FIRST-TIME TESTER HITS IT
      // FIRST. `poolShieldPrepare` runs the C6 proof before anything is signed,
      // so a wallet holding nothing used to wait ~2 minutes and then meet a
      // rejection from its own extension — with no sentence anywhere saying how
      // much devnet SOL a deposit needs, or where to get it. The deposit is the
      // first thing anyone tries.
      //
      // One RPC read, before the proof, is the whole fix. It is a COURTESY and
      // not a guarantee: the balance can move between here and the signature,
      // in which case the wallet refuses and nothing is lost.
      const needed = treasuryMode
        // A public deposit pre-funds the whole job from the wallet, rent
        // included. `estimateShieldPrefundLamports` is the same worst case the
        // picker and the relay both use.
        ? (costPool ? estimateShieldPrefundLamports(costPool) : 0)
        // A relayed deposit costs the value plus the operator's 1%. The
        // refundable rent is the deployment's and never leaves the wallet.
        : valueLamports + operatorFeeLamports;
      // The signature's own fee, plus room for it not to be the only one.
      const withFees = needed + 100_000;
      const held = await connection.getBalance(owner, "confirmed");
      if (held < withFees) {
        // `finally` already clears `shielding` and `step`; repeating them here
        // would be two places to keep in step for no gain.
        setError(
          t("pay.pool.errNotEnoughSol")
            .replace("{held}", (held / 1e9).toFixed(4))
            .replace("{needed}", (withFees / 1e9).toFixed(4))
            .replace("{address}", owner.toBase58()),
        );
        return;
      }

      /**
       * \u{1F3AF} THE SAME BUTTON, AND THE NOTE THAT COMES BACK IS NOT THE ONE THIS
       * MONEY CREATED.
       *
       * MEASURED 2026-08-31: a subscription spent leaf 93, deposited by the same
       * person thirty minutes earlier, while the treasury's leaf 21 sat
       * untouched. Every probe that looks at the NOTE passed; none of them looks
       * at whose it is. So the deposit and the spend were the same object, and
       * anything that ever rejoins them rejoins the buyer to their own payment.
       *
       * When this deployment has stock, the deposit now funds a leaf the
       * TREASURY owns and the buyer is handed a different, older one. The
       * maturity gate guarantees it is different: it refuses to issue a leaf
       * deposited moments ago, which on this path is the mixing itself.
       *
       * \u26d4 STOCK IS CHECKED BEFORE THE MONEY MOVES. A contribution against an
       * empty inventory leaves the buyer having funded a leaf and holding
       * nothing, which is strictly worse than the old behaviour.
       *
       * \u26d4 AND NOT IN TREASURY MODE. That path deposits FOR the treasury and
       * must keep depositing notes the treasury owns and can derive; routing it
       * here would have the treasury contributing to itself and drawing its own
       * stock down.
       */
      /**
       * ⛔ FINISH WHAT WAS ALREADY PAID FOR, BEFORE TAKING ANOTHER PAYMENT.
       *
       * MEASURED 2026-08-31, on real money: a worker timeout after the till was
       * paid left a claim owed and nothing recording it, so the next click paid
       * 1.013 SOL a second time. `resumeContribution` never pays — it confirms
       * and collects — and returns null when nothing is outstanding, so this
       * falls through to a fresh contribution on the ordinary path.
       */
      /**
       * ⛔ FAILS SOFT, AND THAT IS DELIBERATE. A resume that throws would
       * BLOCK an ordinary shield on a stale local record — measured 2026-08-31,
       * a record pointing at a leaf the treasury could not confirm stopped the
       * buyer from shielding at all. What is owed stays owed: the record is only
       * cleared once a note is in hand, so a failed resume loses nothing and the
       * next attempt tries again.
       */
      const resumed = await resumeContribution({
        meta,
        owner,
        // Confirm and the fallback both need the wallet to sign the claim
        // challenge; a record that already holds its claim code needs nothing.
        signMessage: signMessage ?? undefined,
        onProgress: setStep,
      }).catch(
        (e) => {
          // ⛔ EXCEPT A WORKER THAT CANNOT READ THE RECORD. The record is sealed
          // (DEV-1), so an older worker left open across a deploy cannot say
          // whether a payment is owed, and "continue with a fresh contribution"
          // could pay twice. Its message says reload; nothing is lost
          // (`PoolPanel.test.tsx`, "a resume the worker cannot read stops the
          // shield and pays nothing").
          if (e instanceof StaleWorkerError) throw e;
          // The error CLASS only: a resume's message can carry the payment
          // signature and the leaf it was owed (`PoolPanel.test.tsx`, "a failed
          // resume logs the error class, never its message").
          console.warn(
            '[pool] resume failed, continuing with a fresh contribution:',
            e instanceof Error ? e.name : typeof e,
          );
          return null;
        },
      );
      if (resumed) {
        // A resumed contribution is a contribution: an ISSUED note, held on
        // this device only, whose issuer disclosure the resume returns
        // (`IssuedNoteOutcome.disclosure`, "Render it"). Since close-v1 the
        // resume also returns the claim code it redeemed (contract C1), so the
        // card hands it over as the contribution card does. Read defensively:
        // a worker built before C1 simply has no code, and the card then
        // carries the warning without one.
        const resumedCode =
          "claimCode" in resumed && typeof resumed.claimCode === "string" && resumed.claimCode
            ? resumed.claimCode
            : undefined;
        setContributed({ disclosure: resumed.disclosure, claimCode: resumedCode });
        setResult({
          txSig: '',
          commitment: resumed.note.commitment,
          leafIndex: resumed.leafIndex,
          tag: resumed.note.tag,
          denomination,
          encryptedNote: '',
          fundedLamports: 0,
          fundedBy: 'funder',
          walletPaidLamports: null,
        } as ShieldOutcome);
        void rescan();
        return;
      }

      /**
       * [READY-1] NO OWN DEPOSIT, AND NO PAYMENT AGAINST STOCK THAT CANNOT BE
       * HANDED OVER, WITHOUT THE BUYER CHOOSING.
       *
       * A null answer used to fall through to `shieldToPool` below: the note
       * the buyer's own payment creates, which the amount and the timing tie to
       * their wallet, delivered as if it were the older note. And `issuableNow`
       * false (every note in stock too young, or sold) was paid for anyway.
       * Both stop here on the question; Continue is the path below, unchanged.
       * Pinned by `__tests__/components/PoolPanel.test.tsx` "READY-1"
       * ("issuableNow false with no choice: nothing is paid", "no answer from
       * the deployment: no own deposit without a choice").
       */
      const stock = treasuryMode || choice ? null : await fetchIssuableNote();
      if (!treasuryMode && !choice && (!stock || stock.issuableNow === false)) {
        setReadinessAsk(stock ? "notYet" : "unknown");
        return;
      }
      if (!treasuryMode && choice !== "own") {
        // BEFORE the till is paid. Confirm now requires the wallet's signature
        // over the claim challenge, and so does the fallback for a deposit
        // that never lands; a session that cannot sign a message would pay
        // and then be unable to collect.
        if (!signMessage) {
          setError(
            t("pay.pool.errNoSignerDeposit"),
          );
          return;
        }
        const gave = await contributeToPool({
          meta,
          token: "SOL",
          denomination,
          owner,
          connection,
          signOne,
          signMessage,
          onProgress: setStep,
        });
        const got = await requestIssuedNote({
          meta,
          walletPubkey: owner.toBase58(),
          token: "SOL",
          denomination,
          claimCode: gave.claimCode,
          onProgress: setStep,
        });
        // The note is in hand: the record that said one was owed has done its
        // job. Left in place, the next Shield click would present the spent
        // claim again through `resumeContribution` and be refused (409).
        // The record goes, and with it this device's copy of the claim code:
        // the card hands the code to the buyer instead (`IssuedNoteOnlyCopy`),
        // because the note it bought is not derivable from their seed.
        clearContribution(gave.pendingId);
        setContributed({ disclosure: got.disclosure, claimCode: gave.claimCode });
        setResult({
          txSig: gave.txSig,
          // The note the buyer HOLDS, which is the issued note — never the one
          // they funded. See the note on `contributed`.
          commitment: got.note.commitment,
          leafIndex: got.leafIndex,
          tag: got.note.tag,
          denomination,
          encryptedNote: '',
          fundedLamports: 0,
          fundedBy: gave.fundedBy,
          walletPaidLamports: null,
        } as ShieldOutcome);
        void rescan();
        return;
      }

      // [close-v1 F56] The relayed own deposit needs the wallet's message
      // signer: `/api/relay-to-buyer` moves the float only on the payer's proof
      // over the claim challenge, and `shieldToPool` refuses without it BEFORE
      // the wallet pays. Checked here too, so the refusal is the panel's own
      // sentence rather than a raw error. Treasury mode deposits in public and
      // needs no relay proof.
      if (!treasuryMode && !signMessage) {
        setError(t("pay.pool.errNoSignerDeposit"));
        return;
      }
      const outcome = await shieldToPool({
        meta,
        token: "SOL",
        denomination,
        owner,
        connection,
        signOne,
        // Pinned by `__tests__/components/PoolPanel.test.tsx` "[close-v1 F56]".
        signMessage: signMessage ?? undefined,
        onProgress: setStep,
        // ⛔ ONLY IN TREASURY MODE, AND ONLY BECAUSE THIS DEPOSIT IS SUPPOSED
        // TO BE NAMED.
        //
        // An ordinary buyer deposits through the relay or not at all: paying
        // the ephemeral directly puts their wallet one hop from the deposit,
        // and the deposit is one hop from every subscription that spends the
        // note. That refusal stays.
        //
        // 🚨 BUT IT WAS AIMED AT BUYERS AND IT HIT THE TREASURY. Stocking
        // pre-deposited inventory is the ONLY thing that makes a purchase
        // unlinkable, and the treasury doing it in public is the arrangement
        // being demonstrated, not a leak — the treasury is named so the buyer
        // is not. A deployment with no till could therefore stock nothing, and
        // an empty inventory leaves the product with no unlinkable path at all.
        //
        // `treasuryMode` is `?treasury=1` on a screen that already warns it
        // reveals a spend key, so this is an operator act and not a fallback.
        depositPublicly: treasuryMode,
      });
      await storeEncryptedNote(meta, owner.toBase58(), outcome.encryptedNote);
      setResult(outcome);
      void rescan();
    } catch (e) {
      setError(localizePoolError((e as Error).message || "Shield failed.", t));
    } finally {
      setShielding(false);
      setStep(null);
    }
  }

  // ── The relayed withdrawal ────────────────────────────────────────────
  //
  // 🚨 This is the path that closes P11, and until now it had no button: the
  // worker could route it and the UI never offered it, so the only way to reach
  // it was the test harness. A leak closed only in a harness is closed for
  // nobody.
  //
  // ⚠️ Absent config = absent button, never a broken one. There is no default
  // URL: a hardcoded relayer would send this deployment's withdrawals to a node
  // its operator never chose.
  const relayerUrl = process.env.NEXT_PUBLIC_P01_SPEND_RELAYER_URL?.trim() || null;

  async function handleUnshield(note: PoolNoteView, opts?: { relayed?: boolean }) {
    if (!signOne) {
      setError(t("pay.pool.errCannotSignTx"));
      return;
    }
    // [flow-speed X8 2026-09-23] A DIRECT withdrawal on a build with no funder
    // ticket can never be funded: FUND-1 refuses it after the prepare (walk,
    // spent set, proof), every time. Refused here instead, from the build
    // constant alone, before the payout signature, any worker request or any
    // RPC read, and with the same FUND-1 words. Nothing is recorded. The
    // relayed withdrawal funds nothing and stays open; the library check in
    // `fundEphemeralForJob` stays as the backstop for the runtime refusals
    // (drained float, KV outage, budget), which still surface after the prepare.
    const relayed = !!(opts?.relayed && relayerUrl);
    if (!relayed && !funderConfigured()) {
      setError(
        localizePoolError(
          new WalletExposureRefusedError("this deployment has no funder configured.", false).message,
          t,
        ),
      );
      return;
    }
    setError(null);
    setResult(null);
    setBusyNote(`${note.pool}:${note.leafIndex}`);
    try {
      // The payout address, NOT `owner`. Passing the connected wallet here is
      // what put it in the withdrawal transaction by name until 2026-08-04;
      // `executeUnshield` now refuses that outright, so this is the only shape
      // that works. The address is derived from a wallet signature, so it is
      // recoverable on any device, see `shieldClient.derivePoolPayoutKeypair`.
      const root = await requirePayoutRoot();
      const payout = derivePoolPayoutKeypair(root, note.pool, note.leafIndex);

      // The worker picks the blob whose commitment matches and uses its Merkle
      // path; anything that does not decrypt or match is ignored there.
      const out = await unshieldFromPool({
        meta,
        token: "SOL",
        denomination: note.denomination,
        leafIndex: note.leafIndex,
        recipient: payout.publicKey,
        owner,
        encryptedNotes: await loadEncryptedNotes(meta, owner.toBase58()),
        connection,
        signOne,
        onProgress: setStep,
        // Present = the relayer pays and signs; the buyer's wallet appears in no
        // account key of the withdrawal. Absent = today's path, untouched.
        relayerUrl: opts?.relayed ? (relayerUrl ?? undefined) : undefined,
      });
      await recordPayout(meta, ownerKey, {
        pool: note.pool,
        leafIndex: note.leafIndex,
        address: payout.publicKey.toBase58(),
        txSig: out.txSig,
        denomination: out.denomination,
        // What the payout row names this withdrawal by, instead of its leaf.
        tag: note.tag,
      });
      setWithdrawn({ ...out, payout: payout.publicKey.toBase58() });
      // Persist it: this is the only record that survives the reload, and the
      // chain walk that would otherwise settle it takes minutes.
      await recordSpentNote(meta, ownerKey, noteKey(note));
      setSpentLocally((prev) => new Set(prev).add(noteKey(note)));
      // \U0001f6a8 NO AUTOMATIC PAYOUT REFRESH, AND THAT USED TO BE HERE.
      //
      // `refreshPayouts` asks the RPC about every payout address this user
      // holds. Firing it here meant that seconds after the relayer paid address
      // R -- in a transaction that deliberately names no wallet -- this browser
      // asked the RPC provider about R. That ties the IP to the payee of the
      // withdrawal.
      //
      // ⚠️ THIS PARAGRAPH USED TO SAY the read is ONE `getMultipleAccountsInfo`
      // BATCH, and to give the batch as the second reason. It is not one any
      // more: `refreshPayouts` now asks ONE REQUEST PER ADDRESS, precisely so
      // that no single record states the grouping (see its own comment). The
      // wording is corrected here rather than deleted, because this paragraph is
      // the stated reason the automatic refresh does not come back, and leaving
      // it wrong invites someone to restore the batch on its authority. The
      // reason survives the correction: the timing alone ties the IP to R.
      //
      // Nothing is lost: `setWithdrawn` above already carries the address and
      // the amount, so the row renders from the outcome. The explicit
      // `handleShowPayouts` gesture still exists for recovering across a
      // reload, where the user has asked for it.
      void rescan();
    } catch (e) {
      setError(localizePoolError((e as Error).message || t("pay.pool.errWithdrawalFailed"), t));
    } finally {
      setBusyNote(null);
      setStep(null);
    }
  }

  /**
   * The note-in exchange: spend this note to the deployment's till on circuit
   * 7 and receive an OLDER note the treasury deposited.
   *
   * Everything that decides the property lives in `exchangeNoteForIssued`
   * (recipient = the till, `neverExposeWallet`, no relayer, the worker signs
   * the claim as the ephemeral). This handler only chooses the note and
   * renders the outcome. It costs the pool's 0.5 percent withdrawal fee and
   * nothing else from the buyer; the float fronts the proof rent.
   */
  async function handleExchange(note: PoolNoteView) {
    if (!signOne) {
      setError(t("pay.pool.errCannotSignTx"));
      return;
    }
    setError(null);
    setResult(null);
    setWithdrawn(null);
    setExchanged(null);
    setBusyNote(noteKey(note));
    try {
      const out = await exchangeNoteForIssued({
        meta,
        token: "SOL",
        denomination: note.denomination,
        leafIndex: note.leafIndex,
        pool: note.pool,
        owner,
        encryptedNotes: await loadEncryptedNotes(meta, owner.toBase58()),
        connection,
        signOne,
        onProgress: setStep,
      });
      // The given-up note is spent: it paid the till. `exchangeNoteForIssued`
      // records that in the sealed store; this is the in-memory copy so the
      // list does not wait for the pool scan.
      setSpentLocally((prev) => new Set(prev).add(noteKey(note)));
      setExchanged({
        spendSig: out.spendSig,
        denomination: note.denomination,
        issuedTag: out.issued.note.tag,
        disclosure: out.issued.disclosure,
        claimCode: out.claimCode,
      });
      void rescan();
    } catch (e) {
      // After the withdrawal landed the held note is spent whatever the
      // message says; the receipt is kept and the next Shield click resumes.
      const spendSig = (e as { spendSig?: string }).spendSig;
      if (spendSig) {
        setSpentLocally((prev) => new Set(prev).add(noteKey(note)));
      }
      // The spend leads back to the note it spent, so it never sits in the
      // sentence, whatever the lib wrote; it waits behind the reveal under the
      // line (`PoolPanel.test.tsx`, "an exchange that spent but did not collect
      // keeps the spend off the error line until asked").
      const said = localizePoolError((e as Error).message || "Exchange failed.", t);
      const message = spendSig ? said.split(spendSig).join("(signature hidden)") : said;
      setError(message);
      setErrorSpend(spendSig ? { message, sig: spendSig } : null);
    } finally {
      setBusyNote(null);
      setStep(null);
    }
  }

  /**
   * `everyNote` is set by the labelled "Check every note" button and by
   * nothing else: it reads the spend key of every held note, which tells the
   * RPC which keys are this user's. The default click leaves the choice to
   * `recoverStuckFunds`, which reads only notes with a spend attempt or spent
   * mark (RECOVER-1; `PoolPanel.test.tsx`, "the default click asks for no deep
   * check; a labelled button asks for it on every pool").
   */
  /**
   * Redeem a recovery code again (`IssuedNoteOnlyCopy`): the issuer hands the
   * same code the reply it kept, and `requestIssuedNote` opens it with the
   * address this wallet's pool seed derives for that code, then stores it
   * through the received-note path. No transaction, nothing paid.
   */
  async function handleRestore() {
    const code = restoreCode.trim();
    setRestoreOutcome(null);
    if (!RECOVERY_CODE.test(code)) {
      setRestoreOutcome({
        ok: false,
        message: t("pay.pool.restoreBadCode"),
      });
      return;
    }
    setRestoring(true);
    try {
      const got = await requestIssuedNote({
        meta,
        walletPubkey: owner.toBase58(),
        token: "SOL",
        denomination,
        claimCode: code,
        onProgress: setStep,
      });
      setRestoreCode("");
      setRestoreOutcome({ ok: true, tag: got.note.tag });
      void rescan();
    } catch (e) {
      setRestoreOutcome({
        ok: false,
        message: withoutChainIds(
          localizePoolError((e as Error).message || t("pay.pool.restoreFailed"), t),
        ),
      });
    } finally {
      setRestoring(false);
      setStep(null);
    }
  }

  async function handleRecover(everyNote: boolean) {
    setError(null);
    setRecovered(null);
    setRecovering(true);
    try {
      // EVERY pool, not the selected one. Recovery is strictly pool-scoped —
      // `recoverStuckFloat` derives its candidate ephemerals from the pool PDA —
      // and it used to be keyed on the denomination pill, which defaulted to the
      // smallest. Putting 1 SOL in front moved that default, so a user with
      // ~1 SOL of proof-buffer rent stranded in the 0.1 SOL pool clicked
      // Recover and read "nothing stranded" about a pool that was never
      // searched. Withdrawals make this reachable without ever touching the
      // selector: `handleUnshield` passes the NOTE's denomination, so a failed
      // 0.1 SOL withdrawal strands float the selector no longer points at.
      //
      // Sweeping all of them costs a few reads against pools the user has never
      // touched and removes the coupling entirely.
      //
      // ⛔ `denominations` here is `denominationsForRecovery(token)` — the FULL
      // ladder — and never `depositable`, which the picker filters down to the
      // pools still open. Closing the 0.1 SOL pool to deposits made that
      // distinction load-bearing: it is exactly the pool this bug stranded
      // money in, and it is now permanently absent from the picker's list.
      //
      // The leaf indices of every note this browser knows about, per pool. A
      // spend's ephemeral is keyed to the SPENT note's leaf, and a spend
      // advances no tree, so an old note's stranded float sits nowhere near the
      // head — outside the window recovery would otherwise search. Which of
      // them have their key read is `recoverStuckFunds`'s call (see above).
      const leavesByDenomination = new Map<number, number[]>();
      for (const n of notes) {
        const list = leavesByDenomination.get(n.denomination) ?? [];
        list.push(n.leafIndex);
        leavesByDenomination.set(n.denomination, list);
      }
      const all = await Promise.all(
        denominations.map((d) =>
          recoverStuckFunds(meta, d, owner, setStep, leavesByDenomination.get(d) ?? [], {
            everyNote,
          }),
        ),
      );
      const r = all.reduce(
        (acc, x) => ({
          keys: acc.keys + x.keys,
          lamports: acc.lamports + x.lamports,
          repaidToFunder: acc.repaidToFunder + x.repaidToFunder,
          closedBuffers: acc.closedBuffers + x.closedBuffers,
          refused: [...acc.refused, ...x.refused],
          skippedNotes: acc.skippedNotes + (x.skippedNotes ?? 0),
        }),
        {
          keys: 0,
          lamports: 0,
          repaidToFunder: 0,
          closedBuffers: 0,
          refused: [] as PoolRecoverResponse["refused"],
          skippedNotes: 0,
        },
      );
      // Say all three things separately. A single "recovered X" line would
      // report the funder's repayment as money the user got back, and would
      // report a refusal as nothing having been there — which is the reading
      // that stops someone coming back for ~1 SOL that is still theirs.
      const parts: string[] = [];
      if (r.keys === 0 && r.refused.length === 0) {
        // "Nothing stranded in any pool" only when no held note went unread
        // (`PoolPanel.test.tsx`, "a default click that left notes unchecked
        // says how many, and never says nothing is stranded anywhere").
        parts.push(t(r.skippedNotes > 0 ? "pay.pool.recoverNothingSwept" : "pay.pool.recoverNothing"));
      } else {
        if (r.lamports > 0) {
          parts.push(
            t("pay.pool.recoveredToWallet").replace(
              "{amount}",
              (r.lamports / 1e9).toFixed(4),
            ),
          );
        }
        if (r.repaidToFunder > 0) {
          parts.push(
            t("pay.pool.recoveredToFunder").replace(
              "{amount}",
              (r.repaidToFunder / 1e9).toFixed(4),
            ),
          );
        }
        if (r.closedBuffers > 0) {
          parts.push(
            t("pay.pool.closedBuffers").replace("{count}", String(r.closedBuffers)),
          );
        }
        if (r.lamports === 0 && r.repaidToFunder === 0 && r.closedBuffers === 0) {
          parts.push(t("pay.pool.recoverNothingSwept"));
        }
      }
      // The amount and the reason, never which note: the key's leaf is the
      // user's own (`PoolPanel.test.tsx`, "state 7").
      for (const ref of r.refused) {
        parts.push(
          `⚠️ ${(ref.lamports / 1e9).toFixed(4)} SOL left on a one-time key: ${ref.sentence}`,
        );
      }
      // A count, never which notes (`PoolPanel.test.tsx`, "a default click
      // that left notes unchecked says how many, …").
      if (r.skippedNotes > 0) {
        parts.push(t("pay.pool.recoverUnchecked").replace("{count}", String(r.skippedNotes)));
      }
      setRecovered(parts.join(" "));
    } catch (e) {
      setError(localizePoolError((e as Error).message || t("pay.pool.errRecovery"), t));
    } finally {
      setRecovering(false);
      setStep(null);
    }
  }

  // A note we just withdrew is spent, whatever the next scan says. `spent` is
  // resolved by looking up the nullifier PDA, and the rescan fired right after a
  // withdrawal usually beats that PDA into existence, so the note comes back
  // "unspent" and keeps a Withdraw button that can only fail, after locking ~1
  // SOL of buffer rent and minutes of upload. Trust what we did over what we
  // read; the chain scan agrees on the following pass.
  const unspent = notes.filter((n) => !n.spent && !spentLocally.has(noteKey(n)));
  // UI only, and read-only: the page's pictures go soft while a shield runs
  // and while this wallet holds an unspent note, and clear again once the last
  // one is spent (founder, 2026-09-30). It publishes two flags this panel
  // already has and nothing reads back (app/_styx/scene/noteState.ts).
  useNoteState("pool-panel", shielding, unspent.length > 0);
  // A note handed to somebody else is still spendable by this wallet, but it
  // is no longer THEIRS to plan around: it leaves the list and the balance,
  // and sits behind one link that says how many there are (2026-09-12).
  const sentNotes = unspent.filter((n) => handedOver.has(noteKey(n)));
  const held = unspent.filter((n) => !handedOver.has(noteKey(n)));
  const [showSent, setShowSent] = useState(false);
  const selectedSize = poolSizes.find((p) => p.denomination === denomination);

  // ONE source of truth for what the user holds. The balance is the sum of the
  // very list rendered below, not a second number from a different code path.
  // The screen once said "0 SOL" next to "2 unspent notes" because the balance
  // came from the chain scan while the list came from the local first paint;
  // deriving both from `unspent` makes that contradiction unrepresentable.
  const shieldedBalance = held.reduce((sum, n) => sum + n.denomination, 0);

  /**
   * What a deposit actually costs the BUYER, derived rather than remembered.
   *
   * 🚨 THIS USED TO BE `denomination * 1.003 + 1.006` AND BOTH HALVES WERE
   * WRONG AFTER 2026-08-21.
   *
   * The `+ 1.006` was a hand-kept copy of the proof-buffer rent — 0.44 SOL above
   * the measured 0.570010780 (`denominatedPool.ts`, `SHIELD_RENT_LEG_LAMPORTS`)
   * — and on a RELAYED deposit the buyer never fronts that rent at all: the
   * float does, and the float is what gets it back. Quoting it here overstated
   * the price AND promised a refund that goes to somebody else.
   *
   * `shieldToPool` relays unless `depositPublicly` is set — which only treasury
   * mode does — and the relayed path no longer falls back, so an ordinary
   * deposit from this panel is the relayed shape or it is refused. What leaves
   * the wallet on that path is one signature
   * carrying two transfers: the value to the till and the operator's 1% to the
   * fee sink. Both are derived from the pool table so a denomination change
   * cannot leave this number behind.
   */
  const costPool = findPoolV3(token, denomination);
  const valueLamports = costPool ? shieldValueLamports(costPool) : 0;
  const operatorFeeLamports = costPool
    ? Number(
        operatorFeeAtomic({
          token: costPool.token,
          denominationAtomic: costPool.denominationAtomic,
          decimals: costPool.decimals,
        }),
      )
    : 0;
  const shieldCost = ((valueLamports + operatorFeeLamports) / 1e9).toFixed(3);
  const operatorFeeSol = (operatorFeeLamports / 1e9).toFixed(3);

  /**
   * Why the selected denomination cannot take a deposit, or null.
   *
   * Read from `depositBlockFor`, the same function `handlePoolShieldPrepare`
   * refuses on — NOT a rule recomputed here. If this file grew its own copy of
   * the arithmetic, the screen and the engine could disagree, which is the
   * exact defect this round exists to remove.
   */
  const selectedPool = findPoolV3(token, denomination);
  const selectedBlock = selectedPool ? depositBlockFor(selectedPool) : null;

  /**
   * The same answer for every denomination on the ladder, computed once.
   *
   * Keyed off `denominations` — the FULL list — so a blocked pool still gets a
   * chip with its unspent count next to it. Rendering only the open ones would
   * hide the 0.1 SOL pool's 10 notes from the very screen the user checks them
   * on. The chip is disabled; the pool is not.
   */
  const blockByDenomination = new Map<number, DepositBlock>();
  for (const d of denominations) {
    const pool = findPoolV3(token, d);
    const block = pool ? depositBlockFor(pool) : null;
    if (block) blockByDenomination.set(d, block);
  }
  const blockedDenominations = denominations
    .filter((d) => blockByDenomination.has(d))
    .map((d) => ({ denomination: d, block: blockByDenomination.get(d)! }));

  // Every disabled action names its reason next to itself. `scanning` is
  // deliberately absent from all of these: the pool scan enumerates the whole
  // epoch window per note per denomination and does not finish in a time a
  // human will wait, so only the Rescan button itself may lock on it.
  /**
   * 🚨 THE PANEL IS SOL-ONLY, AND THE HEADER CAN SAY OTHERWISE.
   *
   * `PayApp` passes `token={poolToken}`, which is "USDC" whenever the selected
   * asset is USDC — but every action in this file is hardcoded to SOL:
   * `scanPool(meta, "SOL", …)`, `shieldToPool({ token: "SOL" })`,
   * `unshieldFromPool({ token: "SOL" })`, and every amount rendered here
   * divides by 1e9. So with USDC selected the panel drew the USDC pools'
   * denominations — primary 100 — while the shield button called the **100 SOL**
   * pool. A wallet holding 100 SOL would have moved 100 real SOL by clicking a
   * button reached from the USDC tab.
   *
   * Refusing is the only honest state until the whole file is token-aware: the
   * labels, the cost arithmetic and the payout display all assume 9 decimals,
   * so patching the three `token:` literals would leave a panel that moves the
   * right asset and misreports every number about it.
   *
   * Withdrawal is deliberately NOT gated — existing notes are SOL notes and
   * must stay reachable from any tab. Only creating a new one is refused.
   */
  const poolIsSolOnly = token !== "SOL";

  const shieldReason = poolIsSolOnly
    ? t("pay.pool.reasonSolOnly").replace("{token}", token)
    : // Before the wallet check, because it is a fact about the pool rather
      // than about this session: a different wallet would not help.
      selectedBlock
      ? selectedBlock.message
      : !signOne
        ? t("pay.pool.reasonCannotShield")
        : busyNote
          ? t("pay.pool.pausedWithdrawal")
          : null;
  const withdrawReason = !signOne
    ? t("pay.pool.reasonCannotWithdraw")
    : shielding
      ? t("pay.pool.pausedShield")
      : null;
  const sweepReason = shielding
    ? t("pay.pool.pausedShield")
    : busyNote
      ? t("pay.pool.pausedWithdrawal")
      : null;

  // The payout list and what follows it (the last sweep, the ids behind their reveal, the error), shared by the
  // classic panel and the tools rows.
  const payoutRows = (
        <>
          {sweepReason && <p className="mb-2 text-xs text-p01-text-dim">{sweepReason}</p>}
          {/* There was a "My wallet" button here that prefilled the
              connected address in one click. It is gone on purpose.

              The withdrawal's recipient is a cleartext 32-byte instruction
              argument, so a stranger reads this payout address straight out
              of the spend and then reads its next transaction. Sweeping
              home is therefore the single action that undoes the whole
              payout-address mechanism, in three RPC calls, on the same
              transaction the rest of this effort is trying to detach from
              the user. Offering it as the one-click option made the worst
              destination the easiest one — that is not a default, it is a
              recommendation.

              It is still allowed: typing the address works, and `handleSweep`
              asks for one explicit confirmation first. What is removed is
              doing it by momentum. */}
          <div className="mb-2">
            <input
              value={sweepTo}
              onChange={(e) => {
                setSweepTo(e.target.value);
                // Editing the field withdraws the confirmation. Otherwise a
                // user could confirm sending home, change their mind, type a
                // different address, and the next press would still be armed.
                setSweepHomeArmed(null);
              }}
              placeholder={t("pay.pool.sweepPlaceholder")}
              spellCheck={false}
              className="w-full rounded-lg border border-p01-border bg-p01-void px-3 py-2 font-mono text-xs text-p01-text placeholder:text-p01-text-dim"
            />
          </div>
          <ul className="space-y-2">
            {payouts.map((p) => (
              <li
                key={p.address}
                className="card flex items-center justify-between gap-3 p-3"
              >
                <div className="min-w-0">
                  <p className="font-mono text-sm text-p01-text">
                    {Number((p.lamports / 1e9).toFixed(6))} SOL
                  </p>
                  <p className="text-xs text-p01-text-muted">{t("pay.pool.payoutRowWaiting")}</p>
                  {/* By its tag only: the address is the withdrawal's
                      recipient in the clear, so it waits behind the reveal
                      under the list (PoolPanel.test.tsx, "keeps each payout
                      address off the rows until asked"). */}
                  <p className="flex min-w-0 items-center gap-2 truncate font-mono text-xs text-p01-text-dim">
                    <NoteTag tag={p.tag} />
                  </p>
                </div>
                <button
                  onClick={() => handleSweep(p)}
                  disabled={!!sweeping || !!busyNote || shielding}
                  title={sweepReason ?? undefined}
                  className="btn-secondary inline-flex items-center gap-2 px-4 py-2 text-xs disabled:opacity-50"
                >
                  {sweeping === p.address ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Download className="h-3.5 w-3.5" />
                  )}
                  {t("pay.pool.sweepButton")}
                </button>
              </li>
            ))}
          </ul>
        </>
  );
  const payoutAfter = (
    <>
      {swept && <p className="mt-2 text-xs text-p01-cyan">{swept.text}</p>}
      {/* The payout addresses and the last sweep's transaction, one click
          away. Keyed on what it lists, so a new list or a new sweep starts
          closed. */}
      {(payouts.length > 0 || swept) && (
        <ChainIdsReveal
          key={[...payouts.map((p) => p.address), swept?.txSig ?? ""].join(",")}
          className="mt-2"
        >
          <ul className="space-y-1 font-mono text-xs text-p01-text-dim">
            {payouts.map((p) => (
              <li key={p.address} className="flex min-w-0 items-center gap-2">
                <NoteTag tag={p.tag} />
                <span className="truncate">{truncate(p.address, 6, 6)}</span>
              </li>
            ))}
            {swept && <li>{t("pay.pool.idSweep")} {truncate(swept.txSig, 8, 6)}</li>}
          </ul>
        </ChainIdsReveal>
      )}
      {sweepError && <p className="mt-2 text-xs text-p01-red">{sweepError}</p>}
    </>
  );
  // The old-note tools, written once: the classic panel shows them in its columns, and with the v2 switch on
  // (founder 2026-10-04 point 21) /app shows only them, inside its Advanced section (`tools`).
  const recoverTools = (
    <>
      <div className="flex items-center justify-between gap-3 text-xs">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {/* An arrow, never `onClick={handleRecover}`: the event would
              arrive as `everyNote` (`PoolPanel.test.tsx`, "the default
              click asks for no deep check; …"). */}
          <button
            onClick={() => void handleRecover(false)}
            disabled={recovering || shielding || !!busyNote}
            className="text-p01-text-muted underline-offset-2 hover:text-p01-cyan hover:underline disabled:opacity-50"
          >
            {recovering
              ? t("pay.pool.recoverChecking")
              : t("pay.pool.recoverButton")}
          </button>
          <button
            onClick={() => void handleRecover(true)}
            disabled={recovering || shielding || !!busyNote}
            className="text-p01-text-dim underline-offset-2 hover:text-p01-cyan hover:underline disabled:opacity-50"
          >
            {t("pay.pool.recoverEveryNote")}
          </button>
        </div>
        {recovered ? (
          <span className="text-p01-cyan">{recovered}</span>
        ) : shielding || busyNote ? (
          <span className="text-p01-text-dim">{t("pay.pool.pausedMove")}</span>
        ) : null}
      </div>
      {recovering && step && (
        <p className="text-center text-xs text-p01-text-dim">{step}</p>
      )}
      {/* "Restore the note": the recovery code an issued note's card hands
          over (`IssuedNoteOnlyCopy`), typed back in. The issuer replays the
          reply it kept for that code, and only this wallet's pool seed opens
          it. Nothing is paid. */}
      <form
        className="space-y-1 text-xs"
        onSubmit={(e) => {
          e.preventDefault();
          void handleRestore();
        }}
      >
        <label htmlFor="p01-recovery-code" className="block text-p01-text-muted">
          {t("pay.pool.recoveryCodeLabel")}
        </label>
        <div className="flex gap-2">
          <input
            id="p01-recovery-code"
            value={restoreCode}
            onChange={(e) => setRestoreCode(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            className="min-w-0 flex-1 rounded border border-p01-border bg-transparent px-2 py-1 font-mono text-xs text-p01-text"
          />
          <button
            type="submit"
            disabled={restoring || shielding || !!busyNote}
            className="btn-secondary px-3 py-1 text-xs disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t("pay.pool.restoreButton")}
          </button>
        </div>
        {restoreOutcome ? (
          restoreOutcome.ok ? (
            <p className="flex items-center gap-2 text-p01-cyan">
              {t("pay.pool.restoredNote")} <NoteTag tag={restoreOutcome.tag} />
            </p>
          ) : (
            <p className="text-p01-red">{restoreOutcome.message}</p>
          )
        ) : null}
        {restoring && step && <p className="text-p01-text-dim">{step}</p>}
      </form>
    </>
  );
  const payoutTools = (
    <>
      {/* Payout addresses.
          Deliberately its own section rather than a line on the withdrawal
          receipt: the funds sit here until the user moves them, and a balance
          the user cannot see is a balance they have lost. Two independent
          ways to find these addresses are unioned in `refreshPayouts`, the
          local record and re-derivation from the note list, so neither a
          cleared browser nor a pruning RPC hides one. */}
      <div>
        <div className="mb-2 flex items-center justify-between gap-3">
          <p className="font-display text-sm text-p01-text">
            {t("pay.pool.withdrawnWaiting")}
          </p>
          {/* Arrows, never `onClick={handleShowPayouts}`: the click event
              would arrive as `everyNote` and be truthy, which is the trap
              the RECOVER-1 buttons carry the same note about. */}
          <button
            onClick={() => void handleShowPayouts(false)}
            disabled={!!sweeping || !!busyNote}
            title={
              sweeping
                ? t("pay.pool.pausedSweep")
                : busyNote
                  ? t("pay.pool.pausedWithdrawal")
                  : undefined
            }
            className="inline-flex items-center gap-1.5 text-xs text-p01-text-muted hover:text-p01-cyan disabled:opacity-50"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {t("pay.pool.checkPayouts")}
          </button>
        </div>
          <p className="mb-2 text-xs text-p01-text-muted">
            {t("pay.pool.payoutLede")}
          </p>
          <p className="mb-2 text-xs text-p01-text-dim">
            {t("pay.pool.payoutScope")}{" "}
            {/* [sweep 1, records 25 + 31] The deep check, labelled with what
                it sends, exactly as RECOVER-1's "Check every note" is. It is
                the only path that re-derives the payout address of a note
                still sitting in the pool. */}
            <button
              onClick={() => void handleShowPayouts(true)}
              disabled={!!sweeping || !!busyNote}
              className="text-p01-text-dim underline underline-offset-2 hover:text-p01-cyan disabled:opacity-50"
            >
              {t("pay.pool.checkPayoutsEveryNote")}
            </button>
          </p>

        {payouts.length === 0 ? (
          <p className="text-xs text-p01-text-dim">
            {t("pay.pool.payoutEmpty")}
          </p>
        ) : (
          payoutRows
        )}
        {payoutAfter}
      </div>
    </>
  );

  if (tools) {
    const toolBusy = recovering || shielding || !!busyNote;
    const payoutBusy = !!sweeping || !!busyNote;
    return (
      <div className="styx-tool-list" data-tools="old-notes">
        <div className="styx-tool-row">
          <div className="min-w-0">
            <p className="styx-tool-title">{t("v2.advanced.recoverTitle")}</p>
            {recovered ? (
              <p className="styx-tool-note text-p01-cyan">{recovered}</p>
            ) : recovering && step ? (
              <p className="styx-tool-note">{step}</p>
            ) : null}
          </div>
          {/* Arrows, never `onClick={handleRecover}`: the event would arrive as `everyNote`. */}
          <button type="button" className="styx-tool-btn" onClick={() => void handleRecover(false)} disabled={toolBusy}>
            {recovering ? t("v2.advanced.working") : t("v2.advanced.recover")}
          </button>
        </div>
        <div className="styx-tool-row">
          <div className="min-w-0">
            <p className="styx-tool-title">{t("v2.advanced.checkAllTitle")}</p>
            <p className="styx-tool-note">{t("v2.advanced.checkAllNote")}</p>
          </div>
          <button type="button" className="styx-tool-btn" onClick={() => void handleRecover(true)} disabled={toolBusy}>
            {t("v2.advanced.check")}
          </button>
        </div>
        <form
          className="styx-tool-row"
          onSubmit={(e) => {
            e.preventDefault();
            void handleRestore();
          }}
        >
          <div className="min-w-0 flex-1">
            <label htmlFor="p01-recovery-code" className="styx-tool-title">
              {t("v2.advanced.restoreTitle")}
            </label>
            <input
              id="p01-recovery-code"
              value={restoreCode}
              onChange={(e) => setRestoreCode(e.target.value)}
              placeholder={t("pay.pool.recoveryCodeLabel")}
              autoComplete="off"
              spellCheck={false}
              className="styx-tool-input"
            />
            {restoreOutcome ? (
              restoreOutcome.ok ? (
                <p className="styx-tool-note flex items-center gap-2 text-p01-cyan">
                  {t("pay.pool.restoredNote")} <NoteTag tag={restoreOutcome.tag} />
                </p>
              ) : (
                <p className="styx-tool-note text-p01-red">{restoreOutcome.message}</p>
              )
            ) : restoring && step ? (
              <p className="styx-tool-note">{step}</p>
            ) : null}
          </div>
          <button type="submit" className="styx-tool-btn" disabled={restoring || shielding || !!busyNote}>
            {t("v2.advanced.restore")}
          </button>
        </form>
        <div className="styx-tool-row">
          <div className="min-w-0">
            <p className="styx-tool-title">{t("v2.advanced.payoutsTitle")}</p>
            <p className="styx-tool-note">{t("v2.advanced.payouts")}</p>
          </div>
          <button type="button" className="styx-tool-btn" onClick={() => void handleShowPayouts(false)} disabled={payoutBusy}>
            {t("v2.advanced.check")}
          </button>
        </div>
        <div className="styx-tool-row">
          <div className="min-w-0">
            <p className="styx-tool-title">{t("v2.advanced.payoutsAllTitle")}</p>
            <p className="styx-tool-note">{t("v2.advanced.payoutsAllNote")}</p>
          </div>
          <button type="button" className="styx-tool-btn" onClick={() => void handleShowPayouts(true)} disabled={payoutBusy}>
            {t("v2.advanced.check")}
          </button>
        </div>
        {payouts.length > 0 && <div className="pt-3">{payoutRows}</div>}
        {payoutAfter}
        {error && <p className="pt-2 text-sm text-p01-red">{error}</p>}
      </div>
    );
  }

  return (
    // Two columns from lg so the action never sinks below the fold on a 1080p
    // screen: the doing on the left, in the wider track, and the context on
    // the right. Below lg everything stacks in one column, action first. The
    // minmax(0,...) tracks keep long mono strings from ever forcing a
    // horizontal scroll; overflow inside a row truncates instead.
    <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,420px)] lg:items-start">
      {/* Progress spans BOTH columns while an operation runs. During those
          minutes the user does nothing else, so the screen is honestly in one
          state and the one thing that moves gets the full width: room for the
          step list, and visible whichever column the click came from. Both
          flows report through the same worker `step` string; only one runs at
          a time, so each bar keys off its own running flag. The wrappers are
          conditional so an idle bar leaves no empty grid cell behind. */}
      {shielding && (
        <div className="min-w-0 lg:col-span-2">
          <FlowProgress
            phases={SHIELD_PHASES}
            step={step}
            running={shielding}
            note={t("pay.pool.shieldFlowNote").replace("{cost}", String(shieldCost))}
          />
        </div>
      )}
      {busyNote && (
        <div className="min-w-0 lg:col-span-2">
          <FlowProgress
            phases={WITHDRAW_PHASES}
            step={step}
            running={!!busyNote}
            note={t("pay.pool.floatNote")}
          />
        </div>
      )}

      {/* ── Action column: what you came here to do ───────────────────────── */}
      <div className="min-w-0 space-y-5">
        {/* v2 switch ON (founder 2026-10-04): a free amount top-up where the pills offered 1 SOL. OFF: unchanged. */}
        {isStyxV2() ? (
          <FreeAmountTopUp onBusyChange={onBusyChange} />
        ) : (
        <>
        {/* Denomination */}
        <div>
          {/* "Denomination" is the protocol's word for it. What the control
              does is pick how much goes in, and every option is a fixed size —
              which the note under the picker already explains. */}
          <label className="mb-1.5 block text-xs uppercase tracking-wider text-p01-text-muted">
            {t("pay.pool.howMuch")}
          </label>
          {/* PRIMARY denomination in front, the rest one click behind it.
              WAS "nothing is disabled" until 2026-08-20, and that is no longer
              true — the comment is updated rather than left standing, because a
              comment that describes a property the code lost is worse than none.

              What changed: a denomination whose deposit cannot land is now
              disabled and says so. Two independent reasons, both read from
              `depositBlockFor`, the same function the worker refuses on:
                • 10/100/500/1000 SOL need more pre-funding than the relay will
                  serve, so those deposits took the money and landed nothing —
                  100% of the time, measured from the route's own constants.
                • 0.1 SOL is closed by policy so deposits concentrate in one
                  anonymity set instead of splitting six ways.

              What did NOT change, and must not: every pool keeps its place in
              the note list, the scan, recovery and the Withdraw button. The
              0.1 SOL pool held 10 unspent notes (1.0 SOL) on 2026-08-20. The
              entrance is shut; the exit is untouched. */}
          <div className="flex flex-wrap gap-2">
            {denominations
              // `===` on the primary alone, NOT `|| d === denomination`: the
              // fold below keeps every non-primary, so including the selection
              // here rendered a selected non-primary TWICE, both highlighted,
              // one with an occupancy count and one without. <details> is
              // uncontrolled, so both were on screen at once.
              .filter((d) => d === primaryDenomination)
              .map((d) => (
                <button
                  key={d}
                  onClick={() => setDenomination(d)}
                  disabled={shielding || !!blockByDenomination.get(d)}
                  title={
                    blockByDenomination.get(d)?.message ??
                    (shielding ? t("pay.pool.lockedWhileShielding") : undefined)
                  }
                  data-selected={d === denomination ? "true" : undefined}
                  className={
                    d === denomination
                      ? "styx-app-size rounded-lg border border-p01-cyan bg-p01-cyan/10 px-4 py-2 font-mono text-sm text-p01-cyan"
                      : "styx-app-size rounded-lg border border-p01-border bg-p01-void px-4 py-2 font-mono text-sm text-p01-text-muted hover:text-p01-text disabled:opacity-50"
                  }
                >
                  {d} SOL
                </button>
              ))}
          </div>
          <details className="mt-2">
            <summary className="cursor-pointer text-xs text-p01-text-dim marker:text-p01-text-dim">
              {t("pay.pool.otherSizes")}
              {blockedDenominations.length > 0 &&
                t("pay.pool.closedToDeposits").replace(
                  "{count}",
                  String(blockedDenominations.length),
                )}
            </summary>
            <div className="mt-2 flex flex-wrap gap-2">
              {denominations
                .filter((d) => d !== primaryDenomination)
                .map((d) => {
                  const size = poolSizes.find((p) => p.denomination === d);
                  const block = blockByDenomination.get(d);
                  return (
                    <button
                      key={d}
                      onClick={() => setDenomination(d)}
                      disabled={shielding || !!block}
                      title={
                        block?.message ??
                        (shielding ? t("pay.pool.lockedWhileShielding") : undefined)
                      }
                      data-selected={d === denomination ? "true" : undefined}
                      className={
                        d === denomination
                          ? "styx-app-size rounded-lg border border-p01-cyan bg-p01-cyan/10 px-3 py-1.5 font-mono text-xs text-p01-cyan"
                          : "styx-app-size rounded-lg border border-p01-border bg-p01-void px-3 py-1.5 font-mono text-xs text-p01-text-muted hover:text-p01-text disabled:opacity-50"
                      }
                    >
                      {d} SOL
                      <span className="ml-1.5 text-p01-text-dim">
                        {size ? `· ${size.unspentNotes}` : "· ?"}
                      </span>
                      {block && (
                        <span className="ml-1.5 text-p01-yellow">
                          {block.reason === "over-relay-cap"
                            ? t("pay.pool.overCap")
                            : t("pay.pool.closed")}
                        </span>
                      )}
                    </button>
                  );
                })}
            </div>
            {/* The WHY, in the pool's own words. One line per blocked
                denomination rather than one summary sentence: the two reasons
                are different facts and collapsing them would make the closure
                sound like the arithmetic, or the arithmetic sound like a
                setting someone could turn off. */}
            {blockedDenominations.length > 0 && (
              <ul className="mt-2 space-y-1">
                {blockedDenominations.map(({ denomination: d, block }) => (
                  <li key={d} className="text-xs text-p01-text-dim">
                    {block.message}
                  </li>
                ))}
              </ul>
            )}
          </details>
          {/* THE NUMBER HERE IS THE UNSPENT COUNT, NEVER THE LEAF COUNT.
              `totalNotes` counts every note ever inserted, including every one
              already withdrawn, and a withdrawn note hides nobody. Measured on
              devnet 2026-08-12: the 0.1 SOL pool held 34 leaves and 8 unspent
              notes, the 1 SOL pool 25 and 6. The old sentence quoted the leaf
              count, overstating the set by more than 4x — which is exactly the
              class of sentence the founder ruling forbids. */}
          <p className="mt-2 text-xs text-p01-text-muted">
            {selectedSize
              ? t("pay.pool.inPool")
                  .replace("{unspent}", String(selectedSize.unspentNotes))
                  .replaceAll("{plural}", selectedSize.unspentNotes === 1 ? "" : "s")
                  .replace("{total}", String(selectedSize.totalNotes))
              : t("pay.pool.setSize")}
          </p>
          {selectedSize && selectedSize.unspentNotes <= 1 && (
            <p className="mt-1 text-xs text-p01-yellow">
              {t("pay.pool.thinSet").replace(
                "{count}",
                selectedSize.unspentNotes === 0
                  ? t("pay.pool.thinSetNone")
                  : t("pay.pool.thinSetOne"),
              )}
            </p>
          )}
          {selectedSize && selectedSize.discoverableNotes < selectedSize.totalNotes && (
            <p className="mt-1 text-xs text-p01-text-dim">
              {t("pay.pool.historyGap").replace(
                "{count}",
                String(selectedSize.discoverableNotes),
              )}
            </p>
          )}
        </div>

        {/* Cost, not privacy. Kept out of the disclosure box so nothing reads
            as a fifth thing the pool hides. Plain sentence in front, the
            precise breakdown (rent, per-step fees) one click behind it. */}
        <details className="text-xs text-p01-text-muted">
          <summary className="cursor-pointer marker:text-p01-text-dim">
            {t("pay.pool.costSummary")
              .replace("{denomination}", String(denomination))
              .replace("{cost}", String(shieldCost))}
          </summary>
          <p className="mt-1.5 pl-4 text-p01-text-dim">
            {t("pay.pool.costBreakdown")
              .replace("{denomination}", String(denomination))
              .replace("{operatorFee}", String(operatorFeeSol))}
          </p>
        </details>

        {/* Operator-only, and only on explicit intent: `?treasury=1`.
            Not a permission check — anyone can add a query parameter — but it
            means this can never appear in front of an ordinary user by
            accident, which is the failure that actually happens. The value it
            reveals is the one the whole worker boundary exists to keep inside
            the worker, so it must never be one render away from a normal
            session. */}
        {treasuryMode && (
          <div ref={seedBoxRef} className="space-y-2 rounded-lg border border-p01-red/50 p-3">
            <p className="text-xs text-p01-red">
              <strong>{t("pay.pool.treasuryLead")}</strong>
              {t("pay.pool.treasuryBody")}
            </p>
            <button
              type="button"
              onClick={async () => {
                setSeedError(null);
                try {
                  const res = await exportPoolSeed(meta);
                  // The export is a worker round trip. If the tab was hidden
                  // while it ran, the value is dropped here, before a render
                  // can carry it into a DOM nobody is looking at.
                  if (seedBoxHidden()) return;
                  setSeedHex(res.seedHex);
                  setSeedLegacy(res.hasLegacySeed);
                } catch (e) {
                  setSeedError((e as Error).message || t("pay.pool.errSeedExport"));
                }
              }}
              className="btn-secondary px-4 py-2 text-xs"
            >
              {t("pay.pool.treasuryButton")}
            </button>
            {seedHex && (
              <>
                <p className="break-all rounded-lg border border-p01-border bg-p01-void p-2 font-mono text-[11px] text-p01-text">
                  {seedHex}
                </p>
                {/* The generic "Hide" the license-key reveal already uses
                    (SubscriptionsPanel), in both locales. */}
                <button
                  type="button"
                  onClick={clearSeed}
                  className="block text-xs text-p01-text-muted underline hover:text-p01-cyan"
                >
                  {t("pay.subs.keyHide")}
                </button>
                {seedLegacy && (
                  <p className="text-xs text-p01-yellow">
                    ⚠️ This wallet also has a legacy seed: notes shielded before it adopted a
                    passphrase derive from that one and will NOT be issuable with this value. The
                    issuance route refuses them on its on-chain check, which is the right failure
                    but an opaque one — issue only notes shielded under the active derivation.
                  </p>
                )}
              </>
            )}
            {seedError && <p className="text-xs text-p01-red">{seedError}</p>}
          </div>
        )}

        {error && (
          <p className="flex items-start gap-1.5 text-sm text-p01-red">
            <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" /> {error}
          </p>
        )}
        {/* An exchange that spent and did not collect: its spend, for support,
            behind a click (see `errorSpend`). */}
        {error && errorSpend && errorSpend.message === error && (
          <ChainIdsReveal key={errorSpend.sig}>
            <a
              href={`https://explorer.solana.com/tx/${errorSpend.sig}?cluster=devnet`}
              target="_blank"
              rel="noreferrer"
              className="inline-block font-mono text-xs text-p01-cyan hover:underline"
            >
              {truncate(errorSpend.sig, 10, 8)} ↗
            </a>
          </ChainIdsReveal>
        )}

        {/* `selectedBlock` is the belt to the picker's braces: the chips for
            blocked denominations are already disabled, so it only bites when
            the fallback selection is itself blocked (USDC, where every pool
            is). The engine refuses either way — this just stops the click. */}
        <button
          type="button"
          onClick={() => void handleShield()}
          disabled={shielding || !!busyNote || !signOne || poolIsSolOnly || !!selectedBlock}
          className="btn-primary flex w-full items-center justify-center gap-2 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {shielding ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" /> {t("pay.pool.shielding")}
            </>
          ) : (
            <>{t("pay.pool.shieldButton").replace("{denomination}", String(denomination))}</>
          )}
        </button>
        {/* [READY-1] The question the click stopped on. Continue, offered only
            when the deployment answered, is today's path; the other button is
            the only way to an own deposit and says what it is. No wait time:
            the readiness answer carries none (`PoolPanel.test.tsx` "READY-1"). */}
        {readinessAsk && !shielding && (
          <div className="space-y-2 rounded-lg border border-p01-yellow/50 p-3">
            <p className="text-xs text-p01-text-muted">
              <strong className="text-p01-text">
                {t(readinessAsk === "notYet" ? "pay.pool.readyNotYetLead" : "pay.pool.readyUnknownLead")}
              </strong>
              {t(readinessAsk === "notYet" ? "pay.pool.readyNotYetBody" : "pay.pool.readyUnknownBody")}
            </p>
            <div className="flex flex-wrap gap-2">
              {readinessAsk === "notYet" && (
                <button
                  type="button"
                  onClick={() => void handleShield("continue")}
                  disabled={!!busyNote || !signOne || poolIsSolOnly || !!selectedBlock}
                  className="btn-primary px-4 py-2 text-xs disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {t("pay.pool.readyContinue")}
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleShield("own")}
                disabled={!!busyNote || !signOne || poolIsSolOnly || !!selectedBlock}
                className="btn-secondary px-4 py-2 text-xs disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t("pay.pool.readyOwnDeposit")}
              </button>
            </div>
          </div>
        )}
        {/* [sweep 1, record 34] The stop a Deposit click lands on in treasury
            mode. Red, because what it confirms is a deposit that names the
            wallet on chain and skips the swap. See `treasuryAsk`. */}
        {treasuryAsk && !shielding && (
          <div className="space-y-2 rounded-lg border border-p01-red/50 p-3">
            <p className="text-xs text-p01-text-muted">
              <strong className="text-p01-red">{t("pay.pool.treasuryDepositLead")}</strong>
              {t("pay.pool.treasuryDepositBody")}
            </p>
            <button
              type="button"
              onClick={() => void handleShield("treasuryPublic")}
              disabled={!!busyNote || !signOne || poolIsSolOnly || !!selectedBlock}
              className="btn-secondary px-4 py-2 text-xs disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t("pay.pool.treasuryDepositConfirm")}
            </button>
          </div>
        )}
        {shieldReason && !shielding && (
          <p className="text-center text-xs text-p01-text-dim">{shieldReason}</p>
        )}

        {result && !shielding && (
          <div className="space-y-2">
            <SuccessBurst
              label={t("pay.pool.shieldedLabel").replace(
                "{denomination}",
                String(result.denomination),
              )}
            />
            <div className="card p-4">
              <p className="font-display text-sm text-p01-text">
                {t("pay.pool.inPoolTitle").replace(
                  "{denomination}",
                  String(result.denomination),
                )}
              </p>
              <p className="mt-1 text-xs text-p01-text-muted">
                {t("pay.pool.inPoolBody")}
              </p>
              {/* The note by its tag. Its leaf and commitment were here, and the
                  deposit published both (PoolPanel.test.tsx, "state 2-4"). */}
              <p className="mt-1">
                <NoteTag tag={result.tag} />
              </p>
              {contributed && (
                <p className="mt-2 text-xs text-p01-text-muted">
                  {t("pay.pool.contributedNote")}
                </p>
              )}
              {/* The issuer's custody and linkability disclosure, as the
                  exchange card renders it. `/api/issue-note` returns it for
                  whatever screen shows the note, and this card, the default
                  Shield click's, used to store it and drop it (audit v1
                  round 1). */}
              {contributed?.disclosure ? (
                <p className="mt-2 text-xs text-p01-text-dim">{contributed.disclosure}</p>
              ) : null}
              {contributed ? (
                <IssuedNoteOnlyCopy
                  key={contributed.claimCode ?? "resumed"}
                  claimCode={contributed.claimCode}
                />
              ) : null}
              {/* Unconditional, and it mirrors SubscribePanel's funding
                  paragraph on purpose.

                  ⚠️ THIS SAID "a deposit has no funder path and cannot get one"
                  AND THAT IS FALSE SINCE 2026-08-21 — six lines above code that
                  branches on `fundedBy === 'funder'`. The reasoning was that a
                  deposit's pre-fund embeds the denomination, so a treasury
                  covering it would be buying the note. The relay answers that
                  by having the BUYER pay the till and the deployment front only
                  the rent, which is the one shape the old argument had not
                  considered. Left as a correction rather than deleted: this
                  comment is why the paragraph below is unconditional, and a
                  reader who finds only the conclusion re-derives the wrong
                  premise.

                  The hazard this paragraph exists for is not the deposit. It is
                  what happens to the READER once another screen truthfully says
                  "your wallet did not sign this": a silent deposit screen then
                  reads as the same promise. Saying nothing here is what makes
                  the honest sentence over there misleading. */}
              {/* 🚨 BRANCHED ON WHAT HAPPENED, NOT ON WHAT THIS SCREEN ASSUMES.
                  This paragraph used to say "Your wallet paid for this, in
                  public" after EVERY deposit. That was true until the relay
                  landed on 2026-08-21 and is now true only in treasury mode —
                  and it is the last screen of the main journey, sitting directly
                  above an explorer link where an ordinary buyer would look for
                  their own address and not find it. A screen that contradicts
                  the transaction it links to teaches the reader to distrust
                  both. `fundedBy` comes back from the funding decision itself,
                  so the two cannot drift again. */}
              <p className="mt-2 flex items-start gap-2 text-xs text-p01-text-muted">
                <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-p01-yellow" />
                {result.fundedBy === 'funder' ? (
                  <span>
                    <strong className="text-p01-text">
                      {t("pay.pool.depositFunderLead")}
                    </strong>
                    {t("pay.pool.depositFunderBody").replace(
                      "{amount}",
                      result.walletPaidLamports !== null
                        ? ` ${(result.walletPaidLamports / 1e9).toFixed(4)} SOL`
                        : '',
                    )}
                  </span>
                ) : (
                  <span>
                    <strong className="text-p01-text">
                      {t("pay.pool.depositWalletLead")}
                    </strong>
                    {t("pay.pool.depositWalletBody")}
                  </span>
                )}
              </p>
              {/* Empty on a resumed or fallback-claimed contribution: no
                  deposit of the buyer's landed, so there is nothing to link.
                  Not linked on a contribution either: that deposit created the
                  treasury's leaf, which becomes somebody else's note, and a
                  screenshot of this card would tie the buyer to it (UI-1,
                  PoolPanel.test.tsx "a contribution: … nor the funded deposit").
                  On an own deposit the link is the buyer's own leaf and
                  commitment, one lookup away, so it waits behind a click
                  ("an own deposit: its transaction stays off the card until
                  asked"). */}
              {result.txSig && !contributed ? (
                <ChainIdsReveal key={result.txSig} className="mt-2">
                  <a
                    href={`https://explorer.solana.com/tx/${result.txSig}?cluster=devnet`}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-block font-mono text-xs text-p01-cyan hover:underline"
                  >
                    {truncate(result.txSig, 10, 8)} ↗
                  </a>
                </ChainIdsReveal>
              ) : null}
            </div>
          </div>
        )}
        </>
        )}

        {exchanged && !busyNote && (
          <div className="space-y-2">
            <SuccessBurst
              label={t("pay.pool.exchangedBurst").replace(
                "{denomination}",
                String(exchanged.denomination),
              )}
            />
            <div className="card p-4">
              <p className="font-display text-sm text-p01-text">
                {t("pay.pool.exchangedTitle").replace(
                  "{denomination}",
                  String(exchanged.denomination),
                )}
              </p>
              {/* Role words only: the spent and the issued leaf side by side
                  were the join the exchange exists to break (UI-1,
                  PoolPanel.test.tsx "state 5"). The note now held, by its tag. */}
              <p className="mt-1 text-xs text-p01-text-muted">
                {t("pay.pool.exchangedBody")}
              </p>
              <p className="mt-1">
                <NoteTag tag={exchanged.issuedTag} />
              </p>
              <p className="mt-2 flex items-start gap-2 text-xs text-p01-text-muted">
                <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-p01-cyan" />
                <span>
                  <strong className="text-p01-text">{t("pay.pool.exchangedLead")}</strong>
                  {t("pay.pool.exchangedBody2")}
                </span>
              </p>
              <p className="mt-2 text-xs text-p01-text-dim">{exchanged.disclosure}</p>
              <IssuedNoteOnlyCopy key={exchanged.spendSig} claimCode={exchanged.claimCode} />
              {/* The spend of the note given up, behind a click
                  (PoolPanel.test.tsx, "keeps the exchange's withdrawal off the
                  card until asked"). */}
              <ChainIdsReveal key={exchanged.spendSig} className="mt-2">
                <a
                  href={`https://explorer.solana.com/tx/${exchanged.spendSig}?cluster=devnet`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-block font-mono text-xs text-p01-cyan hover:underline"
                >
                  {truncate(exchanged.spendSig, 10, 8)} ↗
                </a>
              </ChainIdsReveal>
            </div>
          </div>
        )}

        {withdrawn && !busyNote && (
          <div className="space-y-2">
            <SuccessBurst
              label={t("pay.pool.withdrawnLabel").replace(
                "{denomination}",
                String(withdrawn.denomination),
              )}
            />
            <div className="card p-4">
              <p className="font-display text-sm text-p01-text">
                {t("pay.pool.withdrewTitle").replace(
                  "{denomination}",
                  String(withdrawn.denomination),
                )}
              </p>
              <p className="mt-1 text-xs text-p01-text-muted">
                {/* ⚠️ "Only your wallet's signature reaches it" was here and it
                    is one word away from the opposite meaning. It means "only
                    you can SPEND it"; a reader takes it as "only you can SEE
                    it", which the next sentence then contradicts. Two readings,
                    one of them fatal, on a card whose whole job is to be
                    believed. Say the narrow thing narrowly. */}
                {/* The payout address is the withdrawal's recipient, in the
                    clear in its instruction data, so it names the withdrawal:
                    the sentence says what it is, and the address itself waits
                    behind the reveal below (PoolPanel.test.tsx, "the withdrawal
                    card keeps its transaction and payout address off the
                    screen until asked"). */}
                {/* The circuit that ran decides which of the two sentences is
                    true. `'v4'` and only `'v4'` earns the one that says the
                    withdrawal carries no commitment; the C1 + C3 pair
                    republishes it, and so does an outcome that reports no
                    version at all, which is why the test is positive rather
                    than `!== 'v3'`. */}
                {t(
                  withdrawn.version === "v4"
                    ? "pay.pool.withdrawnPayout"
                    : "pay.pool.withdrawnPayoutV3",
                ).replace("{address}", t("pay.pool.withdrawnPayoutHidden"))}
              </p>
              {/* Who paid. Two very different sentences, and the user is owed
                  whichever one is true — `fundedBy` is a RESULT, not a request:
                  the client asks for a funder, it may not be there, and the
                  fallback is silent on chain.

                  🚨 Neither branch may say "unlinkable". The payout address is
                  published in this withdrawal's instruction data in the clear,
                  so the funder changes who paid the FEES and nothing about who
                  can be reached from the payee — which is why the sentence
                  below points at the sweep rather than at the pre-fund. */}
              {withdrawn.fundedBy === "funder" ? (
                <p className="mt-2 flex items-start gap-2 text-xs text-p01-text-muted">
                  <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-p01-cyan" />
                  <span>
                    <strong className="text-p01-text">{t("pay.pool.withdrawFunderLead")}</strong>{' '}
                    {t("pay.pool.withdrawFunderBody")}
                  </span>
                </p>
              ) : withdrawn.fundedBy === "relayer" ? (
                /* FUND-1: the relayed path funds nothing; the relayer signs and
                   pays. Any answer that was not 'funder' used to land in the
                   wallet branch below and say the wallet had paid
                   (PoolPanel.test.tsx, "a relayed withdrawal's card says the
                   relayer paid, and never that the wallet did"). */
                <p className="mt-2 flex items-start gap-2 text-xs text-p01-text-muted">
                  <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-p01-cyan" />
                  <span>
                    <strong className="text-p01-text">{t("pay.pool.withdrawRelayerLead")}</strong>
                    {t("pay.pool.withdrawRelayerBody")}
                  </span>
                </p>
              ) : (
                <p className="mt-2 flex items-start gap-2 text-xs text-p01-text-muted">
                  <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-p01-yellow" />
                  <span>
                    <strong className="text-p01-text">
                      {t("pay.pool.withdrawWalletLead")}
                    </strong>
                    {t("pay.pool.withdrawWalletBody")}
                    {withdrawn.funderFallbackReason ? (
                      <>
                        {t("pay.pool.funderRefused")}
                        <span className="font-mono">{withdrawn.funderFallbackReason}</span>
                      </>
                    ) : null}
                  </span>
                </p>
              )}
              <ChainIdsReveal key={withdrawn.txSig} className="mt-2">
                <p className="font-mono text-xs text-p01-text-dim">
                  {t("pay.pool.idPayout")} {truncate(withdrawn.payout, 6, 6)}
                </p>
                <a
                  href={`https://explorer.solana.com/tx/${withdrawn.txSig}?cluster=devnet`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-block font-mono text-xs text-p01-cyan hover:underline"
                >
                  {truncate(withdrawn.txSig, 10, 8)} ↗
                </a>
              </ChainIdsReveal>
            </div>
          </div>
        )}

        {recoverTools}
      </div>

      {/* ── Context column: what you hold and what it reveals ─────────────── */}
      <div className="min-w-0 space-y-5">
        {/* Above everything drawn from the sealed stores (notes list, spent
            filter, handoff badges, payout history): when a skewed or restarted
            worker left them short, the column must say the right cure before
            it shows any of them — reload for skew, sign-again for a lost
            session. Skew wins when both latched: the reload lands the user on
            the signing gate anyway (the identity never persists), so its
            instruction heals both, while the reverse is not true.
            Never gates a button — standing rule, docs/PAY_UX_REWORK_PLAN.md. */}
        {(staleWorker || lostSession) && (
          <StaleWorkerNotice lostSession={lostSession && !staleWorker} />
        )}

        {/* Balance. The one place that says what you hold. */}
        <div className="card p-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Coins className="h-4 w-4 text-p01-cyan" />
              <p className="font-display text-sm text-p01-text">
                {t("pay.pool.balanceTitle")}
              </p>
            </div>
            <button
              onClick={rescan}
              disabled={scanning}
              className="inline-flex items-center gap-1.5 text-xs text-p01-text-muted hover:text-p01-cyan disabled:opacity-50"
            >
              <RefreshCw className={scanning ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"} />
              {scanning ? t("pay.pool.scanningLabel") : t("pay.pool.rescan")}
            </button>
          </div>
          <p className="mt-2 font-mono text-2xl text-p01-text">
            {Number(shieldedBalance.toFixed(4))} SOL
          </p>
          <p className="mt-1 text-xs text-p01-text-muted">
            {t("pay.pool.notesReady")
              .replace("{count}", String(held.length))
              .replaceAll("{plural}", held.length === 1 ? "" : "s")}
            {storedNotes > 0 &&
              t("pay.pool.backups")
                .replace("{count}", String(storedNotes))
                .replaceAll("{plural}", storedNotes === 1 ? "" : "s")}
          </p>
          {notesProvisional && (
            <p className="mt-1 text-xs text-p01-text-dim">
              {t("pay.pool.fromRecords")}
            </p>
          )}
          {checkingOlderNotes && (
            <p className="mt-1 text-xs text-p01-text-dim">
              {t("pay.pool.checkingOlder")}
            </p>
          )}
          {scanStep && <p className="mt-2 text-xs text-p01-text-dim">{scanStep}</p>}
          {scanError && <p className="mt-2 text-sm text-p01-red">{scanError}</p>}
        </div>

        {/* What this does and does not hide. This product's first rule is that
            copy never claims more than the shipped path provides. The one-line
            summary never leaves the screen; the detail opens expanded on the
            first visit and collapses afterwards, but every sentence survives.

            Text replaced 2026-08-04 with the wording produced by the
            measurement pass, which traced a full shield/unshield pair on
            devnet rather than reasoning from the source. Three clauses
            changed:

            1. The old text said only "the deposit is public too: this wallet
               funds a one-time key". That understated one half and omitted the
               other. The deposit instruction's depositor and fee payer is the
               ephemeral E, not the wallet (shieldEphemeral.ts:278-297 builds
               eSigner; denominatedPool.ts:828 passes signer.publicKey as
               depositor), so the wallet genuinely is NOT named in the deposit.
               But the WITHDRAWAL pays out to the connected wallet by name
               (PoolPanel.tsx:125 passes `owner` as recipient), which the old
               text never said at all. Both halves are now stated.

            2. NEW clause: /pay has no relayer. signSendV3 in
               denominatedPool.ts:691-705 calls signSendConfirmTx directly,
               comment at :697, "Step 1 (web /pay): no relayer yet, submit
               directly." So the submitting IP reaches the RPC. The mobile
               parenthetical is measured too: a relayed mobile shield still
               carries the user's wallet as depositor on chain (devnet
               RcsL4pYy… , relayed via 3pF5wSmF…), because the inner tx is
               signed before encryption (v3RelayerWrapper.ts:122-129).

            3. The anonymity-set-of-one clause is unchanged in substance but is
               now backed by a fresh pair rather than the 2026-07-25 tx: leaf
               16, commitment 8901821612542787864, published in the clear by
               BOTH the deposit RcsL4pYy… (LeafInserted) and the withdrawal
               4Uwqht… (stark_commitment at instruction bytes 80..88).

            2026-08-04, second pass: the payout clause changed because the code
            changed. `handleUnshield` above now passes a derived payout
            address, not `owner`, and `unshieldEphemeral.executeUnshield`
            refuses the pre-funder outright. What did NOT change, and is stated
            as plainly as the old leak was: `shieldClient.unshieldFromPool`
            still builds `owner -> E` and has the wallet sign it, so the wallet
            is still on chain next to this withdrawal. A fresh payee is not
            unlinkability.

            The relayer clause also got sharper rather than being deleted.
            Routing only the final unshield transaction through the relayer
            would not close the IP channel. A withdrawal first uploads C1 and
            C3 in 1000-byte chunks (`stark.ts:43`, `stark.ts:517-529`), one
            direct `sendRawTransaction` each, all signed by the same ephemeral
            E (`denominatedPool.ts:1689,1701` pass the same `signer`), into
            buffers whose PDA is seeded on E's own pubkey (`stark.ts:92-100`),
            and the final transaction names those buffers. So the RPC has
            already seen this browser create everything the relayed transaction
            would refer to. The sentence below therefore says "every
            transaction", which is what is true; do not soften it to "some". */}
        {/* [2026-09-12] The red privacy disclosure (summary + four paragraphs on
            amount, commitment, IP and what the pool buys) is no longer rendered
            here — the founder's brief: people must understand what they do,
            not read a treatise. The dictionary keys and the tests that guard
            their wording are untouched; the sentences live on in the docs. */}

        {(held.length > 0 || sentNotes.length > 0) && (
          <div>
            <p className="mb-2 font-display text-sm text-p01-text">
              {t("pay.pool.yourNotes")}
            </p>
            {sentNotes.length > 0 && (
              <button
                type="button"
                onClick={() => setShowSent((v) => !v)}
                className="mb-2 text-xs text-p01-text-dim underline underline-offset-2 hover:text-p01-text"
              >
                {(showSent ? t("pay.pool.hideSent") : t("pay.pool.showSent")).replace("{n}", String(sentNotes.length))}
              </button>
            )}
            {withdrawReason && (
              <p className="mb-2 text-xs text-p01-text-dim">{withdrawReason}</p>
            )}
            <ul className="space-y-2">
              {[...held, ...(showSent ? sentNotes : [])].map((n) => (
                <li
                  // NOT `counter`: notes painted from local storage all carry 0,
                  // so two of them collide and React may duplicate or omit rows,
                  // which is how a withdrawn note kept its place in this list.
                  // `leafIndex` is unique within a pool by construction.
                  key={noteKey(n)}
                  className="card flex items-center justify-between gap-3 p-3"
                >
                  <div className="min-w-0">
                    <p className="font-mono text-sm text-p01-text">
                      {t("pay.pool.noteRow").replace("{denomination}", String(n.denomination))}
                    </p>
                    <p className="text-xs text-p01-text-muted">
                      {handedOver.has(noteKey(n))
                        ? t("pay.pool.noteSent")
                        : notesProvisional
                          ? t("pay.pool.noteChecking")
                          : t("pay.pool.noteReady")}
                    </p>
                    {!handedOver.has(noteKey(n)) && (
                      <button
                        type="button"
                        onClick={() => {
                          // Optimistic state first: the write round-trips the
                          // worker (sealed store) and the badge must not lag
                          // the click. The HANDOFFS_CHANGED_EVENT re-read
                          // reconciles after the write lands.
                          setHandedOver((prev) => new Set(prev).add(noteKey(n)));
                          void recordHandoff(meta, ownerKey, {
                            pool: n.pool,
                            leafIndex: n.leafIndex,
                            sealedAt: Date.now(),
                          });
                        }}
                        // Sealing records this by itself. The manual entry
                        // exists because a handoff leaves NO trace anywhere,
                        // by design, so nothing can be recovered after the
                        // fact: a note handed over from another device, or
                        // before this state existed, can only be declared.
                        title={t("pay.pool.markSentTitle")}
                        className="mt-1 text-xs text-p01-text-dim underline underline-offset-2 hover:text-p01-text"
                      >
                        {t("pay.pool.markSent")}
                      </button>
                    )}
                    {handedOver.has(noteKey(n)) && (
                      <button
                        type="button"
                        onClick={() => {
                          // Same optimistic shape as "Mark as handed over".
                          setHandedOver((prev) => {
                            const next = new Set(prev);
                            next.delete(noteKey(n));
                            return next;
                          });
                          void forgetHandoff(meta, ownerKey, n.pool, n.leafIndex);
                        }}
                        // Says what it does and, more importantly, what it does
                        // not: the recipient keeps their copy either way. The
                        // only real way to take a note back is to spend it.
                        title={t("pay.pool.unmarkSentTitle")}
                        className="mt-1 text-xs text-p01-cyan underline underline-offset-2 hover:text-p01-text"
                      >
                        {t("pay.pool.unmarkSent")}
                      </button>
                    )}
                    <p className="mt-1">
                      <NoteTag tag={n.tag} />
                    </p>
                  </div>
                  <button
                    onClick={() => handleUnshield(n)}
                    disabled={!!busyNote || shielding || !signOne || !signMessage}
                    // Not disabled while provisional: the chain walk enumerates
                    // candidate epochs per note per pool and can run for minutes,
                    // and locking withdrawal behind it makes the app unusable.
                    // The row says the status in plain words instead.
                    title={
                      busyNote && busyNote !== `${n.pool}:${n.leafIndex}`
                        ? t("pay.pool.anotherWithdrawal")
                        : notesProvisional
                          ? t("pay.pool.unconfirmed")
                          : undefined
                    }
                    className="btn-secondary inline-flex items-center gap-2 px-4 py-2 text-xs disabled:opacity-50"
                  >
                    {busyNote === `${n.pool}:${n.leafIndex}` ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Download className="h-3.5 w-3.5" />
                    )}
                    {t("pay.pool.withdrawButton")}
                  </button>
                  {/* The relayed withdrawal.

                      Offered only when this deployment names a relayer AND the
                      note's fee can cover the reward — 50 bps of 0.1 SOL is
                      500,000 lamports against a 2,500,000 reward, and the chain
                      answers RelayerRewardExceedsNote. Showing it anyway would
                      spend minutes of proving before refusing.

                      ⚠️ The label says what changes and what does not. The payee
                      receives the same 0.995 SOL on both paths (measured, both
                      directions); what changes is that no transaction names the
                      wallet. Anything warmer than that would be the "private"
                      claim this project refuses to make. */}
                  {relayerUrl && relayedWithdrawalAffordability(n.denomination).affordable && (
                    <button
                      onClick={() => handleUnshield(n, { relayed: true })}
                      disabled={!!busyNote || shielding || !signOne || !signMessage}
                      title={
                        t("pay.pool.relayerTitle")
                      }
                      className="btn-secondary inline-flex items-center gap-2 px-4 py-2 text-xs disabled:opacity-50"
                    >
                      {busyNote === `${n.pool}:${n.leafIndex}` ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Shuffle className="h-3.5 w-3.5" />
                      )}
                      {t("pay.pool.relayerButton")}
                    </button>
                  )}
                  {/* The note-in exchange.

                      Spends THIS note to the deployment's till on circuit 7
                      and hands back an older note the treasury deposited. The
                      sentence in the title is the whole deal: it costs the
                      pool's 0.5 percent withdrawal fee, and the note that
                      comes back is one the buyer never deposited, so nothing
                      spent from it walks back to their wallet through a
                      deposit. Not "private": the float that funded the
                      signing key, the nullifier and the clock remain, and the
                      issuer can regenerate everything the new note publishes. */}
                  {!handedOver.has(noteKey(n)) && (
                    <button
                      onClick={() => handleExchange(n)}
                      disabled={!!busyNote || shielding || !signOne}
                      title={
                        t("pay.pool.exchangeTitle")
                      }
                      className="btn-secondary inline-flex items-center gap-2 px-4 py-2 text-xs disabled:opacity-50"
                    >
                      {busyNote === `${n.pool}:${n.leafIndex}` ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <RefreshCw className="h-3.5 w-3.5" />
                      )}
                      {t("pay.pool.exchangeButton")}
                    </button>
                  )}
                </li>
              ))}
            </ul>
            {!signMessage && (
              <p className="mt-2 text-xs text-p01-red">
                {t("pay.pool.withdrawDisabled")}
              </p>
            )}
          </div>
        )}

        {payoutTools}
      </div>
    </div>
  );
}
