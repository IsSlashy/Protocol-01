"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import QRCode from "react-qr-code";
import { useT } from "@/i18n";
import { usePayV2 } from "@/lib/pay-v2/wire";
import type { ForceHeld, PaymentPlan, PreparedPayment, SendResult, Payee } from "@/lib/pay-v2/core";
import { checkFreeAmount, EXIT_GRID_LAMPORTS, formatSol, parseRecipient, requestAmount } from "@/lib/pay-v2/amount";
import SuccessBurst from "../SuccessBurst";
import { errorKey, isBackupRefusal } from "@/lib/pay-v2/errors";
import { depositPieces, doorBudget, missingFor, scheduleSend, type Scheduled, type ScheduleState } from "@/lib/pay-v2/scheduled";
import { depositFee, EXIT_SPREAD_SECONDS, OWN_EXIT_CAP_MAX_SECONDS } from "@protocol-01/pool-core";
import { linkMinimum } from "@protocol-01/pool-core/link-floor";
import { AmountField, countPhrase, formatWait, INPUT, LABEL, PRIMARY, WARN } from "./parts";
import SetupDialog from "./SetupDialog";
import { FreshBackupButton } from "./FreshBackup";
import FundingCard from "./OneTimeFunding";
import { claimShareMessage, claimShareUrl } from "@/lib/pay-v2/claimLink";
import { useShortLink, useShortLinkPaste } from "@/lib/pay-v2/shortLink";
import { forceHeldFor, moneyHeld, queueWords, refusedRequest, requestRefused } from "@/lib/pay-v2/hold";
import { seeRequest } from "@/lib/pay-v2/requestSight";
import HoldLine from "./HoldLine";
import ForceSendDialog from "./ForceSendDialog";

/** WP10d point 58: the first standard part leaves at a random moment of this span (the page stays open) */
export const DILUTED_SPREAD_SECONDS = EXIT_SPREAD_SECONDS;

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
 *  - The hold on money just added (founder D39 and D42 to D64; lib/pay-v2/hold.ts): a payment, or since D50 the
 *    user's own withdrawal, that the hold holds shows the hold line ("held" and no count by default, D54; the count
 *    only once its detail is unfolded; or the request case), the arrival estimate, and ONE button, "Send when ready"
 *    (D63: the queue, one click and no dialog; the scheduled send keeps it, sends nothing meanwhile and sends it by
 *    itself when the hold ends, while Styx is open on this device). A payment to someone else is never forced (D64):
 *    no "Send now" anywhere. The user's own withdrawal (the connected wallet, an own deposit wallet) has one more
 *    control, "Take it back now", inside the unfolded detail only, behind the own-money dialog. Money added after a
 *    request cannot pay that request: no queue is offered then (waiting never helps), nor a deposit to pay it in one go.
 *    While the hold holds and is not forced, no count of wallets is drawn anywhere on this card (part 5, review F2).
 *    The one withdrawal the hold does not hold is the one to the wallet that made the deposit (D60), which shows the
 *    exit guard's screen with its 12 minute limit, as money past its hold does.
 */
