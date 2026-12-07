"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, Loader2, Mail, Search, X } from "lucide-react";
import styles from "@/envelope-runtime/components/pay/v2/EnvelopePicker.module.css";
import QRCode from "react-qr-code";
import { useT } from "@/i18n/index";
import { usePayV2 } from "@/envelope-runtime/lib/pay-v2/wire";
import { trialMark } from "@/envelope-runtime/lib/v2/trialClock";
import type { EnvelopeDelivery, GuardVerdict, PaymentPlan, PreparedPayment, SendResult, Payee } from "@/envelope-runtime/lib/pay-v2/core";
import { checkFreeAmount, EXIT_GRID_LAMPORTS, formatSol, parseRecipient, requestAmount } from "@/envelope-runtime/lib/pay-v2/amount";
import SuccessBurst from "@/components/pay/SuccessBurst";
import { errorKey, isBackupRefusal } from "@/envelope-runtime/lib/pay-v2/errors";
import { depositPieces, doorBudget, missingFor, scheduleSend, type Scheduled, type ScheduleState } from "@/envelope-runtime/lib/pay-v2/scheduled";
import { decodeStatic, depositFee, EXIT_SPREAD_SECONDS } from "@protocol-01/pool-core/envelope";
import { ml_kem768_x25519 } from "@noble/post-quantum/hybrid.js";
import { linkMinimum } from "@protocol-01/pool-core/envelope/link-floor";
import { envelopeAmount, isFixedEnvelopePool } from "@protocol-01/pool-core/envelope/fixed-envelope";
import { AmountField, countPhrase, formatWait, INPUT, LABEL, PRIMARY, WARN } from "@/envelope-runtime/components/pay/v2/parts";
import SetupDialog from "@/envelope-runtime/components/pay/v2/SetupDialog";
import { FreshBackupButton } from "@/envelope-runtime/components/pay/v2/FreshBackup";
import FundingCard from "@/envelope-runtime/components/pay/v2/OneTimeFunding";
import { claimShareMessage, claimShareUrl, readClaimLink } from "@/envelope-runtime/lib/pay-v2/claimLink";
import { useShortLink, useShortLinkPaste } from "@/envelope-runtime/lib/pay-v2/shortLink";
import { isRecipientClaimAddress, isRecipientClaimFragment, sealRecipientClaim } from "@/envelope-runtime/lib/pay-v2/recipientClaim";

/** WP10d point 58: the first standard part leaves at a random moment of this span (the page stays open) */
export const DILUTED_SPREAD_SECONDS = EXIT_SPREAD_SECONDS;

const guardReasonCopy: Record<string, string> = {
  crowd: "crowd", timing: "timing", "top-up-sum": "sum", "top-up-combo": "sum", "exit-crowd": "exits",
  "payee-edge": "linkedAddress", "self-link": "linkedAddress", "funders-unknown": "unknownFunders",
  "exchange-inflow": "exchange", "exact-exit": "distinctAmount", "request-time": "requestTiming", "guard-data": "guardData",
  recurrence: "recurrence",
};

function holdFrom(error: unknown): GuardVerdict | null {
  if (typeof error !== "object" || !error || !("name" in error) || error.name !== "GuardHoldError" || !("verdict" in error)) return null;
  const guard = error.verdict as GuardVerdict | undefined;
  return guard && Array.isArray(guard.reasons) ? guard : null;
}

/** A public Styx address or its /pay link. Validate the hybrid key before planning a payment. */
function directRecipient(text: string) {
  const to = parseRecipient(text);
  if (to?.kind !== "static") return null;
  try {
    ml_kem768_x25519.encapsulate(decodeStatic(to.text).pk).sharedSecret.fill(0);
    return to;
  } catch { return null; }
}

function EnvelopePicker({ notes, numbers, selected, onSelect, disabled }: {
  notes: { id: string; faceSol: number }[];
  numbers: ReadonlyMap<string, number>;
  selected?: string;
  onSelect(id: string | null): void;
  disabled: boolean;
}) {
  const t = useT();
  const group = useId();
  const [filter, setFilter] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const searchable = notes.length > 8 && notes.some(n => n.faceSol !== notes[0].faceSol);
  const visible = searchable && filter ? notes.filter(n => String(n.faceSol) === filter) : notes;
  useEffect(() => { if (!searchable) setFilter(""); }, [searchable]);

  function filterBy(value: string) {
    setFilter(value);
    if (value && selected && !notes.some(n => n.id === selected && String(n.faceSol) === value)) onSelect(null);
  }

  return <fieldset disabled={disabled || !notes.length} className={styles.picker}>
    <legend className={styles.legend}>{t("v2.send.envelopeFace")}
      {notes.length > 0 && <span className={styles.count} aria-hidden="true">{notes.length}</span>}
    </legend>
    {searchable && <div className={styles.search}>
      <Search size={16} aria-hidden="true" />
      <input ref={search} type="text" inputMode="numeric" autoComplete="off" value={filter}
        aria-label={t("v2.send.envelopeFilter")} placeholder={t("v2.send.envelopeFilter")}
        onChange={event => filterBy(event.target.value.trim())}
        onKeyDown={event => { if (event.key === "Escape" && filter) { event.preventDefault(); filterBy(""); } }} />
      {filter && <button type="button" aria-label={t("v2.send.envelopeFilterClear")}
        onClick={() => { filterBy(""); search.current?.focus(); }}><X size={16} aria-hidden="true" /></button>}
    </div>}
    {visible.length > 0 && <div className={styles.grid}>
      {visible.map(note => {
        const number = String(numbers.get(note.id));
        return <label key={note.id} className={styles.choice}>
          <input type="radio" name={group} checked={selected === note.id} onChange={() => onSelect(note.id)}
            aria-label={t("v2.send.envelopeOption").replace("{number}", number).replace("{face}", String(note.faceSol))} />
          <span className={styles.tile} aria-hidden="true">
            <span className={styles.stamp}><Mail size={20} strokeWidth={1.4} /></span>
            <span className={styles.details}>
              <span className={styles.serial}>{t("v2.send.envelopeNumber").replace("{number}", number)}</span>
              <span className={styles.amount}>{note.faceSol} <small>SOL</small></span>
            </span>
            <span className={styles.mark}><Check size={12} strokeWidth={3} /></span>
          </span>
        </label>;
      })}
    </div>}
    {!!filter && searchable && !visible.length && <p className={styles.empty} role="status">{t("v2.send.envelopeFilterEmpty")}</p>}
  </fieldset>;
}

/**
 * The classic send with the v2 switch on (founder 2026-10-04, points 4 and 7): one free amount field where the note
 * picker offered 1 SOL, and one receiving address. Every send goes through the client core's planPayment with the
 * amount hidden in the commitment, exactly 0.1, 1 and 10 SOL included.
 *
 *  - The amount is checked on every keystroke against the 10 SOL cap and the private balance with the fee; a refusal
 *    is an inline line, before any plan or proof.
 *  - The proof starts as soon as amount and address are both valid (D-V19 reading (b)), so the click only submits;
 *    a change of either cancels it on the device.
 *  - The wallet guard is shown on every send. Point 82 (founder 2026-10-07): a payment inside the pool leaves at
 *    once and a 'hold' is one short notice that the receiver could match it by time; a withdrawal to a Solana address
 *    keeps its guard ('hold' never submits and starts no proof). 'discreet' submits only in discreet mode.
 *  - Before the proof: the young-note crowd, the abandoned change, the residual of an older note's move.
 *  - When the private balance does not cover it and a deposit signer is connected (point 21), the send is scheduled:
 *    the missing doors are deposited (one public deposit), then it leaves by itself once the guard allows, with the
 *    expected wait on screen and a cancel until it leaves (lib/pay-v2/scheduled.ts).
 *  - The recipient field detects what was pasted and says so in one dim line (founder 2026-10-04): a Styx request
 *    is a private payment to a sealed note; a Solana address is a direct payment to that wallet; anything else is not
 *    recognised and nothing is sent. A discreet "send a payment link instead" replaces the recipient with a bearer
 *    link (WP10e point 63): the wallet draws its one-time key, the link carries it, whoever holds the link claims it;
 *    the screen says before and after the send that a link is like cash and that the payer sees when it is claimed.
 *    The guard and the scheduled send apply to every kind.
 */