export default function FreeAmountSend({
  onBusyChange,
  initialTo,
  initialAmount,
  initialAsLink,
}: {
  onBusyChange?: (busy: boolean) => void;
  /** filled in from a /pay link (founder 2026-10-07): the request or Styx address, and the amount a request names */
  initialTo?: string;
  initialAmount?: string;
  /** Send opens as a claim link (an SDK frame's payment opened on styx.cash, lib/embed/intent.ts) */
  initialAsLink?: boolean;
}) {
  const t = useT();
  const { wallet, setup, depositSigner, oneTimeDeposit } = usePayV2();
  // Option d (founder pick 2026-10-15; wallet-2026-11-04): a send's deposits go from a one-time address funded by a
  // Solana Pay request, by default; the connected wallet's own deposit is the fallback the user picks
  const [viaWallet, setViaWallet] = useState(false);
  const depositor = viaWallet && depositSigner ? depositSigner : (oneTimeDeposit?.source ?? depositSigner);
  const oneTimeFunding = depositor && depositor === oneTimeDeposit?.source ? oneTimeDeposit.funding : null;
  const [scheduled, setScheduled] = useState<Scheduled | null>(null);
  const [schedule, setSchedule] = useState<ScheduleState | null>(null);
  // whom the running scheduled send pays (after a reload the form is empty: the saved send knows)
  const [scheduledTo, setScheduledTo] = useState<Payee | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const [amountText, setAmountText] = useState(initialAmount ?? "");
  const [toText, setToText] = useState(initialTo ?? "");
  const [asLink, setAsLink] = useState(initialAsLink ?? false);
  const [copied, setCopied] = useState(false);
  const [shared, setShared] = useState(false);
  const [discreetChosen, setDiscreetChosen] = useState(false);
  const [prepared, setPrepared] = useState<PreparedPayment | null>(null);
  const [proving, setProving] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [backupRefused, setBackupRefused] = useState(false);
  const [sent, setSent] = useState<SendResult | null>(null);
  // founder 2026-10-16: a link payment's short link first once made (/r#...), the full link kept beside it
  const shortClaim = useShortLink("claim", sent?.claimLink ?? null);
  const [fullCopied, setFullCopied] = useState(false);
  const sentRef = useRef(false);
  // sdkv2-2026-10-17: set before a send starts, so no clean-up cancels the prepared payment the send holds (the SDK
  // frame's r2 and r5 runs: a clean-up during the send cancelled its proof; here a wallet view replaced mid-send would)
  const sendingRef = useRef(false);

  const params = useMemo(() => safe(() => wallet?.poolParams() ?? null), [wallet]);
  // The core's events (a deposit confirmed, a note ready, a payment landed) refresh the balance shown.
  const [tick, setTick] = useState(0);
  useEffect(() => wallet?.on(() => setTick((n) => n + 1)), [wallet]);
  // fix-2026-10-11 D1: the relayer was slow to answer the hand-over: still processing, never "unavailable"
  const [processing, setProcessing] = useState(false);
  useEffect(() => wallet?.on((e) => e.kind === "stillProcessing" && setProcessing(true)), [wallet]);
  // w1fix-2026-10-17: the relayer is catching up with the pool and kept nothing; the core sends it again by itself
  const [catchingUp, setCatchingUp] = useState(false);
  useEffect(() => wallet?.on((e) => e.kind === "relayerCatchingUp" && setCatchingUp(true)), [wallet]);
  const balance = useMemo(() => safe(() => wallet?.balance() ?? null), [wallet, tick, sent]);
  const spendable = balance ? balance.v2.ready + balance.v1.lamports : null;
  const maturing = balance ? balance.v2.maturing.reduce((s, n) => s + n.v, 0n) : 0n;

  // founder 2026-10-16: a pasted short link (/r#...) becomes the long link it holds, a request or a Styx address
  useShortLinkPaste(toText, (payload) => /^(request|address)=/.test(payload) && setToText(`${window.location.origin}/pay#${payload}`));
  const parsed = parseRecipient(toText);
  // D45, D47: the wallet learns of a request as soon as this screen shows it (kept on the device only), so money added
  // from then on counts as added after it, whatever the user does next
  // Repair 2026-11-19 (security review M1): also with NO balance open. The page then keeps the first sight itself (a
  // salted hash and a time, lib/pay-v2/requestSight.ts) and hands it to the balance once one is open.
  const seenRequest = parsed?.kind === "request" ? parsed.text : null;
  useEffect(() => {
    if (seenRequest) seeRequest(wallet, seenRequest);
  }, [wallet, seenRequest]);
  // A payment link (WP10e point 63) needs no recipient: the wallet draws the link's one-time key.
  const byLink = asLink;
  const recipient: Payee | null = byLink ? { kind: "claim" } : parsed;
  const toAddress = recipient?.kind === "address";
  const limits = {
    fee: params?.F ?? 0n,
    // privacy-2026-11 fix 10: a payment link carries at least the link minimum, so its claim keeps something after F
    min: toAddress ? (params?.V_exit ?? 0n) : byLink && params ? linkMinimum(params) : (params?.V_min ?? 0n),
    grid: toAddress ? EXIT_GRID_LAMPORTS : undefined,
  };
  const any = checkFreeAmount(amountText, { ...limits, spendable: null });
  const needsSetup = !!setup && safe(() => setup.state()) !== "ready";
  // Hotfix 2026-10-07: until the first sync of an open balance ends, its notes read as empty, so nothing is planned
  // (a plan would offer a deposit the user may not need); the screen says it waits.
  const syncWait = !needsSetup && !!wallet?.syncState && safe(() => wallet.syncState!().everSynced) !== true;
  // Above the private balance with a wallet to deposit from: no refusal, a scheduled send (point 21).
  const short = !syncWait && any.ok && spendable !== null && any.lamports + limits.fee > spendable && !!wallet && !!depositor;
  const check = short || syncWait ? any : checkFreeAmount(amountText, { ...limits, spendable });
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
  if (!check.ok && check.reason !== "empty") {
    alert = t(byLink && check.reason === "belowMin" ? "v2.send.linkBelowMin" : `v2.send.${check.reason}`).replace("{min}", formatSol(limits.min));
  } else if (toText.trim() && !recipient) {
    alert = t("v2.send.toInvalid");
  } else if (check.ok && asked > 0n && asked !== check.lamports) {
    alert = t("v2.send.requestMismatch").replace("{amount}", formatSol(asked));
  }

  // The plan's whole input as one string, so the plan is redone only when the payment itself changes.
  // a running scheduled send carries the payment alone: no second, direct plan once its deposit lands
  // (repair 2026-11-19, C2: nor while the sent card shows: a payment that left is not planned or proved again)
  const planKey = check.ok && recipient && !alert && !short && !syncWait && !scheduled && !sent ? JSON.stringify({ a: check.lamports.toString(), to: recipient }) : null;
  // a held payment is planned again every 30 s (the scheduler's own pace; local, no read), so its line follows the pool
  const [holdTick, setHoldTick] = useState(0);
  const planned = useMemo((): { plan: PaymentPlan } | { error: string } | null => {
    if (!wallet || !planKey) return null;
    const { a, to } = JSON.parse(planKey) as { a: string; to: Payee };
    try {
      // the first sight the page kept of this request goes with the plan itself (an effect would come after it)
      const seenAt = to.kind === "request" ? seeRequest(wallet, to.text) : undefined;
      return { plan: wallet.planPayment({ to, amountLamports: BigInt(a), source: "auto", ...(seenAt !== undefined ? { requestSeenAt: seenAt } : {}) }) };
    } catch (e) {
      return { error: t(errorKey(e, "generic")) };
    }
  }, [wallet, planKey, t, holdTick]);

  // The first send on this device opens the create or unlock dialog (point 8) once the payment is fully typed.
  const scheduleReady = short && !!recipient && !alert;
  useEffect(() => {
    if (needsSetup && (planKey || scheduleReady)) setSetupOpen(true);
  }, [needsSetup, planKey, scheduleReady]);
  const route = safe(() => wallet?.route?.() ?? null);
  const plan = planned && "plan" in planned ? planned.plan : null;
  const usable = plan && plan.route.route === "v2" ? plan : null;
  const verdict = usable?.guard.verdict ?? null;
  // Point 82 (founder 2026-10-07): the SENDER never waits. The core gives every send the verdict 'send', with the
  // notice when the crowd is small (the receiver could match it by time); the user's OWN withdrawal (to the
  // connected wallet, an earlier exit wallet, or a deposit wallet or its funders) can still be held by the exit guard,
  // and only it carries the exact-amount check and the shifted withdrawal (pool-core wallet/core.ts guardFor,
  // linkChecks). Since the hold (D39), a payment to someone else from money just added is held too; so is, since the
  // repair of 2026-11-19, a payout to an earlier exit wallet or a funder (they may be somebody else's); and since D50
  // (founder 2026-11-19) the user's own withdrawal as well: no payout of money just added leaves at a time limit.
  const held = verdict === "hold";
  // The hold on money just added (D39 to D50): it holds every payment and every payout. `holdView` is what the screen
  // may show of it. `ownHeld`: a payout the exit guard alone holds (money past its hold, or received money): it keeps
  // the screen of point 84 and its time limit. `ownPayout`: the user's own withdrawal, for the words only.
  const holdView = moneyHeld(usable);
  const ownHeld = held && !holdView;
  const ownPayout = usable?.guard.ownExit === "own";
  // D60 (founder 2026-11-27): a withdrawal to the wallet that made every deposit now in its hold. The core does not
  // hold it (holdView is null) and the exit guard's screen shows, with one sentence of its own and no count: the
  // balance is under a hold meanwhile, and a count beside it is what D54 keeps off the default screen
  const exempt = usable?.guard.holdExempt === "deposit-wallet";
  // D49: held with the public crowd at or above its threshold: it waits for a count chosen in secret
  const secretCount = !!usable && usable.guard.crowd >= usable.guard.threshold;
  const ownCapExits = !!usable && usable.guard.reasons.some((r) => r.code === "exit-crowd" && r.blocking);
  // D39: the sentence the dialog handed back, for ONE plan, by its id (repair 2026-11-19, reviews C1, C2 and sec H2):
  // the core binds a forced send to a plan id and so does this screen. A plan made again for any reason (a new amount
  // or payee, the same payment typed again, the wallet view re-created, a language switch) has another id and shows
  // the held block again: nothing leaves on an old confirmation. Cleared once sent, at "send another", and whenever
  // the plan on screen is no longer the one confirmed.
  // The wallet view that made the plan is part of the binding: a view made again starts with nothing confirmed.
  const [forced, setForced] = useState<{ planId: string; by: object; sentence: string } | null>(null);
  const forcedOn = !!holdView && !!usable && !!wallet && !!forced && forced.planId === usable.id && forced.by === wallet && !!forceHeldFor(usable, forced.sentence, "send");
  const planId = usable?.id ?? null;
  useEffect(() => {
    setForced((f) => (f && (f.planId !== planId || f.by !== wallet) ? null : f));
  }, [planId, wallet]);
  // held and not forced: nothing is proved, nothing is sent
  const waits = held && !forcedOn;
  // D63: the queue. A held payment that waiting can make ready is queued with one click; D65 (open, the interim): not
  // a request that money added after it would pay (pool-core requestFunding decides)
  const queueable = !!holdView && !refusedRequest(holdView);
  // D63: the arrival estimate, from public data only (pool-core holdEstimate); read again with the held plan
  const estimate = useMemo(
    () => (holdView && usable && wallet?.holdEstimate ? safe(() => wallet.holdEstimate!({ amountLamports: usable.amount })) : null),
    [wallet, usable, holdView],
  );
  const [forceDialog, setForceDialog] = useState<"send" | "scheduled" | null>(null);
  const holdPolling = !!holdView && !forcedOn;
  useEffect(() => {
    if (!holdPolling) return;
    const timer = setInterval(() => setHoldTick((n) => n + 1), 30_000);
    return () => clearInterval(timer);
  }, [holdPolling]);
  // Repair 2026-11-19 (correctness review L6): money added or moved in while a payment is typed here (the Add money
  // tab, an older note's move) changes what holds it. The plan is made again at those events of the core, so a
  // payment that was ready shows the held block at once, not a Send button the core then refuses. Never during a send.
  useEffect(
    () =>
      wallet?.on((e) => {
        if (REPLAN_EVENTS.has(e.kind) && !sendingRef.current && !sentRef.current) setHoldTick((n) => n + 1);
      }),
    [wallet],
  );
  // Point 87: the funders whose deposits could cover the amount plus fees (the guard's crowd check, the sender included);
  // when few, the receiver could also find the sender by the amount. A notice only, no hold.
  const amountCrowd = usable?.guard.reasons.find((r) => r.code === "crowd" && r.blocking && r.crowd !== undefined)?.crowd ?? null;

  // WP10d points 54 and 58: an exit back to the user's own wallets, or an exact exit that its amount gives away, is
  // built only after the user accepted the plain warning (per payment: a new amount or address asks again)
  const [confirmed, setConfirmed] = useState<{ key: string | null; self: boolean; exact: boolean }>({ key: null, self: false, exact: false });
  const conf = confirmed.key === planKey ? confirmed : { key: planKey, self: false, exact: false };
  const needSelf = !!usable?.selfLink && !conf.self;
  const needExact = !needSelf && !!usable?.exactExit && !conf.exact;
  const blocked = needSelf || needExact;
  const [diluted, setDiluted] = useState<{ n: number; k: number; startsAt: number | null; done: boolean } | null>(null);

  useEffect(() => {
    if (!wallet || !usable || waits || blocked) return;
    let cancelled = false;
    let pp: PreparedPayment | null = null;
    setError(null);
    setProving(true);
    // D39: a forced send is prepared with the core's forceHeld, built from the sentence the dialog handed back
    const forceHeld = forcedOn && forced ? forceHeldFor(usable, forced.sentence, "send") : null;
    const opts =
      conf.self || conf.exact || forceHeld
        ? { confirmSelfLink: conf.self || undefined, confirmExactExit: conf.exact || undefined, ...(forceHeld ? { forceHeld } : {}) }
        : undefined;
    (opts ? wallet.prepare(usable, opts) : wallet.prepare(usable))
      .then((p) => {
        if (cancelled) return p.cancel();
        pp = p;
        setPrepared(p);
      })
      .catch((e) => !cancelled && setError(t("v2.send.planError").replace("{reason}", t(errorKey(e, "generic")))))
      .finally(() => !cancelled && setProving(false));
    return () => {
      cancelled = true;
      if (pp && !sentRef.current && !sendingRef.current) pp.cancel();
      setPrepared(null);
      setProving(false);
    };
  }, [wallet, usable, t, blocked, waits, forcedOn, conf.self, conf.exact]);

  async function withdrawInParts() {
    if (!wallet?.exitDiluted || !usable || usable.to.kind !== "address" || !usable.dilution) return;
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

  const discreet = verdict === "discreet" || (verdict === "send" && discreetChosen);
  const canSend = !!wallet && !!prepared && !!usable && !waits && !sending && !alert && !blocked && !diluted;

  // Point 84 (founder 2026-10-07): a held own withdrawal leaves at the latest 12 minutes after the click. The
  // core's withdraw waits for the exit guard until a time limit it draws (8 to 12 minutes); nothing is proved or sent
  // while it waits, and Cancel stops it.
  const [withdrawing, setWithdrawing] = useState<{ leavesBy: number | null; ctl: AbortController } | null>(null);
  const canWithdraw = !!wallet?.withdraw && !!usable && usable.to.kind === "address" && ownHeld && !sending && !alert && !blocked && !diluted && !withdrawing;

  // `forceHeld` (repair 2026-11-19, sec H1): a payout to an address paid before, or to a funder, that the hold holds
  // AND the exit guard holds. Forced from the dialog, it still waits for the exit guard, at most its time limit.
  async function withdrawHeld(forceHeld?: ForceHeld | null) {
    if (!wallet?.withdraw || !usable || usable.to.kind !== "address") return;
    if (forceHeld === undefined ? !canWithdraw : !forceHeld || sending || !!alert || blocked || !!diluted || !!withdrawing) return;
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
        ...(forceHeld ? { forceHeld } : {}),
        signal: ctl.signal,
        onHold: (h) => setWithdrawing((w) => (w ? { ...w, leavesBy: h.leavesBy } : w)),
      });
      sentRef.current = true;
      setSent(result);
    } catch (e) {
      if (!ctl.signal.aborted) setError(t("v2.send.failed").replace("{reason}", t(errorKey(e, "sendGeneric"))));
    } finally {
      setWithdrawing(null);
      onBusyChange?.(false);
      // review F5: the core takes one confirmation for one withdrawal. A forced withdrawal that stopped or failed used
      // its plan up: the payment is planned again, so the next "Send now" confirms a plan the core still takes
      if (forceHeld && !sentRef.current) setHoldTick((n) => n + 1);
    }
  }

  async function submit() {
    // (C2: nothing is sent once this payment left, whatever calls this)
    if (!wallet || !prepared || !usable || waits || sending || sent || sentRef.current) return;
    setSending(true);
    onBusyChange?.(true);
    setError(null);
    setBackupRefused(false);
    setProcessing(false);
    setCatchingUp(false);
    sendingRef.current = true;
    try {
      const result = await wallet.send(prepared, { mode: discreet ? "discreet" : "immediate" });
      sentRef.current = true;
      setForced(null);
      setSent(result);
    } catch (e) {
      setError(t("v2.send.failed").replace("{reason}", t(errorKey(e, "sendGeneric"))));
      setBackupRefused(isBackupRefusal(e));
    } finally {
      sendingRef.current = false;
      setSending(false);
      onBusyChange?.(false);
    }
  }

  // D39: "Send now" in the dialog is the send itself: once the forced payment is prepared it leaves. ONE automatic
  // send per confirmation (repair 2026-11-19, C1 and C2): the mark is the confirmation itself, not the prepared
  // payment, so a payment prepared again under the same confirmation is never sent by this effect a second time, and
  // nothing is sent once the payment left. A failure leaves the Send button, as for any payment.
  const forcedSent = useRef<object | null>(null);
  useEffect(() => {
    if (!forcedOn || !forced || !prepared || sending || sent || sentRef.current || forcedSent.current === forced) return;
    forcedSent.current = forced;
    void submit();
  }, [forcedOn, forced, prepared, sending, sent]);

  const startingRef = useRef(false);
  // merge-2026-11-08 repair: while a press reads the wallet's balance, the route (option d) and the payment are frozen
  // (no route switch shown, the fields and the button locked), and the press starts only what it was made for
  const [starting, setStarting] = useState(false);
  const pressNow = useRef({ depositor, key: "" });
  pressNow.current = { depositor, key: `${any.ok ? any.lamports : ""}|${byLink ? "link" : toText.trim()}` };
  async function startSchedule() {
    if (!wallet || !depositor || !scheduleReady || !any.ok || !recipient || scheduled || needsSetup || startingRef.current) return;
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
    runSchedule(recipient, any.lamports, pieces);
  }

  // A scheduled send saved before a reload resumes once the wallet is open: what was deposited stays deposited, so it
  // only waits for the guard (pieces []).
  const resumed = useRef(false);
  useEffect(() => {
    // (it deposits nothing, so it needs no deposit route: a send held for days resumes on a device with none connected)
    if (resumed.current || !wallet?.scheduleStore || needsSetup || syncWait || scheduled || sent) return;
    resumed.current = true;
    void wallet.scheduleStore
      .load()
      .then((saved) => {
        if (!saved) return;
        // part 6 (part 5's defect 3): the fields show the payment that waits, not an empty form beside it
        showSaved(saved.to, BigInt(saved.amountLamports));
        runSchedule(saved.to, BigInt(saved.amountLamports), [], saved.confirm);
      })
      .catch(() => {});
  }, [wallet, needsSetup, syncWait]);

  // Part 5 (review of part 4, note c: verified, real). When this screen goes away, or its wallet view is replaced
  // (the wallet disconnected, another one connected), a scheduled send that waits here was left running on a balance
  // that closes: its next look failed, and its end CLEARED the saved send, so the send the user left to wait was gone
  // at the next visit, with nothing said. The run is now stopped when the screen or its wallet goes, and a run
  // stopped that way keeps its saved copy: the next open of that balance resumes it. A send that already left, or
  // that the user cancelled, clears it as before.
  const runRef = useRef<Scheduled | null>(null);
  const dropped = useRef(new WeakSet<Scheduled>());
  useEffect(
    () => () => {
      const run = runRef.current;
      if (run) {
        dropped.current.add(run);
        run.cancel();
      }
      // the next wallet view resumes its own saved send
      resumed.current = false;
    },
    [wallet],
  );

  /** the saved send's payment in the fields (they are locked while it runs) */
  function showSaved(to: Payee, amountLamports: bigint) {
    setAmountText(formatSol(amountLamports));
    if (to.kind === "claim") {
      setAsLink(true);
      return;
    }
    setAsLink(false);
    setToText(to.kind === "address" ? to.address : to.text);
  }

  // `confirm` (D50): the plain warnings accepted on this screen for a payout left to wait under the hold (the user's
  // own withdrawal waits like any payment); kept with the saved send so that a reload does not lose them
  function runSchedule(to: Payee, amountLamports: bigint, pieces: bigint[], confirm?: { self?: boolean; exact?: boolean }) {
    const accepted = confirm?.self || confirm?.exact ? { ...(confirm.self ? { self: true } : {}), ...(confirm.exact ? { exact: true } : {}) } : undefined;
    const signer = depositor ?? (pieces.length === 0 ? NO_DEPOSIT : null);
    if (!wallet || !signer) return;
    setError(null);
    onBusyChange?.(true);
    void wallet.scheduleStore?.save({ to, amountLamports: amountLamports.toString(), ...(accepted ? { confirm: accepted } : {}) }).catch(() => {});
    let last: ScheduleState["phase"] | null = null;
    const run = scheduleSend({
      wallet,
      signer,
      to,
      amountLamports,
      pieces,
      ...(accepted ? { confirm: accepted } : {}),
      onState: (state) => {
        last = state.phase;
        setSchedule(state);
        if (state.phase === "sent") {
          sentRef.current = true;
          setSent({ planId: "scheduled", attempts: 1, slot: state.slot, claimLink: state.claimLink });
        }
      },
    });
    runRef.current = run;
    setScheduled(run);
    setScheduledTo(to);
    void run.done.finally(() => {
      if (runRef.current === run) runRef.current = null;
      // (note c: not when this screen dropped it by going away: its saved copy is what resumes it)
      if (!(dropped.current.has(run) && last === "cancelled")) void wallet.scheduleStore?.clear().catch(() => {});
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
                    <div className="shrink-0 bg-white p-2" data-testid="v2-claim-qr">
                      <QRCode value={url} size={128} level="L" />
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
                  <p className={WARN}>{t("v2.send.linkWarn")}</p>
                  {shortClaim && <p className={WARN} data-testid="v2-claim-short-bearer">{t("v2.short.bearer")}</p>}
                  <details className="text-xs text-p01-text-muted">
                    <summary className="cursor-pointer">{t("v2.send.rawLink")}</summary>
                    <p className="mt-1 break-all font-mono text-p01-text" data-testid="v2-claim-raw">
                      {sent.claimLink}
                    </p>
                  </details>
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
            setForced(null);
            setSent(null);
            setSchedule(null);
            setCopied(false);
            setShared(false);
            setAmountText("");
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
  // D47: a request paid in one go (money added now, after the request) is never ready for it; since D64 nothing sends
  // it before, so it cannot be paid that way at all. D65 (open, the interim): pool-core requestFunding refuses it, so
  // it is said before any deposit, and no button deposits for it
  const oneGoRequest = short && missing > 0n && !!wallet?.moneyHold && requestRefused({ request: recipient?.kind === "request", addsMoney: true });

  return (
    <div className="card min-w-0 space-y-4 p-4" data-testid="v2-send-card">
      <p className="font-display text-sm text-p01-text">{t("v2.send.title")}</p>
      {!wallet && <p className="text-xs text-p01-text-muted">{t("v2.send.notConnected")}</p>}
      <AmountField
        id="p01-v2-amount"
        label={t("v2.send.amountLabel")}
        value={amountText}
        placeholder={t("v2.send.amountPlaceholder")}
        alert={alert}
        disabled={busy}
        onChange={setAmountText}
      />
      {maxAmount !== null && (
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
              placeholder={t("v2.send.toPlaceholder")}
              spellCheck={false}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              disabled={busy}
              className={INPUT}
            />
            {depositSigner && (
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
        {(byLink || parsed) && (
          <p className="mt-1.5 text-xs text-p01-text-dim" data-testid="v2-detected">
            {t(byLink ? "v2.send.detectLink" : parsed!.kind === "request" ? "v2.send.detectRequest" : parsed!.kind === "static" ? "v2.send.detectStatic" : "v2.send.detectAddress")}
          </p>
        )}
        {byLink && !sent && (
          <p className={`mt-1.5 ${WARN}`} data-testid="v2-link-before">
            {t("v2.send.linkBefore")}
          </p>
        )}
        {asked > 0n && !alert && (
          <p className="mt-1.5 text-xs text-p01-text-muted">{t("v2.send.requestAmount").replace("{amount}", formatSol(asked))}</p>
        )}
        {toAddress && <p className="mt-1.5 text-xs text-p01-text-dim">{t("v2.send.toAddress")}</p>}
        {(byLink || !toText.trim() || parsed?.kind === "address") && (
          <button
            type="button"
            onClick={() => setAsLink(!byLink)}
            disabled={busy}
            className="mt-1.5 text-xs text-p01-text-muted underline underline-offset-2 hover:text-p01-cyan disabled:opacity-50"
            data-testid="v2-by-link"
          >
            {byLink ? t("v2.send.linkBack") : t("v2.send.linkInstead")}
          </button>
        )}
      </div>

      {syncWait && any.ok && recipient && (
        <p className={WARN} data-testid="v2-sync-wait">
          {t("v2.send.syncWait")}
        </p>
      )}
      {planned && "error" in planned && <p className="text-sm text-p01-red">{t("v2.send.planError").replace("{reason}", planned.error)}</p>}
      {plan && plan.route.route !== "v2" && <p className={WARN}>{t("v2.send.refused")}</p>}

      {usable && usable.guard.notice && (
        <p className="text-xs text-p01-text-muted" data-testid="v2-guard-notice">
          {t("v2.send.smallCrowd").replace("{entered}", countPhrase(t, usable.guard.crowd, "v2.send.enteredOne", "v2.send.enteredMany"))}
        </p>
      )}
      {usable && usable.guard.notice && amountCrowd !== null && (
        <p className="text-xs text-p01-text-muted" data-testid="v2-guard-amount-notice">
          {t("v2.send.smallAmountCrowd").replace("{n}", String(amountCrowd))}
        </p>
      )}
      {usable && holdView && !forcedOn && !running && !withdrawing && (
        // D63: held by the hold on money just added. The line, the estimate, and below ONE button that queues it. D64:
        // the user's own withdrawal alone has "Take it back now", inside the unfolded detail, never in this default
        <div className="space-y-2" data-testid="v2-money-hold">
          <p className="text-sm text-p01-text" data-testid="v2-money-hold-title">
            {t(refusedRequest(holdView) ? "hold.send.requestTitle" : ownPayout ? "hold.send.heldTitleOwn" : "hold.send.heldTitle")}
          </p>
          <HoldLine
            view={holdView}
            payment
            alone={!toAddress}
            estimateHow={queueable}
            takeBack={ownPayout && queueable && !blocked && !alert ? { label: t("hold.own.takeBack"), onPress: () => setForceDialog("send") } : undefined}
          />
          {queueable && (
            <p className="text-xs text-p01-text-muted" data-testid="v2-hold-estimate">
              {queueWords(t, holdView, estimate)?.estimate}
            </p>
          )}
        </div>
      )}
      {forcedOn && !sending && (
        // the user's own withdrawal taken back (D64): before the send it leaves by itself once proved, and "Stop" takes
        // the choice back. After a send that failed: what was chosen, the way back, and the Send button to try again
        <div className={WARN} data-testid="v2-hold-forced">
          <p>{t(error ? "hold.send.forcedChosenOwn" : "hold.send.forcedReadyOwn")}</p>
          <button type="button" className="btn-secondary mt-2 px-3 py-1 text-xs" onClick={() => setForced(null)} data-testid="v2-hold-forced-undo">
            {t(error ? "hold.send.forcedUndo" : "hold.send.forcedStop")}
          </button>
        </div>
      )}
      {usable && ownHeld && (
        <p className={WARN} data-testid="v2-guard-hold">
          {/* D49: an own withdrawal can be held with the public crowd at or above its threshold (it then waits for a
              count chosen in secret). Copy review M5 (2026-11-19): ONE sentence there, with the time limit read from
              the core: the sentence with the two numbers, an "expected wait" and "few wallets entered" would each be
              false or say that the secret count is above the public one. An address paid before, or a funder
              (security review H1), is not called "your own wallet". */}
          {exempt ? (
            t("hold.own.exempt").replace("{minutes}", OWN_CAP_MINUTES)
          ) : secretCount ? (
            t(usable.guard.ownExit === "linked" ? "hold.own.heldLinked" : "hold.own.held").replace("{minutes}", OWN_CAP_MINUTES)
          ) : (
            <>
              {t("v2.send.hold").replace("{entered}", countPhrase(t, usable.guard.crowd, "v2.send.enteredOne", "v2.send.enteredMany")).replace("{threshold}", String(usable.guard.threshold))}{" "}
              {usable.guard.waitSeconds === null ? t("v2.send.holdNoWait") : t("v2.send.holdWait").replace("{wait}", formatWait(usable.guard.waitSeconds))}{" "}
              {!withdrawing && t("v2.send.holdAdvice")}
            </>
          )}
        </p>
      )}
      {usable && ownHeld && wallet?.withdraw && (ownCapExits || (!secretCount && !exempt)) && (
        // point 84: the short notice when few others withdrew (or entered), before the click. Not the "few wallets
        // entered" one when the public crowd is at or above its threshold: it would be false (M5)
        <p className="text-xs text-p01-text-muted" data-testid="v2-own-cap">
          {t(ownCapExits ? "v2.send.ownCapExits" : "v2.send.ownCapCrowd")}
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
      {usable?.guard.youngNote && !exempt && !(holdView && !forcedOn) && (
        // Review F2 (part 5): never while the hold holds this payment and it is not forced. This line carries a count
        // of wallets ("3 wallets entered since") and "under an hour ago": beside "held" it put, on the default state
        // of the card, what D54 keeps under the fold, also in the request case where the hold line has no count on
        // purpose. D60: nor beside an exempt withdrawal (the balance is under a hold then). A forced send shows it
        // again with the notice: the user chose to send, and is told how small the crowd is.
        <p className={WARN} data-testid="v2-young">
          {t("v2.send.young").replace("{entered}", countPhrase(t, usable.guard.crowd, "v2.send.enteredOne", "v2.send.enteredMany"))}
        </p>
      )}
      {usable?.selfLink && needSelf && (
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
      {usable?.exactExit && needExact && !diluted && (
        <div role="alertdialog" aria-labelledby="v2-exact-title" className={WARN} data-testid="v2-exact-exit">
          <p id="v2-exact-title" className="font-medium">{t("v2.links.exactTitle")}</p>
          <p>{t(usable.exactExit === "equals-received" ? "v2.links.exactReceived" : "v2.links.exactNotStandard").replace("{amount}", formatSol(usable.amount))}</p>
          {holdView ? (
            // review F4 (part 5): a withdrawal in parts cannot be forced and the core refuses it at once while the hold
            // holds: it is not offered, and the line says why. The exact amount stays, then the hold's two buttons
            <p data-testid="v2-exact-parts-held">{t("hold.send.partsHeld")}</p>
          ) : usable.dilution && usable.dilution.pieces.length > 0 ? (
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
            {wallet?.exitDiluted && !holdView && usable.dilution && usable.dilution.pieces.length > 0 && (
              <button type="button" className="btn-secondary" onClick={() => void withdrawInParts()} data-testid="v2-exact-parts">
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
      {usable?.requestTime && !refusedRequest(usable.guard.hold) && (
        // copy review H2 (2026-11-19): not beside the hold's own request line, which says that waiting will not help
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

      {verdict === "send" && (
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
      {prepared && !sending && <p className="text-xs text-p01-cyan">{t("v2.send.ready")}</p>}

      {feeOnly && !running && maxAmount !== null && (
        <div className={WARN} data-testid="v2-fee-only">
          <p>{t("v2.send.feeOnly").replace("{amount}", formatSol(maxAmount))}</p>
          <button type="button" className="btn-secondary mt-2 px-3 py-1 text-xs" onClick={() => setAmountText(formatSol(maxAmount))}>
            {t("v2.send.feeOnlyButton").replace("{amount}", formatSol(maxAmount))}
          </button>
        </div>
      )}
      {short && !running && (
        <p className={WARN} data-testid="v2-schedule-short">
          {/* copy review H1 (2026-11-19): a request paid in one go never "leaves by itself": said in one voice. Part 6 (p5
              defect 2): under the hold, the short line no longer says "when the guard allows" above the hold's own line */}
          {missing > 0n
            ? t(oneGoRequest ? "hold.send.shortRequest" : wallet?.moneyHold ? "hold.send.shortHeld" : "v2.schedule.short").replace("{missing}", formatSol(missing)).replace("{deposit}", formatSol(toDeposit))
            : t(wallet?.moneyHold ? "hold.send.maturingHeld" : "v2.schedule.maturing")}
        </p>
      )}
      {short && !running && missing > 0n && wallet?.moneyHold && (
        // D45, D47: said before the deposit, never after: the money this send adds is held, and never ready for a request
        <p className={WARN} data-testid="v2-schedule-hold">
          {t(oneGoRequest ? "hold.send.oneGoRequest" : "hold.send.oneGo")}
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
      {running && schedule?.phase === "waiting" && schedule.reason === "hold" && (
        // D63: queued. The estimate, the hold's fold (its line only for old money, D59), Cancel below. D64: "Take it
        // back now" only for the user's own withdrawal, inside the unfolded detail
        <div className="space-y-2" data-testid="v2-schedule-held">
          {!refusedRequest(schedule.hold) && (
            <p className="text-xs text-p01-text-muted" data-testid="v2-queue-estimate">
              {queueWords(t, schedule.hold, schedule.estimate)?.estimate}
            </p>
          )}
          <HoldLine
            view={schedule.hold}
            payment
            lineless
            estimateHow={!refusedRequest(schedule.hold)}
            alone={scheduledTo ? scheduledTo.kind !== "address" : !toAddress}
            takeBack={schedule.ownExit === "own" && !refusedRequest(schedule.hold) ? { label: t("hold.own.takeBack"), onPress: () => setForceDialog("scheduled") } : undefined}
          />
        </div>
      )}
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
        // D64 with D47: money added now would come after the request and never be ready for it, and nothing sends it
        // before: no button that deposits for it (reading (a) of hold part 6, a founder question)
        oneGoRequest ? null : (
          <button type="button" onClick={startSchedule} disabled={!scheduleReady || needsSetup || starting} aria-busy={starting || undefined} className={PRIMARY}>
            {t("v2.schedule.button")}
          </button>
        )
      ) : withdrawing ? (
        <button type="button" className="btn-secondary w-full" onClick={() => withdrawing.ctl.abort()} data-testid="v2-own-cancel">
          {t("v2.schedule.cancel")}
        </button>
      ) : ownHeld && wallet?.withdraw ? (
        <button type="button" onClick={() => void withdrawHeld()} disabled={!canWithdraw} className={PRIMARY} data-testid="v2-own-withdraw">
          {t("v2.send.withdraw")}
        </button>
      ) : holdView && !forcedOn ? (
        // D63: one click, no dialog: the scheduled send keeps it and sends it by itself when the hold ends
        queueable ? (
          <button
            type="button"
            className={PRIMARY}
            onClick={() => recipient && usable && runSchedule(recipient, usable.amount, [], conf)}
            disabled={busy || !!alert || blocked}
            data-testid="v2-hold-queue"
          >
            {t(ownPayout ? "hold.queue.buttonOwn" : "hold.queue.button")}
          </button>
        ) : null
      ) : (
        <button type="button" onClick={() => void submit()} disabled={!canSend} aria-busy={sending || undefined} className={PRIMARY}>
          {sending && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
          {discreet ? t("v2.send.buttonDiscreet") : t("v2.send.button")}
        </button>
      )}
      {running && !(schedule?.phase === "waiting" && schedule.reason === "hold" && refusedRequest(schedule.hold)) && (
        // queued: the one note of the wait, in one short plain line (D63: a browser wallet cannot send while closed).
        // Held after the request: nothing leaves by itself, and the line above already says so
        <p className="text-xs text-p01-text-dim" data-testid="v2-schedule-note">
          {t(schedule?.phase === "waiting" && schedule.reason === "hold" ? "hold.queue.open" : "v2.schedule.keepOpen")}
        </p>
      )}
      {sending && processing && (
        <p className="text-xs text-p01-text-dim" role="status" data-testid="v2-still-processing">
          {t("v2.send.stillProcessing")}
        </p>
      )}
      {sending && catchingUp && !processing && (
        <p className="text-xs text-p01-text-dim" role="status" data-testid="v2-catching-up">
          {t("v2.send.catchingUp")}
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
      {forceDialog === "send" && holdView && ownPayout && (
        // D64: the user's own withdrawal alone (the connected wallet, an own deposit wallet), from the unfolded detail
        <ForceSendDialog
          old={holdView.oldMoney === true}
          kind="own"
          exitWaitMinutes={usable?.guard.exitHeld ? OWN_CAP_MINUTES : undefined}
          onClose={() => setForceDialog(null)}
          onConfirm={(sentence) => {
            setForceDialog(null);
            if (!usable) return;
            // a withdrawal the exit guard holds as well: the forced send goes through the withdrawal, which waits for
            // that guard at most its time limit
            if (usable.guard.exitHeld && wallet?.withdraw) return void withdrawHeld(forceHeldFor(usable, sentence, "send"));
            if (wallet) setForced({ planId: usable.id, by: wallet, sentence });
          }}
        />
      )}
      {forceDialog === "scheduled" && scheduled && schedule?.phase === "waiting" && schedule.reason === "hold" && schedule.ownExit === "own" && (
        // review F3: the words come from the waiting send's own state (no plan exists on the screen while it runs)
        <ForceSendDialog
          old={schedule.hold?.oldMoney === true}
          kind="own"
          exitWaitMinutes={schedule.exitHeld ? OWN_CAP_MINUTES : undefined}
          onClose={() => setForceDialog(null)}
          onConfirm={(sentence) => {
            scheduled.forceNow(sentence, "scheduled");
            setForceDialog(null);
          }}
        />
      )}
    </div>
  );
}

/** the own withdrawal's time limit in minutes, read from the core (never written in a sentence) */
const OWN_CAP_MINUTES = String(OWN_EXIT_CAP_MAX_SECONDS / 60);

/** the core's events after which a typed payment is planned again: money on its way in, landed, or moved from v1 */
const REPLAN_EVENTS: ReadonlySet<string> = new Set(["depositSent", "depositConfirmed", "migrationSent"]);

/** A send that only waits (no deposit left to make) never calls its signer. */
const NO_DEPOSIT = {
  address: "",
  sendDeposit: async (): Promise<string> => {
    throw new Error("no deposit in a send that only waits");
  },
};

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
  else if (state.phase === "waiting" && state.reason === "hold")
    // D39 to D49: held by the hold on money just added; no wait is said, the wallet gives none on purpose
    text = t(refusedRequest(state.hold) ? "hold.send.waitingAfterRequest" : "hold.queue.line");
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