export default function FreeAmountSend({
  onBusyChange,
  onTopUp,
  initialTo,
  initialAmount,
  initialAsLink,
}: {
  onBusyChange?: (busy: boolean) => void;
  onTopUp?: () => void;
  /** filled in from a /pay link (founder 2026-10-07): the request or Styx address, and the amount a request names */
  initialTo?: string;
  initialAmount?: string;
  /** Send opens as a claim link (an SDK frame's payment opened on styx.cash, lib/embed/intent.ts) */
  initialAsLink?: boolean;
}) {
  const t = useT();
  const { relayReady, wallet, setup, depositSigner, oneTimeDeposit } = usePayV2();
  // Option d (founder pick 2026-10-15; wallet-2026-11-04): a send's deposits go from a one-time address funded by a
  // Solana Pay request, by default; the connected wallet's own deposit is the fallback the user picks
  const [viaWallet, setViaWallet] = useState(false);
  const depositor = viaWallet && depositSigner ? depositSigner : (oneTimeDeposit?.source ?? depositSigner);
  const oneTimeFunding = depositor && depositor === oneTimeDeposit?.source ? oneTimeDeposit.funding : null;
  const [scheduled, setScheduled] = useState<Scheduled | null>(null);
  const [schedule, setSchedule] = useState<ScheduleState | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const [amountText, setAmountText] = useState(initialAmount ?? "");
  const [toText, setToText] = useState(initialTo ?? "");
  const [asLink, setAsLink] = useState<boolean | null>(() => {
    if (initialAsLink) return true;
    return initialTo && parseRecipient(initialTo)?.kind !== "static" ? false : null;
  });
  const [envelopeNoteId, setEnvelopeNoteId] = useState<string | null>(null);
  // Founder 2026-12-07: the withdrawal of a note the user deposited themselves to the connected wallet. The button
  // opens the plain warning; only its confirmation plans the withdrawal (the core's confirmOwnDepositExit).
  const [ownExit, setOwnExit] = useState<{ noteId: string; confirmed: boolean } | null>(null);
  const [recipientAddress, setRecipientAddress] = useState(initialTo ?? "");
  const [directSent, setDirectSent] = useState(false);
  const [deliveryError, setDeliveryError] = useState(false);
  const [historyError, setHistoryError] = useState(false);
  const [copied, setCopied] = useState(false);
  const [shared, setShared] = useState(false);
  const [discreetChosen, setDiscreetChosen] = useState(false);
  const [guardCheck, setGuardCheck] = useState(0);
  const [refusal, setRefusal] = useState<{ plan: PaymentPlan; guard: GuardVerdict } | null>(null);
  const [prepared, setPrepared] = useState<PreparedPayment | null>(null);
  const [proving, setProving] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [backupRefused, setBackupRefused] = useState(false);
  const [sent, setSent] = useState<SendResult | null>(null);
  // founder 2026-10-16: a link payment's short link first once made (/r#...), the full link kept beside it
  const sealedShare = !!sent?.claimLink && isRecipientClaimFragment(sent.claimLink);
  const shortClaim = useShortLink("claim", sealedShare ? null : sent?.claimLink);
  const [fullCopied, setFullCopied] = useState(false);
  const sentRef = useRef(false);
  // sdkv2-2026-10-17: set before a send starts, so no clean-up cancels the prepared payment the send holds (the SDK
  // frame's r2 and r5 runs: a clean-up during the send cancelled its proof; here a wallet view replaced mid-send would)
  const sendingRef = useRef(false);

  // The core's events (a deposit confirmed, a note ready, a payment landed) refresh the balance shown.
  const [tick, setTick] = useState(0);
  useEffect(() => wallet?.on(() => setTick((n) => n + 1)), [wallet]);
  const params = useMemo(() => safe(() => wallet?.poolParams() ?? null), [wallet, tick]);
  // fix-2026-10-11 D1: the relayer was slow to answer the hand-over: still processing, never "unavailable"
  const [processing, setProcessing] = useState(false);
  useEffect(() => wallet?.on((e) => e.kind === "stillProcessing" && setProcessing(true)), [wallet]);
  // w1fix-2026-10-17: the relayer is catching up with the pool and kept nothing; the core sends it again by itself
  const [catchingUp, setCatchingUp] = useState(false);
  useEffect(() => wallet?.on((e) => e.kind === "relayerCatchingUp" && setCatchingUp(true)), [wallet]);
  const balance = useMemo(() => safe(() => wallet?.balance() ?? null), [wallet, tick, sent]);
  const maturing = balance ? balance.v2.maturing.reduce((s, n) => s + n.v, 0n) : 0n;

  // founder 2026-10-16: a pasted short link (/r#...) becomes the long link it holds, a request or a Styx address
  useShortLinkPaste(toText, (payload) => /^(request|address)=/.test(payload) && setToText(`${window.location.origin}/pay#${payload}`));
  useShortLinkPaste(recipientAddress, payload => payload.startsWith("address=") && setRecipientAddress(payload.slice(8)));
  const parsed = parseRecipient(toText);
  // A payment link (WP10e point 63) needs no recipient: the wallet draws the link's one-time key.
  const envelopeProfileRequested = true;
  const envelopePool = !!params && isFixedEnvelopePool(params);
  const envelopeProfile = envelopeProfileRequested || envelopePool;
  const envelopes = balance?.v2.envelopes ?? [];
  // Session-local numbers keep duplicate faces distinguishable as other notes leave the wallet.
  const envelopeNumbers = useMemo(() => new Map<string, number>(), [wallet]);
  for (const n of envelopes) if (!envelopeNumbers.has(n.id)) envelopeNumbers.set(n.id, envelopeNumbers.size + 1);
  const selectedEnvelope = envelopes.find(n => n.id === envelopeNoteId);
  const envelopeFace = selectedEnvelope?.faceSol ?? null;
  const byLink = asLink ?? envelopeProfile;
  const fixedEnvelope = byLink && envelopeProfile;
  const spendable = balance ? balance.v2.ready + (envelopeProfile ? 0n : balance.v1.lamports) : null;
  const canIssueEnvelope = !!relayReady && envelopeProfileRequested && envelopePool;
  // the core says which notes are the user's own deposits (balance: ownDepositExit); a received note never shows the button
  const ownExitNote = fixedEnvelope && canIssueEnvelope && depositSigner && selectedEnvelope?.ownDepositExit ? selectedEnvelope : null;
  const ownExitOpen = !!ownExitNote && ownExit?.noteId === ownExitNote.id;
  const ownExitConfirmed = ownExitOpen && !!ownExit?.confirmed;
  // the whole note leaves: its face and the fees it carries, less the fee this withdrawal spends
  const ownExitAmount = ownExitNote && params ? BigInt(ownExitNote.faceSol) * 1_000_000_000n + ownExitNote.feeReserve - params.F : null;
  const ownExitTo = ownExitConfirmed && depositSigner && ownExitAmount !== null ? depositSigner.address : null;
  const address = recipientAddress.trim();
  const direct = useMemo(() => fixedEnvelope ? directRecipient(address) : null, [fixedEnvelope, address]);
  const validAddress = useMemo(() => !!direct || (fixedEnvelope && isRecipientClaimAddress(address)), [direct, fixedEnvelope, address]);
  // D75: the payment passes on the fees its envelope carries beyond the face, less the one it spends
  const reserve = selectedEnvelope?.feeReserve ?? 0n;
  const gross = fixedEnvelope && canIssueEnvelope && envelopeFace !== null && params
    ? safe(() => envelopeAmount(envelopeFace, params, direct ? "direct" : "claim", reserve)) : null;
  const carried = gross !== null && envelopeFace !== null && params ? gross - BigInt(envelopeFace) * 1_000_000_000n - (direct ? 0n : params.F) : 0n;
  const delivery = !ownExitOpen && fixedEnvelope && validAddress && envelopeFace !== null ? { faceSol: envelopeFace, recipient: direct?.text ?? address } : undefined;
  const paymentText = ownExitTo && ownExitAmount !== null ? formatSol(ownExitAmount) : fixedEnvelope ? (gross === null ? "" : formatSol(gross)) : amountText;
  const typedRecipient = envelopeProfile && parsed?.kind !== "address" ? null : parsed;
  const recipient: Payee | null = ownExitTo ? { kind: "address", address: ownExitTo }
    : byLink ? (!params || (fixedEnvelope && !delivery) ? null : direct ?? { kind: "claim" }) : typedRecipient;
  const toAddress = recipient?.kind === "address";
  const limits = {
    cap: fixedEnvelope ? params?.C_note : undefined,
    fee: params?.F ?? 0n,
    // privacy-2026-11 fix 10: a payment link carries at least the link minimum, so its claim keeps something after F
    min: toAddress ? (params?.V_exit ?? 0n) : byLink && params ? linkMinimum(params) : (params?.V_min ?? 0n),
    grid: toAddress ? EXIT_GRID_LAMPORTS : undefined,
  };
  const any = checkFreeAmount(paymentText, { ...limits, spendable: null });
  const needsSetup = !!setup && safe(() => setup.state()) !== "ready";
  // Hotfix 2026-10-07: until the first sync of an open balance ends, its notes read as empty, so nothing is planned
  // (a plan would offer a deposit the user may not need); the screen says it waits.
  const syncWait = !needsSetup && !!wallet?.syncState && safe(() => wallet.syncState!().everSynced) !== true;
  // Above the private balance with a wallet to deposit from: no refusal, a scheduled send (point 21).
  const short = !envelopeProfile && !syncWait && any.ok && spendable !== null && any.lamports + limits.fee > spendable && !!wallet && !!depositor;
  const check = short || syncWait || fixedEnvelope ? any : checkFreeAmount(paymentText, { ...limits, spendable });
  const missing = short && any.ok ? missingFor({ amount: any.lamports, fee: limits.fee, ready: spendable ?? 0n, maturing }) : 0n;
  // Max (founder 2026-10-07): the private balance less the fee, on the 0.0001 SOL grid for a withdrawal
  const maxAmount = (() => {
    if (spendable === null || spendable <= limits.fee) return null;
    const m = spendable - limits.fee;
    const v = limits.grid ? (m / limits.grid) * limits.grid : m;
    return v >= limits.min ? v : null;
  })();
  // a shortfall that is only the fee: the smaller amount first, never a public top-up for the fee alone
  const feeOnly = short && any.ok && spendable !== null && any.lamports <= spendable && maxAmount !== null;
  // the doors the core plans for this payment (at most two, one VJS); what the screen shows is what will be deposited
  // privacy-2026-11 fix 2: the core draws the door; once the click read what the wallet holds, the draw stays within it
  const [walletCap, setWalletCap] = useState<{ a: bigint; cap: bigint; has: bigint } | null>(null);
  // the cap is the deposit wallet's (fix 2): it applies on that route only. merge-2026-11-08: back on the one-time
  // address (option d, which has no lamports()), the drawn door goes again, funded for itself, with no wallet line
  const capFor = walletCap && any.ok && walletCap.a === any.lamports && depositor?.lamports ? walletCap.cap : undefined;
  const topUp = missing > 0n && wallet && any.ok ? safe(() => depositPieces(wallet, missing, { amountLamports: any.lamports }, capFor)) : null;
  const toDeposit = topUp && topUp.length ? topUp.reduce((s, d) => s + d, 0n) : missing;
  const asked = recipient?.kind === "request" ? requestAmount(recipient.text) : 0n;

  let alert: string | null = null;
  if (envelopeProfile && !check.ok && check.reason === "overBalance" && any.ok && spendable !== null) {
    const needed = any.lamports + limits.fee;
    alert = needed <= spendable + maturing ? t("v2.send.waitForBalance")
      : t("v2.send.privateCreditNeeded").replace("{needed}", formatSol(needed)).replace("{ready}", formatSol(spendable));
  } else if (!check.ok && check.reason !== "empty") {
    alert = t(byLink && check.reason === "belowMin" ? "v2.send.linkBelowMin" : `v2.send.${check.reason}`).replace("{min}", formatSol(limits.min));
  } else if (!byLink && toText.trim() && !recipient) {
    alert = t(envelopeProfile && !byLink ? "v2.send.envelopeWithdrawalAddress" : "v2.send.toInvalid");
  } else if (check.ok && asked > 0n && asked !== check.lamports) {
    alert = t("v2.send.requestMismatch").replace("{amount}", formatSol(asked));
  }

  // The plan's whole input as one string, so the plan is redone only when the payment itself changes.
  // a running scheduled send carries the payment alone: no second, direct plan once its deposit lands
  const planKey = check.ok && recipient && !alert && !short && !syncWait && !scheduled && (!envelopeProfile || (canIssueEnvelope && spendable !== null)) ? JSON.stringify({ a: check.lamports.toString(), to: recipient, ...(fixedEnvelope && selectedEnvelope ? { envelopeNoteId: selectedEnvelope.id } : {}), ...(ownExitTo ? { own: true } : {}) }) : null;
  const planRequest = useMemo(() => wallet && planKey ? { wallet, planKey, envelopeProfile, guardCheck } : null,
    [wallet, planKey, envelopeProfile, guardCheck]);
  const [assessment, setAssessment] = useState<{
    request: NonNullable<typeof planRequest>;
    result: { plan: PaymentPlan } | { error: string };
  } | null>(null);
  // The SDK notifies wallet subscribers synchronously while planning. Run it after React commits.
  useEffect(() => {
    if (!planRequest) { setAssessment(null); return; }
    const { wallet, planKey, envelopeProfile } = planRequest;
    const { a, to, envelopeNoteId, own } = JSON.parse(planKey) as { a: string; to: Payee; envelopeNoteId?: string; own?: boolean };
    try {
      const plan = wallet.planPayment({ to, amountLamports: BigInt(a), source: envelopeProfile ? "v2-balance" : "auto", ...(envelopeNoteId !== undefined ? { envelopeNoteId } : {}), ...(own === true ? { confirmOwnDepositExit: true } : {}) });
      setAssessment({ request: planRequest, result: { plan } });
    } catch (e) {
      setAssessment({ request: planRequest, result: { error: errorKey(e, "generic") } });
    }
  }, [planRequest]);
  const planned = assessment && assessment.request === planRequest ? assessment.result : null;

  const planFailed = planned !== null && "error" in planned;
  useEffect(() => {
    if (!fixedEnvelope || !planFailed || !wallet) return;
    return wallet.on(event => {
      if (event.kind === "noteReady" || (event.kind === "syncState" && safe(() => wallet.syncState?.().phase) === "synced")) setGuardCheck(n => n + 1);
    });
  }, [wallet, fixedEnvelope, planFailed]);
  // The first send on this device opens the create or unlock dialog (point 8) once the payment is fully typed.
  const scheduleReady = short && !!recipient && !alert;
  useEffect(() => {
    if (needsSetup && (planKey || scheduleReady)) setSetupOpen(true);
  }, [needsSetup, planKey, scheduleReady]);
  const route = safe(() => wallet?.route?.() ?? null);
  const plan = planned && "plan" in planned ? planned.plan : null;
  const usable = plan && plan.route.route === "v2" ? plan : null;
  const strictRefusal = usable && refusal?.plan === usable ? refusal.guard : null;
  const guard = strictRefusal ?? usable?.guard;
  const verdict = guard?.verdict ?? null;
  // The wallet marks low traffic as advisory for private envelopes. Public withdrawals use its stricter release rules.
  // Founder 2026-12-07: on the confirmed own-deposit withdrawal the core decides alone. Both the plan and the verdict
  // must say the path was taken; then the self-link and the amount are notices the warning already stated, and only
  // the reasons the core still marks as blocking hold it. Anything else keeps every block below.
  const ownPath = !!usable?.ownDepositExit && guard?.ownDepositExit === true;
  const strictBlocked = !!(envelopeProfile && usable && (strictRefusal || verdict !== "send" ||
    (toAddress && guard?.notice && !ownPath) || guard?.reasons.some(reason => reason.blocking) ||
    (!ownPath && (usable.selfLink || usable.exactExit || usable.requestTime))));
  const held = verdict === "hold" || strictBlocked;
  const reasons = new Set((guard?.reasons ?? []).filter(r => r.blocking).map(r => guardReasonCopy[r.code] ?? "unknown"));
  if (usable?.selfLink && !ownPath) reasons.add(usable.selfLink.kind === "funders-unknown" ? "unknownFunders" : "linkedAddress");
  if (usable?.exactExit && !ownPath) reasons.add("distinctAmount");
  if (usable?.requestTime) reasons.add("requestTiming");
  if (!reasons.size) reasons.add(verdict === "discreet" ? "projected" : "unknown");
  useEffect(() => {
    if (!strictBlocked || !wallet) return;
    return wallet.on(event => {
      if (event.kind === "syncState" && safe(() => wallet.syncState?.().phase) === "synced") setGuardCheck(n => n + 1);
    });
  }, [wallet, strictBlocked]);
  // Point 87: the funders whose deposits could cover the amount plus fees (the guard's crowd check, the sender included);
  // when few, the receiver could also find the sender by the amount. A notice only, no hold.
  const amountCrowd = usable?.guard.reasons.find((r) => r.code === "crowd" && r.blocking && r.crowd !== undefined)?.crowd ?? null;

  // WP10d points 54 and 58: an exit back to the user's own wallets, or an exact exit that its amount gives away, is
  // built only after the user accepted the plain warning (per payment: a new amount or address asks again)
  const [confirmed, setConfirmed] = useState<{ key: string | null; self: boolean; exact: boolean }>({ key: null, self: false, exact: false });
  const conf = confirmed.key === planKey ? confirmed : { key: planKey, self: false, exact: false };
  const needSelf = !ownPath && !!usable?.selfLink && !conf.self;
  const needExact = !ownPath && !needSelf && !!usable?.exactExit && !conf.exact;
  const blocked = needSelf || needExact;
  const [diluted, setDiluted] = useState<{ n: number; k: number; startsAt: number | null; done: boolean } | null>(null);

  useEffect(() => {
    if (!wallet || !usable || held || blocked) return;
    let cancelled = false;
    let pp: PreparedPayment | null = null;
    setError(null);
    setProving(true);
    const opts = !envelopeProfile && (conf.self || conf.exact) ? { confirmSelfLink: conf.self || undefined, confirmExactExit: conf.exact || undefined } : undefined;
    (opts ? wallet.prepare(usable, opts) : wallet.prepare(usable))
      .then((p) => {
        if (cancelled) return p.cancel();
        pp = p;
        setPrepared(p);
      })
      .catch((e) => {
        if (cancelled) return;
        const denial = envelopeProfile && holdFrom(e);
        if (denial) setRefusal({ plan: usable, guard: denial });
        else setError(t("v2.send.planError").replace("{reason}", t(errorKey(e, "generic"))));
      })
      .finally(() => !cancelled && setProving(false));
    return () => {
      cancelled = true;
      if (pp && !sentRef.current && !sendingRef.current) pp.cancel();
      setPrepared(null);
      setProving(false);
    };
  }, [wallet, usable, t, blocked, held, conf.self, conf.exact, envelopeProfile]);

  async function withdrawInParts() {
    if (envelopeProfile || !wallet?.exitDiluted || !usable || usable.to.kind !== "address" || !usable.dilution) return;
    const n = usable.dilution.pieces.length;
    setDiluted({ n, k: 0, startsAt: null, done: false });
    onBusyChange?.(true);
    setError(null);
    try {
      const r = await wallet.exitDiluted({
        address: usable.to.address,
        amountLamports: usable.amount,
        confirmSelfLink: conf.self || undefined,
        onSchedule: (at) => setDiluted({ n, k: 0, startsAt: at[0] ?? null, done: false }),
        onPiece: (k) => setDiluted((d) => (d ? { ...d, k: k + 1 } : d)),
      });
      sentRef.current = true;
      setDiluted({ n: r.pieces.length, k: r.pieces.length, startsAt: null, done: true });
    } catch (e) {
      setDiluted(null);
      setError(t("v2.send.failed").replace("{reason}", t(errorKey(e, "sendGeneric"))));
    } finally {
      onBusyChange?.(false);
    }
  }

  const discreet = !envelopeProfile && (verdict === "discreet" || (verdict === "send" && discreetChosen));
  const canSend = !!wallet && !!prepared && !!usable && (!envelopeProfile || prepared.plan === usable)
    && !held && !sending && !alert && !blocked && !diluted;

  // Point 84 (founder 2026-10-07): a held own withdrawal leaves at the latest 12 minutes after the click. The
  // core's withdraw waits for the exit guard until a time limit it draws (8 to 12 minutes); nothing is proved or sent
  // while it waits, and Cancel stops it.
  const [withdrawing, setWithdrawing] = useState<{ leavesBy: number | null; ctl: AbortController } | null>(null);
  const canWithdraw = !envelopeProfile && !!wallet?.withdraw && !!usable && usable.to.kind === "address" && held && !sending && !alert && !blocked && !diluted && !withdrawing;

  async function withdrawHeld() {
    if (!wallet?.withdraw || !usable || usable.to.kind !== "address" || !canWithdraw) return;
    const ctl = new AbortController();
    setWithdrawing({ leavesBy: null, ctl });
    onBusyChange?.(true);
    setError(null);
    try {
      const result = await wallet.withdraw({
        address: usable.to.address,
        amountLamports: usable.amount,
        confirmSelfLink: conf.self || undefined,
        confirmExactExit: conf.exact || undefined,
        signal: ctl.signal,
        onHold: (h) => setWithdrawing((w) => (w ? { ...w, leavesBy: h.leavesBy } : w)),
      });
      sentRef.current = true;
      finishDelivery(result, usable.amount);
    } catch (e) {
      if (!ctl.signal.aborted) setError(t("v2.send.failed").replace("{reason}", t(errorKey(e, "sendGeneric"))));
    } finally {
      setWithdrawing(null);
      onBusyChange?.(false);
    }
  }

  function finishDelivery(result: SendResult, expectedAmount: bigint, selected?: EnvelopeDelivery) {
    if (selected && !selected.recipient.startsWith("p01pq:")) {
      setDirectSent(!result.claimLink);
      setDeliveryError(!!result.claimLink);
      setSent({ ...result, claimLink: undefined });
      return;
    }
    if (!selected) {
      if (envelopeProfile && result.claimLink) {
        setDeliveryError(true);
        setSent({ ...result, claimLink: undefined });
      } else setSent(result);
      return;
    }
    const native = result.claimLink;
    const sealed = native && readClaimLink(native)?.amount === expectedAmount
      ? safe(() => sealRecipientClaim(native, selected.recipient)) : null;
    setDeliveryError(!sealed);
    setSent({ ...result, claimLink: sealed ?? undefined });
    if (sealed && native) {
      if (wallet?.saveEnvelopeShare) void wallet.saveEnvelopeShare(native, sealed).catch(() => setHistoryError(true));
      else setHistoryError(true);
    }
  }

  async function submit() {
    if (!wallet || !usable || !prepared || !canSend || sendingRef.current) return;
    if (envelopeProfile && !safe(() => {
      const current = wallet.poolParams();
      if (!canIssueEnvelope || !isFixedEnvelopePool(current)) return false;
      // the own-deposit withdrawal: the plan on screen is the one confirmed (this wallet, the whole note)
      if (ownExitTo || usable.ownDepositExit) {
        return !!ownExitTo && usable.ownDepositExit === true && usable.to.kind === "address" && usable.to.address === ownExitTo && usable.amount === ownExitAmount;
      }
      if (!fixedEnvelope) return usable.to.kind === "address";
      return !!delivery && envelopeAmount(delivery.faceSol, current, direct ? "direct" : "claim", reserve) === usable.amount &&
        (!direct || (usable.to.kind === "static" && usable.to.text === delivery.recipient));
    })) {
      setError(t("v2.send.envelopeUnavailable"));
      return;
    }
    setSending(true);
    trialMark("send.click");
    onBusyChange?.(true);
    setError(null);
    setBackupRefused(false);
    setProcessing(false);
    setCatchingUp(false);
    sendingRef.current = true;
    try {
      const result = await wallet.send(prepared, { mode: discreet ? "discreet" : "immediate" });
      sentRef.current = true;
      finishDelivery(result, usable.amount, ownExitTo ? undefined : delivery);
    } catch (e) {
      const denial = envelopeProfile && holdFrom(e);
      if (denial) setRefusal({ plan: usable, guard: denial });
      else setError(t("v2.send.failed").replace("{reason}", t(errorKey(e, "sendGeneric"))));
      setBackupRefused(isBackupRefusal(e));
    } finally {
      sendingRef.current = false;
      setSending(false);
      onBusyChange?.(false);
    }
  }

  const startingRef = useRef(false);
  // merge-2026-11-08 repair: while a press reads the wallet's balance, the route (option d) and the payment are frozen
  // (no route switch shown, the fields and the button locked), and the press starts only what it was made for
  const [starting, setStarting] = useState(false);
  const pressNow = useRef({ depositor, key: "" });
  pressNow.current = { depositor, key: `${any.ok ? any.lamports : ""}|${byLink ? (delivery?.recipient ?? "link") : toText.trim()}` };
  async function startSchedule() {
    if (!wallet || !depositor || !scheduleReady || !any.ok || !recipient || scheduled || needsSetup || startingRef.current) return;
    trialMark("schedule.click");
    // nothing missing (what is maturing covers it): a send that only waits, no deposit (2026-10-16; topUp is null then)
    const pieces = topUp ?? (missing === 0n ? [] : null);
    if (!pieces) return setError(t("v2.schedule.failed").replace("{reason}", t("v2.errors.depositGeneric")));
    // privacy-2026-11 fix 2: a drawn door the wallet cannot pay while a smaller one fits is drawn again within what it
    // holds, shown, and sent only at the next press (never a door other than the one on the screen). A one-time
    // address (option d) has no lamports(): it is funded for the drawn door itself, so it has no cap to apply
    if (pieces.length > 0 && depositor.lamports && capFor === undefined) {
      const pressed = pressNow.current;
      startingRef.current = true;
      setStarting(true);
      let has: bigint | null = null;
      try {
        has = await depositor.lamports();
      } catch {
        has = null;
      } finally {
        startingRef.current = false;
        setStarting(false);
      }
      // the deposit route or the payment changed during the read (the wallet went, for one): nothing starts, the
      // screen shows what is chosen now and the next press starts that
      if (pressNow.current.depositor !== pressed.depositor || pressNow.current.key !== pressed.key) return;
      const budget = doorBudget(has, pieces.length);
      if (budget !== null && has !== null && pieces.reduce((s, d) => s + d, 0n) > budget) {
        const again = safe(() => depositPieces(wallet, missing, { amountLamports: any.lamports }, budget));
        if (again && again.join("+") !== pieces.join("+")) return setWalletCap({ a: any.lamports, cap: budget, has });
      }
    }
    void runSchedule(recipient, any.lamports, pieces);
  }

  // A scheduled send saved before a reload resumes once the wallet is open: what was deposited stays deposited, so it
  // only waits for the guard (pieces []).
  const resumed = useRef(false);
  useEffect(() => {
    if (resumed.current || !wallet?.scheduleStore || !depositor || needsSetup || syncWait || scheduled || sent) return;
    resumed.current = true;
    void wallet.scheduleStore
      .load()
      .then((saved) => saved && runSchedule(saved.to, BigInt(saved.amountLamports), [], saved))
      .catch(() => {});
  }, [wallet, depositor, needsSetup, syncWait]);

  function runSchedule(to: Payee, amountLamports: bigint, pieces: bigint[], saved?: { envelope?: EnvelopeDelivery }) {
    if (!wallet || !depositor) return;
    const currentPool = safe(() => wallet.poolParams());
    if (envelopeProfile || saved?.envelope || (currentPool && isFixedEnvelopePool(currentPool)) || (to.kind === "claim" && !currentPool)) {
      setError(t("v2.send.envelopeSchedule"));
      return;
    }
    setError(null);
    onBusyChange?.(true);
    if (!saved) void wallet.scheduleStore?.save({ to, amountLamports: amountLamports.toString() }).catch(() => {});
    const run = scheduleSend({
      wallet,
      signer: depositor,
      to,
      amountLamports,
      pieces,
      onState: (state) => {
        setSchedule(state.phase === "sent" ? { ...state, claimLink: undefined } : state);
        if (state.phase === "sent") {
          sentRef.current = true;
          finishDelivery({ planId: "scheduled", attempts: 1, slot: state.slot, claimLink: state.claimLink }, amountLamports);
        }
      },
    });
    setScheduled(run);
    void run.done.finally(() => {
      void wallet.scheduleStore?.clear().catch(() => {});
      setScheduled(null);
      onBusyChange?.(false);
    });
  }

  if (sent) {
    return (
      <div className="card min-w-0 space-y-3 p-4" data-testid="v2-send-card">
        <p className="font-display text-sm text-p01-text">{t("v2.send.title")}</p>
        <SuccessBurst label={t("v2.send.sentTitle")} />
        <div>
          <p className="text-sm text-p01-text">{t("v2.send.sentTitle")}</p>
          <p className="mt-1 text-xs text-p01-text-muted">{t("v2.send.sentBody").replace("{slot}", String(sent.slot))}</p>
        </div>
        {deliveryError && <p role="alert" className={WARN}>{t("v2.send.envelopeDeliveryFailed")}</p>}
        {directSent && <div className="space-y-2">
          <p>{t("v2.send.directReceived")}</p>
          <button type="button" className="btn-secondary" onClick={async () => {
            const url = `${window.location.origin}/app#received`;
            try {
              if (navigator.share) await navigator.share({ url });
              else { await navigator.clipboard.writeText(url); setCopied(true); }
            } catch { /* The user can also copy the displayed notification link. */ }
          }}>{t(copied ? "v2.app.copied" : "v2.send.directNotify")}</button>
          <p className="break-all text-xs">{window.location.origin}/app#received</p>
        </div>}
        {historyError && <p role="alert" className={WARN}>{t("v2.send.envelopeHistoryFailed")}</p>}
        {sent.claimLink && (
          <div className="space-y-2 border-t border-p01-border pt-3" data-testid="v2-claim-link">
            <p className="text-xs uppercase tracking-wider text-p01-text-muted">{t("v2.send.linkTitle")}</p>
            {(() => {
              // The /claim URL with the payment after the "#": what the payee opens, and all a crawler ever sees is
              // /claim. The share message names no amount.
              const full = claimShareUrl(sent.claimLink!, window.location.origin);
              const url = shortClaim ?? full;
              const message = claimShareMessage(t("v2.send.shareMessage"), url);
              const share = async () => {
                if (typeof navigator.share === "function") {
                  try {
                    await navigator.share({ text: message });
                  } catch {
                    // Dismissed by the user: nothing to do.
                  }
                  return;
                }
                await navigator.clipboard?.writeText(message);
                setShared(true);
              };
              return (
                <>
                  <div className="flex flex-col items-start gap-3 sm:flex-row">
                    <div className={sealedShare ? "max-w-full bg-white p-4" : "shrink-0 bg-white p-2"} data-testid="v2-claim-qr">
                      <QRCode value={url} size={sealedShare ? 360 : 128} className="h-auto max-w-full" level="L" />
                    </div>
                    <p className="w-full min-w-0 break-all font-mono text-xs text-p01-text" data-testid="v2-claim-url">
                      {url}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      className="btn-secondary px-3 py-1 text-xs"
                      onClick={() => void navigator.clipboard?.writeText(url).then(() => setCopied(true))}
                    >
                      {copied ? t("v2.app.copied") : t("v2.app.copy")}
                    </button>
                    <button type="button" className="btn-secondary px-3 py-1 text-xs" onClick={() => void share()}>
                      {t("v2.send.share")}
                    </button>
                    {shortClaim && (
                      <button
                        type="button"
                        className="btn-secondary px-3 py-1 text-xs"
                        onClick={() => void navigator.clipboard?.writeText(full).then(() => setFullCopied(true))}
                        data-testid="v2-claim-full-copy"
                      >
                        {fullCopied ? t("v2.app.copied") : t("v2.short.copyFull")}
                      </button>
                    )}
                  </div>
                  {shared && <p className="text-xs text-p01-text-muted">{t("v2.send.shareCopied")}</p>}
                  <p className={WARN}>{t(sealedShare ? "v2.send.envelopeSealed" : "v2.send.linkWarn")}</p>
                  {shortClaim && <p className={WARN} data-testid="v2-claim-short-bearer">{t("v2.short.bearer")}</p>}
                  {!sealedShare && <details className="text-xs text-p01-text-muted">
                    <summary className="cursor-pointer">{t("v2.send.rawLink")}</summary>
                    <p className="mt-1 break-all font-mono text-p01-text" data-testid="v2-claim-raw">
                      {sent.claimLink}
                    </p>
                  </details>}
                </>
              );
            })()}
          </div>
        )}
        <button
          type="button"
          className="btn-secondary w-full"
          onClick={() => {
            sentRef.current = false;
            setSent(null);
            setDirectSent(false);
            setSchedule(null);
            setCopied(false);
            setShared(false);
            setAmountText("");
            setEnvelopeNoteId(null);
            setOwnExit(null);
            setRecipientAddress("");
            setDeliveryError(false);
            setHistoryError(false);
            setToText("");
          }}
        >
          {t("v2.send.another")}
        </button>
      </div>
    );
  }

  const running = !!scheduled;
  const busy = sending || running || starting || !!withdrawing;

  if (envelopePool && !needsSetup && !syncWait && spendable === 0n && !busy && !diluted && !error && !schedule) {
    return (
      <div className="card min-w-0 space-y-4 p-4" data-testid="v2-send-card">
        <p className="font-display text-sm text-p01-text">{t("v2.send.title")}</p>
        <p role="status">{t(maturing > 0n ? "v2.send.waitForBalance" : onTopUp ? "v2.send.fundFirst" : "v2.send.receiveFirst")}</p>
        {onTopUp && <button type="button" className={PRIMARY} onClick={onTopUp}>{t("v2.app.tabTopUp")}</button>}
      </div>
    );
  }

  return (
    <div className="card min-w-0 space-y-4 p-4" data-testid="v2-send-card">
      <p className="font-display text-sm text-p01-text">{t("v2.send.title")}</p>
      {!wallet && <p className="text-xs text-p01-text-muted">{t("v2.send.notConnected")}</p>}
      {fixedEnvelope && <div>
        <EnvelopePicker notes={envelopes} numbers={envelopeNumbers} selected={selectedEnvelope?.id} onSelect={id => { setEnvelopeNoteId(id); setOwnExit(null); }} disabled={busy || !canIssueEnvelope} />
        {canIssueEnvelope && !envelopes.length && <p role="status" className="mt-1 text-xs text-p01-text-muted">
          {t(maturing > 0n ? "v2.send.waitForBalance" : "v2.send.noEnvelope")}
        </p>}
        {ownExitNote && !ownExitOpen && (
          <button type="button" className="btn-secondary mt-2 w-full" disabled={busy} data-testid="v2-own-deposit-exit"
            onClick={() => setOwnExit({ noteId: ownExitNote.id, confirmed: false })}>
            {t("v2.send.ownDepositExitButton")}
          </button>
        )}
        {ownExitOpen && ownExitNote && depositSigner && (
          <div role={ownExitConfirmed ? "status" : "alertdialog"} aria-labelledby="v2-own-deposit-title" className={`mt-2 ${WARN}`} data-testid="v2-own-deposit-warning">
            <p id="v2-own-deposit-title" className="font-medium">{t("v2.send.ownDepositExitButton")}</p>
            <p>{t("v2.send.ownDepositExitWarning")}</p>
            {ownExitAmount !== null && params && <p className="mt-1 break-all" data-testid="v2-own-deposit-detail">
              {t("v2.send.ownDepositExitDetail").replace("{amount}", formatSol(ownExitAmount)).replace("{address}", depositSigner.address).replace("{fee}", formatSol(params.F))}
            </p>}
            <div className="mt-2 flex flex-wrap gap-2">
              <button type="button" className="btn-secondary" disabled={busy} onClick={() => setOwnExit(null)} data-testid="v2-own-deposit-cancel">
                {t("v2.send.ownDepositExitCancel")}
              </button>
              {!ownExitConfirmed && <button type="button" className="btn-secondary" disabled={busy || ownExitAmount === null} data-testid="v2-own-deposit-confirm"
                onClick={() => setOwnExit({ noteId: ownExitNote.id, confirmed: true })}>
                {t("v2.send.ownDepositExitConfirm")}
              </button>}
            </div>
          </div>
        )}
        {!ownExitOpen && gross !== null && params && <p className="mt-1 text-xs text-p01-text-muted">
          {t(carried > 0n ? (direct ? "v2.send.directCarries" : "v2.send.envelopeNetCarries") : direct ? "v2.send.directNet" : "v2.send.envelopeNet")
            .replace("{face}", String(envelopeFace)).replace("{gross}", formatSol(gross)).replace("{fee}", formatSol(params.F)).replace("{carried}", formatSol(carried))}
        </p>}
        {!ownExitOpen && selectedEnvelope && params && validAddress && <p className="mt-1 text-xs text-p01-text-muted">
          {t("v2.send.envelopeReserves").replace("{prepaid}", formatSol(selectedEnvelope.feeReserve))
            .replace("{separate}", formatSol((direct ? params.F : 2n * params.F) > selectedEnvelope.feeReserve ? (direct ? params.F : 2n * params.F) - selectedEnvelope.feeReserve : 0n))}
        </p>}
        {(!canIssueEnvelope || (envelopeFace !== null && gross === null) || alert) &&
          <p role="alert" className={WARN}>{alert ?? t("v2.send.envelopeUnavailable")}</p>}
        <label htmlFor="p01-envelope-recipient" className={LABEL}>{t("v2.send.envelopeRecipient")}</label>
        <input id="p01-envelope-recipient" className={INPUT} value={recipientAddress}
          disabled={busy || !canIssueEnvelope || ownExitOpen} onChange={event => setRecipientAddress(event.target.value)}
          spellCheck={false} autoComplete="off" autoCapitalize="off" aria-invalid={!!address && !validAddress} />
        {!ownExitOpen && address && !validAddress && <p role="alert" className={WARN}>{t("v2.send.envelopeAddressInvalid")}</p>}
      </div>}
      {!fixedEnvelope && <AmountField
        id="p01-v2-amount"
        label={t("v2.send.amountLabel")}
        value={amountText}
        placeholder={t("v2.send.amountPlaceholder")}
        alert={alert}
        disabled={busy}
        onChange={setAmountText}
      />}
      {envelopeProfile && !fixedEnvelope && !canIssueEnvelope && <p role="alert" className={WARN}>{t("v2.send.envelopeUnavailable")}</p>}
      {!fixedEnvelope && maxAmount !== null && (
        <button
          type="button"
          onClick={() => setAmountText(formatSol(maxAmount))}
          disabled={busy}
          className="-mt-2 text-xs text-p01-text-muted underline underline-offset-2 hover:text-p01-cyan disabled:opacity-50"
        >
          {t("v2.send.max")}
        </button>
      )}
      <div>
        {!byLink && (
          <>
            <label htmlFor="p01-v2-to" className={LABEL}>
              {t("v2.send.toLabel")}
            </label>
            <input
              id="p01-v2-to"
              value={toText}
              onChange={(e) => setToText(e.target.value)}
              placeholder={t(envelopeProfile ? "v2.send.envelopeWithdrawalAddress" : "v2.send.toPlaceholder")}
              spellCheck={false}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              disabled={busy}
              className={INPUT}
            />
            {depositSigner && !envelopeProfile && (
              <button
                type="button"
                onClick={() => setToText(depositSigner.address)}
                disabled={busy}
                className="mt-1.5 text-xs text-p01-text-muted underline underline-offset-2 hover:text-p01-cyan disabled:opacity-50"
                data-testid="v2-to-my-wallet"
              >
                {t("v2.send.toMyWallet")}
              </button>
            )}
          </>
        )}
        {!ownExitOpen && (byLink || typedRecipient) && (
          <p className="mt-1.5 text-xs text-p01-text-dim" data-testid="v2-detected">
            {t(byLink ? (direct ? "v2.send.directLabel" : fixedEnvelope ? "v2.send.detectEnvelope" : "v2.send.detectLink") : parsed!.kind === "request" ? "v2.send.detectRequest" : parsed!.kind === "static" ? "v2.send.detectStatic" : "v2.send.detectAddress")}
          </p>
        )}
        {!ownExitOpen && byLink && !sent && !direct && (
          <p className={`mt-1.5 ${WARN}`} data-testid="v2-link-before">
            {t(fixedEnvelope ? "v2.send.envelopeBefore" : "v2.send.linkBefore")}
          </p>
        )}
        {asked > 0n && !alert && (
          <p className="mt-1.5 text-xs text-p01-text-muted">{t("v2.send.requestAmount").replace("{amount}", formatSol(asked))}</p>
        )}
        {toAddress && !ownExitTo && <p className="mt-1.5 text-xs text-p01-text-dim">{t("v2.send.toAddress")}</p>}
        {(byLink || envelopeProfile || !toText.trim() || parsed?.kind === "address") && (
          <button
            type="button"
            onClick={() => { setEnvelopeNoteId(null); setOwnExit(null); setAsLink(!byLink); }}
            disabled={busy}
            className="mt-1.5 text-xs text-p01-text-muted underline underline-offset-2 hover:text-p01-cyan disabled:opacity-50"
            data-testid="v2-by-link"
          >
            {t(fixedEnvelope ? "v2.send.envelopeWithdraw" : byLink ? "v2.send.linkBack" : envelopeProfile ? "v2.send.envelopeInstead" : "v2.send.linkInstead")}
          </button>
        )}
      </div>

      {syncWait && any.ok && recipient && (
        <p className={WARN} data-testid="v2-sync-wait">
          {t("v2.send.syncWait")}
        </p>
      )}
      {planned && "error" in planned && <p className="text-sm text-p01-red">{t("v2.send.planError").replace("{reason}", t(planned.error))}</p>}
      {plan && plan.route.route !== "v2" && <p className={WARN}>{t("v2.send.refused")}</p>}

      {envelopeProfile && !toAddress && usable?.guard.notice && !strictBlocked && (
        <p className="text-xs text-p01-text-muted" data-testid="v2-guard-notice">{t("v2.send.envelopeLowTraffic")}</p>
      )}
      {!envelopeProfile && usable && usable.guard.notice && (
        <p className="text-xs text-p01-text-muted" data-testid="v2-guard-notice">
          {t("v2.send.smallCrowd").replace("{entered}", countPhrase(t, usable.guard.crowd, "v2.send.enteredOne", "v2.send.enteredMany"))}
        </p>
      )}
      {!envelopeProfile && usable && usable.guard.notice && amountCrowd !== null && (
        <p className="text-xs text-p01-text-muted" data-testid="v2-guard-amount-notice">
          {t("v2.send.smallAmountCrowd").replace("{n}", String(amountCrowd))}
        </p>
      )}
      {strictBlocked && (
        <div className={WARN} role="status" data-testid="v2-guard-hold">
          <p className="font-medium">{t("v2.send.strictHold")}</p>
          <ul className="mt-1 list-disc pl-4">{Array.from(reasons, key => <li key={key}>{t(`v2.guardReasons.${key}`)}</li>)}</ul>
          {toAddress && <p className="mt-1">{t("v2.send.strictAvailability")}</p>}
          {toAddress && guard?.reasons.some(r => r.code === "exit-crowd" && r.blocking) && <p className="mt-1" data-testid="v2-withdrawal-waits">{t("v2.send.withdrawalWaits")}</p>}
          <button type="button" className="btn-secondary mt-2" disabled={sending} onClick={() => {
            setError(null);
            wallet?.resync?.();
            setGuardCheck(n => n + 1);
          }}>{t("v2.send.strictRecheck")}</button>
        </div>
      )}
      {!envelopeProfile && usable && held && (
        <p className={WARN} data-testid="v2-guard-hold">
          {t("v2.send.hold").replace("{entered}", countPhrase(t, usable.guard.crowd, "v2.send.enteredOne", "v2.send.enteredMany")).replace("{threshold}", String(usable.guard.threshold))}{" "}
          {usable.guard.waitSeconds === null
            ? t("v2.send.holdNoWait")
            : t("v2.send.holdWait").replace("{wait}", formatWait(usable.guard.waitSeconds))}{" "}
          {!withdrawing && t("v2.send.holdAdvice")}
        </p>
      )}
      {!envelopeProfile && usable && held && wallet?.withdraw && (
        // point 84: the short notice when few others withdrew (or entered), before the click
        <p className="text-xs text-p01-text-muted" data-testid="v2-own-cap">
          {t(usable.guard.reasons.some((r) => r.code === "exit-crowd" && r.blocking) ? "v2.send.ownCapExits" : "v2.send.ownCapCrowd")}
        </p>
      )}
      {withdrawing && (
        <p className="flex items-center gap-1.5 text-xs text-p01-cyan" role="status" data-testid="v2-own-leaving">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />{" "}
          {withdrawing.leavesBy === null
            ? t("v2.send.proving")
            : t("v2.send.ownLeaving").replace("{wait}", formatWait(Math.max(0, withdrawing.leavesBy - Math.floor(Date.now() / 1000))))}
        </p>
      )}
      {!strictBlocked && usable?.guard.youngNote && (
        <p className={WARN} data-testid="v2-young">
          {t("v2.send.young").replace("{entered}", countPhrase(t, usable.guard.crowd, "v2.send.enteredOne", "v2.send.enteredMany"))}
        </p>
      )}
      {!envelopeProfile && usable?.selfLink && needSelf && (
        <div role="alertdialog" aria-labelledby="v2-self-title" className={WARN} data-testid="v2-self-link">
          {usable.selfLink.kind === "funders-unknown" ? (
            // fix3: the funders of a deposit wallet could not be read: the check did not run, said plainly, never a pass
            <>
              <p id="v2-self-title" className="font-medium">{t("v2.links.selfUnknownTitle")}</p>
              <p>{t("v2.links.selfUnknown").replaceAll("{wallets}", (usable.selfLink.wallets ?? []).join(", ")).replaceAll("{address}", usable.selfLink.address)}</p>
            </>
          ) : (
            <>
              <p id="v2-self-title" className="font-medium">{t("v2.links.selfTitle")}</p>
              <p>{t(usable.selfLink.kind === "funder" ? "v2.links.selfFunder" : "v2.links.selfOwn").replace("{address}", usable.selfLink.address)}</p>
            </>
          )}
          <div className="mt-2 flex gap-2">
            <button type="button" className="btn-secondary" onClick={() => setToText("")}>
              {t("v2.links.selfCancel")}
            </button>
            <button type="button" className="btn-secondary" onClick={() => setConfirmed({ ...conf, key: planKey, self: true })}>
              {t("v2.links.selfConfirm")}
            </button>
          </div>
        </div>
      )}
      {!envelopeProfile && usable?.exactExit && needExact && !diluted && (
        <div role="alertdialog" aria-labelledby="v2-exact-title" className={WARN} data-testid="v2-exact-exit">
          <p id="v2-exact-title" className="font-medium">{t("v2.links.exactTitle")}</p>
          <p>{t(usable.exactExit === "equals-received" ? "v2.links.exactReceived" : "v2.links.exactNotStandard").replace("{amount}", formatSol(usable.amount))}</p>
          {usable.dilution && usable.dilution.pieces.length > 0 ? (
            <>
              <p>
                {t(usable.dilution.topUp > 0n ? "v2.links.exactShiftedUp" : "v2.links.exactShiftedDown")
                  .replace("{total}", formatSol(usable.dilution.total))
                  .replace("{spread}", formatWait(DILUTED_SPREAD_SECONDS))
                  .replace("{kept}", formatSol(usable.dilution.kept))
                  .replace("{topUp}", formatSol(usable.dilution.topUp))}
              </p>
              {usable.dilution.noOtherBalance && <p>{t("v2.links.exactAloneWarning")}</p>}
            </>
          ) : (
            <p>{t("v2.links.exactNoParts")}</p>
          )}
          <div className="mt-2 flex flex-wrap gap-2">
            {wallet?.exitDiluted && usable.dilution && usable.dilution.pieces.length > 0 && (
              <button type="button" className="btn-secondary" onClick={() => void withdrawInParts()}>
                {t("v2.links.exactParts")}
              </button>
            )}
            <button type="button" className="btn-secondary" onClick={() => setConfirmed({ ...conf, key: planKey, exact: true })}>
              {t("v2.links.exactForce")}
            </button>
          </div>
        </div>
      )}
      {diluted && (
        <p className="text-xs text-p01-cyan" role="status" data-testid="v2-diluted-state">
          {diluted.done
            ? t("v2.links.exactDone").replace("{n}", String(diluted.n))
            : diluted.k === 0
              ? t("v2.links.exactWaiting").replace("{spread}", formatWait(DILUTED_SPREAD_SECONDS))
              : t("v2.links.exactRunning").replace("{k}", String(diluted.k)).replace("{n}", String(diluted.n))}
        </p>
      )}
      {!envelopeProfile && usable?.requestTime && (
        <div className={WARN} data-testid="v2-request-time">
          <p>{t("v2.links.requestTime").replace("{deposited}", countPhrase(t, usable.requestTime.othersSince, "v2.links.depositedOne", "v2.links.depositedMany"))}</p>
          <button type="button" className="btn-secondary mt-2" onClick={() => { setToText(""); setAmountText(""); }}>
            {t("v2.links.requestWait")}
          </button>
        </div>
      )}
      {usable?.route.migration && (
        <p className={WARN} data-testid="v2-migration">
          {t("v2.send.migration")}
        </p>
      )}
      {usable && usable.abandonLamports > 0n && (
        <p className="text-xs text-p01-text-muted" data-testid="v2-abandon">
          {t("v2.send.abandon").replace("{amount}", formatSol(usable.abandonLamports))}
        </p>
      )}
      {usable && <p className="text-xs text-p01-text-dim">{t("v2.send.fee").replace("{fee}", formatSol(usable.fee))}</p>}

      {!envelopeProfile && verdict === "send" && (
        <label className="flex items-center gap-2 text-xs text-p01-text-muted">
          <input type="checkbox" checked={discreetChosen} onChange={(e) => setDiscreetChosen(e.target.checked)} disabled={sending} />
          {t("v2.send.discreetToggle")}
        </label>
      )}
      {discreet && <p className="text-xs text-p01-text-muted">{t("v2.send.discreetLine")}</p>}

      {proving && (
        <p className="flex items-center gap-1.5 text-xs text-p01-text-dim">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> {t("v2.send.proving")}
        </p>
      )}
      {prepared && !sending && !strictBlocked && <p className="text-xs text-p01-cyan">{t("v2.send.ready")}</p>}

      {feeOnly && !fixedEnvelope && !running && maxAmount !== null && (
        <div className={WARN} data-testid="v2-fee-only">
          <p>{t("v2.send.feeOnly").replace("{amount}", formatSol(maxAmount))}</p>
          <button type="button" className="btn-secondary mt-2 px-3 py-1 text-xs" onClick={() => setAmountText(formatSol(maxAmount))}>
            {t("v2.send.feeOnlyButton").replace("{amount}", formatSol(maxAmount))}
          </button>
        </div>
      )}
      {short && !running && (
        <p className={WARN} data-testid="v2-schedule-short">
          {missing > 0n ? t("v2.schedule.short").replace("{missing}", formatSol(missing)).replace("{deposit}", formatSol(toDeposit)) : t("v2.schedule.maturing")}
        </p>
      )}
      {short && !running && capFor !== undefined && walletCap && (
        <p className={WARN} data-testid="v2-schedule-redrawn">
          {t("v2.schedule.redrawn").replace("{has}", formatSol(walletCap.has)).replace("{deposit}", formatSol(toDeposit))}
        </p>
      )}
      {short && !running && topUp && topUp.length > 0 && (params?.depositFeeBps ?? 0n) > 0n && (() => {
        // the treasury fee of the deposits this send makes (founder points 30 and 34), shown before the signature
        const fee = topUp.reduce((a, d) => a + depositFee(d, params!.depositFeeBps), 0n);
        return (
          <p className="text-xs text-p01-text-muted" data-testid="v2-schedule-deposit-fee">
            {t("v2.topup.fee")
              .replace("{fee}", formatSol(fee))
              .replace("{pct}", (Number(params!.depositFeeBps) / 100).toString())
              .replace("{net}", formatSol(toDeposit - fee))}
          </p>
        );
      })()}
      {running && schedule && <ScheduleLine state={schedule} />}
      {running && schedule?.phase === "depositing" && oneTimeFunding && (
        <FundingCard funding={oneTimeFunding} onUseWallet={depositSigner ? () => (setViaWallet(true), oneTimeFunding.stop()) : null} />
      )}
      {short && !running && !starting && depositSigner && oneTimeDeposit && (
        <button type="button" className="styx-app-link text-left text-xs text-p01-text-muted hover:text-p01-cyan" onClick={() => setViaWallet((v) => !v)} data-testid="v2-deposit-route">
          {viaWallet ? t("v2.fund.useAddress") : t("v2.fund.useWallet")}
        </button>
      )}
      {!running && schedule?.phase === "cancelled" && (
        <p className="text-xs text-p01-text-muted" data-testid="v2-schedule-cancelled">
          {t("v2.schedule.cancelled")}
        </p>
      )}
      {!running && schedule?.phase === "failed" && (
        <p className="text-sm text-p01-red">{t("v2.schedule.failed").replace("{reason}", t(errorKey(schedule.error, "sendGeneric")))}</p>
      )}
      {!running && schedule?.phase === "failed" && isBackupRefusal(schedule.error) && <FreshBackupButton onDone={startSchedule} />}

      {running ? (
        schedule?.phase !== "leaving" && (
          <button type="button" className="btn-secondary w-full" onClick={() => scheduled?.cancel()} data-testid="v2-schedule-cancel">
            {t("v2.schedule.cancel")}
          </button>
        )
      ) : short ? (
        <button type="button" onClick={startSchedule} disabled={!scheduleReady || needsSetup || starting} aria-busy={starting || undefined} className={PRIMARY}>
          {t("v2.schedule.button")}
        </button>
      ) : withdrawing ? (
        <button type="button" className="btn-secondary w-full" onClick={() => withdrawing.ctl.abort()} data-testid="v2-own-cancel">
          {t("v2.schedule.cancel")}
        </button>
      ) : !envelopeProfile && held && wallet?.withdraw ? (
        <button type="button" onClick={() => void withdrawHeld()} disabled={!canWithdraw} className={PRIMARY} data-testid="v2-own-withdraw">
          {t("v2.send.withdraw")}
        </button>
      ) : (
        <button type="button" onClick={() => void submit()} disabled={!canSend} aria-busy={sending || undefined} className={PRIMARY} data-testid={ownExitTo ? "v2-own-deposit-send" : undefined}>
          {sending && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
          {ownExitTo ? t("v2.send.ownDepositExitButton") : discreet ? t("v2.send.buttonDiscreet") : t("v2.send.button")}
        </button>
      )}
      {running && <p className="text-xs text-p01-text-dim">{t("v2.schedule.keepOpen")}</p>}
      {sending && processing && (
        <p className="text-xs text-p01-text-dim" role="status" data-testid="v2-still-processing">
          {t("v2.send.stillProcessing")}
        </p>
      )}
      {sending && catchingUp && !processing && (
        <p className="text-xs text-p01-text-dim" role="status" data-testid="v2-catching-up">
          {t(envelopeProfile ? "v2.send.strictCatchingUp" : "v2.send.catchingUp")}
        </p>
      )}
      {wallet &&
        (route?.oblivious && (route.notice ?? "").includes("Tor") ? (
          <p className="text-xs text-p01-text-dim" data-testid="v2-route">
            {t("v2.send.routeTor")}
          </p>
        ) : (
          // a shorter page (founder 2026-10-07): one short line, the rest folded under it
          <details className="text-xs text-p01-text-dim" data-testid="v2-route">
            <summary className="cursor-pointer">{t(route?.oblivious ? "v2.send.routeShortPrivate" : "v2.send.routeShortPlain")}</summary>
            {/* point 86: sealed reads only when the read route says so; otherwise the line of the site's plain proxy */}
            <p className="mt-1">{t(!route?.oblivious ? "v2.send.routePlain" : route.reads === "ohttp" ? "v2.send.routePrivate" : "v2.send.routePrivateSiteReads")}</p>
          </details>
        ))}
      {error && <p className="text-sm text-p01-red">{error}</p>}
      {error && backupRefused && <FreshBackupButton onDone={() => void submit()} />}
      {setupOpen && setup && <SetupDialog setup={setup} onClose={() => setSetupOpen(false)} />}
    </div>
  );
}

/** Where a scheduled send stands, in one line. */
function ScheduleLine({ state }: { state: ScheduleState }) {
  const t = useT();
  let text = "";
  if (state.phase === "depositing" && state.nextInSeconds !== undefined)
    // WP10f item 2: the next door of one wallet waits 1 to 6 hours (several at once would show the amount)
    text = t("v2.schedule.nextDeposit").replace("{n}", String(state.n)).replace("{count}", String(state.count)).replace("{wait}", formatWait(state.nextInSeconds));
  else if (state.phase === "depositing") text = t("v2.schedule.depositing").replace("{n}", String(state.n)).replace("{count}", String(state.count));
  else if (state.phase === "waiting" && state.reason === "deposit")
    // point 82: a send waits only for the protocol, the next checkpoint holding its deposit
    text = state.waitSeconds === null ? t("v2.schedule.waitingDeposit") : t("v2.schedule.waitingDepositIn").replace("{wait}", formatWait(state.waitSeconds, state.waitMinSeconds));
  else if (state.phase === "waiting")
    text = state.waitSeconds === null ? t("v2.schedule.waitingUnknown") : t("v2.schedule.waiting").replace("{wait}", formatWait(state.waitSeconds));
  else if (state.phase === "leaving") text = t("v2.schedule.leaving");
  if (!text) return null;
  return (
    <p className="flex items-center gap-1.5 text-xs text-p01-cyan" data-testid="v2-schedule-state" role="status">
      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> {text}
    </p>
  );
}

function safe<T>(f: () => T): T | null {
  try {
    return f();
  } catch {
    return null;
  }
}
