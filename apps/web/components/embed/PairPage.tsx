"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { Loader2 } from "lucide-react";
import { partnerBalanceWords } from "@protocol-01/pool-core/keys";
import { localKeyFromSignature, unlockMessage } from "@protocol-01/pool-core/local-key";
import { useT } from "@/i18n";
import { WalletProvider } from "@/components/WalletProvider";
import { PRIMARY, WARN } from "@/components/pay/v2/parts";
import { usePayV2 } from "@/lib/pay-v2/wire";
import { queueWords, refusedRequest, requestRefused } from "@/lib/pay-v2/hold";
import { errorKey } from "@/lib/pay-v2/errors";
import { checkFreeAmount, formatSol, parseRecipient, requestAmount } from "@/lib/pay-v2/amount";
import { DEPOSIT_FEE_MARGIN_LAMPORTS, doorBudget, scheduleSend, type Scheduled, type ScheduleState } from "@/lib/pay-v2/scheduled";
import { formatWait, INPUT, LABEL } from "@/components/pay/v2/parts";
import { fundingPlan, newChainId, type FundingPlan } from "@/lib/embed/funding";
import { isStyxV2 } from "@/lib/pay-v2/switch";
import { acceptFund, acceptPaired, fundedMessage, pairMessage, readPairFragment, walletMessage, type PairAsk } from "@/lib/embed/pairing";
import { Ferry } from "./Ferry";
import HoldLine from "@/components/pay/v2/HoldLine";
import { seeRequest } from "@/lib/pay-v2/requestSight";

const PayV2Live = dynamic(() => import("@/lib/v2/live/PayV2Live"), { ssr: false });

/** how long "Done" stays before the tab closes itself */
export const CLOSE_AFTER_MS = 1_500;

/**
 * /embed/pair#pair=<id>.<nonce> (sdkv2-2026-10-17, founder pick "a styx.cash tab, once"): the one light, first-party
 * screen a partner frame opens. The wallet connects and signs once (the same signature /app asks, so the same private
 * balance opens); the partner balance's words are derived from it and posted to the frame that opened this tab, to
 * styx.cash's origin alone (lib/embed/pairing.ts); then, when the frame asks, this tab pays exactly what the partner
 * balance lacks from the user's own balance (a private pool payment); then it closes itself. Nothing is shown of any
 * words, and nothing reaches the partner's page.
 */
export default function PairPage() {
  const t = useT();
  const [ask] = useState<PairAsk | null>(() => readPairFragment(window.location.hash));
  const opener = useRef<Window | null>((window.opener as Window | null) ?? null);
  useEffect(() => {
    // the ask leaves the address bar and the history entry once read
    if (window.location.hash) window.history.replaceState(null, "", window.location.pathname);
  }, []);
  const ok = isStyxV2() && !!ask && !!opener.current;
  return (
    <div className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 p-5" data-testid="pair-page">
      <p className="font-display text-base text-p01-text">Styx</p>
      {!ok ? (
        <div className="card space-y-2 p-4" data-testid="pair-refused">
          <p className="text-sm text-p01-text">{t("v2.pairPage.refused")}</p>
        </div>
      ) : (
        <div className="card space-y-3 p-4">
          <p className="text-sm text-p01-text">{t(ask!.purpose === "wallet" ? "v2.pairPage.walletTitle" : "v2.pairPage.title").replace("{name}", ask!.integrator.name)}</p>
          <WalletProvider network="devnet">
            <PairFlow ask={ask!} opener={opener.current!} />
          </WalletProvider>
        </div>
      )}
      <p className="text-xs text-p01-text-dim">{t("v2.embed.devnet")}</p>
    </div>
  );
}

function PairFlow({ ask, opener }: { ask: PairAsk; opener: Window }) {
  const t = useT();
  const { connection } = useConnection();
  const { publicKey, connected, signMessage, signTransaction, signAllTransactions, wallets, select } = useWallet();
  const [localKey, setLocalKey] = useState<Uint8Array | null>(null);
  const [signing, setSigning] = useState(false);
  const owner = publicKey?.toBase58() ?? null;
  useEffect(() => setLocalKey(null), [owner]);

  /** the private balance's own signature, the one /app asks (pool-core unlockMessage): it moves no funds */
  const open = useCallback(async (): Promise<boolean> => {
    if (!publicKey || !signMessage) return false;
    setSigning(true);
    try {
      const sig = await signMessage(new TextEncoder().encode(unlockMessage({ domain: window.location.origin, address: publicKey.toBase58() })));
      const k = localKeyFromSignature(sig, publicKey.toBase58());
      sig.fill(0);
      setLocalKey(k);
      return true;
    } catch {
      return false;
    } finally {
      setSigning(false);
    }
  }, [publicKey, signMessage]);

  if (!connected || !publicKey) {
    const installed = wallets.filter((w) => w.readyState === "Installed" && !/protocol\s*01/i.test(w.adapter.name));
    return (
      <div className="space-y-2" data-testid="pair-connect">
        <p className="text-xs text-p01-text-muted">{t("v2.pairPage.connect").replace("{name}", ask.integrator.name)}</p>
        {installed.length === 0 && (
          <p className={WARN} data-testid="pair-no-wallet">
            {t("v2.pairPage.noWallet").replace("{name}", ask.integrator.name)}
          </p>
        )}
        {installed.map((w) => (
          <button key={w.adapter.name} type="button" className="btn-secondary w-full" onClick={() => select(w.adapter.name)}>
            {w.adapter.name}
          </button>
        ))}
      </div>
    );
  }
  if (!localKey) {
    return (
      <div className="space-y-2" data-testid="pair-sign">
        <p className="text-xs text-p01-text-muted">{t("v2.pairPage.signLine")}</p>
        <button type="button" className={PRIMARY} onClick={() => void open()} disabled={signing || !signMessage} data-testid="pair-sign-button">
          {signing && <Ferry size="1.375rem" />}
          {t("v2.pairPage.sign")}
        </button>
      </div>
    );
  }
  return (
    <PayV2Live owner={publicKey} connection={connection} signOne={signTransaction ?? null} signAll={signAllTransactions ?? null} localKey={localKey} openWithSignature={open} signing={signing}>
      {ask.purpose === "wallet" ? (
        <WalletBridge ask={ask} opener={opener} owner={publicKey.toBase58()} />
      ) : (
        <PairBridge ask={ask} opener={opener} walletLamports={() => connection.getBalance(publicKey).then(BigInt)} />
      )}
    </PayV2Live>
  );
}

type Phase = { kind: "opening" | "linking" | "paired" | "done" } | { kind: "funding"; request: string; min: bigint } | { kind: "failed"; reason: string };

/** Inside the user's open balance: derive, hand over, then pay what the frame asks, then close. */
export function PairBridge({ ask, opener, walletLamports }: { ask: PairAsk; opener: Window; walletLamports?: () => Promise<bigint> }) {
  const t = useT();
  const { privateBalance } = usePayV2();
  const [phase, setPhase] = useState<Phase>({ kind: "opening" });
  const name = ask.integrator.name;
  const ready = !!privateBalance && !privateBalance.cannotOpen && !privateBalance.signToOpen;
  const started = useRef(false);
  // a funding running here (deposits, the wait, the payment leaving): the frame's "nothing more" does not close the tab
  // under it; a new amount it asks is shown once the run stops (framedesign-2026-10-20)
  const funding = useRef(false);

  // once, as soon as the user's balance is open (its words are on the device; no sync is needed)
  useEffect(() => {
    if (!ready || started.current) return;
    started.current = true;
    setPhase({ kind: "linking" });
    void privateBalance!.words().then(
      (words) => {
        const partner = partnerBalanceWords(words, ask.integrator.id);
        words.fill("");
        opener.postMessage(pairMessage(ask, partner), window.location.origin);
        partner.fill("");
      },
      (e) => setPhase({ kind: "failed", reason: t(errorKey(e, "generic")) }),
    );
  }, [ready, privateBalance, ask, opener, t]);

  useEffect(() => {
    const ctx = { opener, origin: window.location.origin, nonce: ask.nonce };
    const onMessage = (e: MessageEvent) => {
      const m = { origin: e.origin, source: e.source, data: e.data };
      if (acceptPaired(m, ctx)) return setPhase((p) => (p.kind === "linking" ? { kind: "paired" } : p));
      const f = acceptFund(m, ctx);
      if (f === null && funding.current) return;
      if (f !== undefined) setPhase(f ? { kind: "funding", request: f.request, min: f.min } : { kind: "done" });
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [ask.nonce, opener]);

  useEffect(() => {
    if (phase.kind !== "done") return;
    const timer = setTimeout(() => window.close(), CLOSE_AFTER_MS);
    return () => clearTimeout(timer);
  }, [phase.kind]);

  if (privateBalance?.cannotOpen) return <p className={WARN}>{t("v2.pairPage.cannotOpen")}</p>;
  if (phase.kind === "failed") return <p className="text-sm text-p01-red">{t("v2.pairPage.failed").replace("{reason}", phase.reason)}</p>;
  if (phase.kind === "done")
    return (
      <p className="text-sm text-p01-cyan" data-testid="pair-done">
        {t("v2.pairPage.done").replace("{name}", name)}
      </p>
    );
  if (phase.kind === "funding")
    return (
      <FundStep
        request={phase.request}
        min={phase.min}
        name={name}
        walletLamports={walletLamports}
        onBusy={(b) => (funding.current = b)}
        onDone={() => {
          // the payment left: the frame says its funds are landing instead of offering Top up again (lisavideo f2)
          opener.postMessage(fundedMessage(ask.nonce), window.location.origin);
          setPhase({ kind: "done" });
        }}
      />
    );
  return (
    <p className="flex items-center gap-1.5 text-xs text-p01-text-muted" role="status" data-testid="pair-working">
      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> {t(phase.kind === "opening" ? "v2.pairPage.opening" : "v2.pairPage.linking").replace("{name}", name)}
    </p>
  );
}

/**
 * framedesign-2026-10-20 (founder: the partner balance withdraws to the user's own wallet): the wallet ask. Once the
 * user's own balance is open, the connected wallet's self-link on its record (one of its deposit wallets or a funder of
 * one, WP10d point 54) goes to the frame that asked, with the address, to styx.cash's origin alone; then the tab closes.
 * The frame warns of a self-link before any withdrawal.
 */
export function WalletBridge({ ask, opener, owner }: { ask: PairAsk; opener: Window; owner: string }) {
  const t = useT();
  const { wallet, privateBalance } = usePayV2();
  const ready = !!wallet && !!privateBalance && !privateBalance.cannotOpen && !privateBalance.signToOpen;
  const [sent, setSent] = useState(false);
  useEffect(() => {
    if (!ready || sent) return;
    const link = safe(() => wallet!.selfLinkFor?.(owner) ?? null);
    opener.postMessage(walletMessage(ask.nonce, owner, link ? link.kind : null), window.location.origin);
    setSent(true);
  }, [ready, sent, wallet, owner, opener, ask.nonce]);
  useEffect(() => {
    if (!sent) return;
    const timer = setTimeout(() => window.close(), CLOSE_AFTER_MS);
    return () => clearTimeout(timer);
  }, [sent]);
  if (privateBalance?.cannotOpen) return <p className={WARN}>{t("v2.pairPage.cannotOpen")}</p>;
  if (sent)
    return (
      <p className="text-sm text-p01-cyan" data-testid="pair-wallet-done">
        {t("v2.pairPage.walletDone").replace("{name}", ask.integrator.name).replace("{tail}", owner.slice(-4))}
      </p>
    );
  return (
    <p className="flex items-center gap-1.5 text-xs text-p01-text-muted" role="status" data-testid="pair-working">
      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> {t("v2.pairPage.opening")}
    </p>
  );
}

/**
 * r3 and r4 (2026-10-17): the tab reused /app's whole send form; its scheduled send failed in a minute (a 0.01 SOL
 * door from a wallet holding 0.0100 SOL) and the form fell back to an empty send with a small error below. Now one
 * step: one amount and one button. sdkux-2026-10-17 (founder): the user chooses the amount, the shortfall `min` by
 * default and at least; what the user's balance lacks is deposited first as ONE door (lib/embed/funding.ts), in this
 * tab, one wallet signature, never in the partner's frame; what the door brings beyond the payment stays in the user's
 * balance, said before the click. The wallet's SOL is checked before and a shortfall said plainly; each stage is shown;
 * a stop says why, with one "Try again". Nothing is saved for /app to resume later: a tab closed mid-way pays nothing,
 * and the frame asks again.
 *
 * framedesign-2026-10-20 (founder decision: several deposits in a row, an explicit choice per funding): when one door
 * does not cover it, two doors go one right after the other, each its own wallet signature; the plan (the deposits and
 * their sizes, the fees) and ONE warning line are on the screen before the button, and only the plan the user saw is
 * the plan that runs. A maximum is said as a maximum: beyond what two doors add, the tab says by how much to lower the
 * amount, here or in the partner's card. Between the deposits the user may stop; what was deposited stays in the
 * user's balance, and a retry deposits the rest under the same chained funding.
 *
 * The hold on money just added (founder D39 and D42 to D49): this payment goes from the user's own balance into the
 * partner balance's request, so it is held like any payment while money just added is in its hold, and a deposit made
 * here comes after that request (D47: never ready for it). Nothing of it reaches the partner's page.
 * Part 6 (D63, D64, founder 2026-11-28): this pays a request, so it is never forced (pool-core refuses it too). Held,
 * it is queued and leaves by itself when the hold ends, while this tab is open, with its arrival estimate (public
 * data only) and Stop. D65 (founder 2026-11-28, OPEN; the interim, reading (a)): a plan that deposits first, while
 * the hold is on, has no button, and the line before it says that the money must already be in the Styx balance
 * before starting here; pool-core requestFunding decides it, this tab only asks.
 */
export function FundStep(props: { request: string; min: bigint; name: string; walletLamports?: () => Promise<bigint>; onBusy?: (busy: boolean) => void; onDone: () => void }) {
  const { request, min, name, walletLamports, onBusy, onDone } = props;
  const t = useT();
  const { wallet, depositSigner } = usePayV2();
  const [text, setText] = useState(() => formatSol(min));
  const [state, setState] = useState<ScheduleState | { phase: "idle" } | { phase: "checking" } | { phase: "low"; has: bigint; needs: bigint }>({ phase: "idle" });
  const run = useRef<Scheduled | null>(null);
  useEffect(() => () => run.current?.cancel(), []);
  // one funding at a time, held before the first await: a second click in the same batch still sees this draw's
  // button (verify6 probe P3); let go when a run stops, so Try again starts the next
  const starting = useRef(false);
  // the chained funding confirmed in this tab (pool-core deposit's `chain`), and the doors its run counts
  const chain = useRef<string | null>(null);
  const doorsInRun = useRef(0);
  // r8 (2026-10-17): drawn again at every event of the core (a sync that ends among them), else a funding asked before
  // the user's balance finished its first sync kept its button disabled for good
  const [, setTick] = useState(0);
  useEffect(() => wallet?.on(() => setTick((n) => n + 1)), [wallet]);
  const synced = !!wallet && (wallet.syncState?.().everSynced ?? true);
  // D45, D47: the wallet learns of the partner balance's request as soon as this tab shows it (kept on the device only)
  // Repair 2026-11-19 (security review M1): also before the balance is open or synced (the page keeps the sight and
  // hands it over, lib/pay-v2/requestSight.ts), and a request the partner's frame hands over later in this page counts
  // as seen when its first one was: a frame that asks again does not make the money added meanwhile look older.
  useEffect(() => {
    seeRequest(synced ? wallet : null, request, { group: `partner:${name}` });
  }, [wallet, synced, request, name]);
  const params = synced ? safe(() => wallet!.poolParams()) : null;
  const check = checkFreeAmount(text, { spendable: null, fee: params?.F ?? 0n, min });
  const busy = !["idle", "failed", "low", "cancelled"].includes(state.phase);
  useEffect(() => {
    onBusy?.(busy);
  }, [busy, onBusy]);
  // the frame asks again when the partner's amount changes: the field follows, unless a funding is running
  const shownMin = useRef(min);
  useEffect(() => {
    if (busy || shownMin.current === min) return;
    shownMin.current = min;
    setText(formatSol(min));
  }, [min, busy]);
  // said before a click only: while funding, the same plan read from the moving balance would say "nothing is
  // deposited" right after the deposit landed (devnet r3)
  // privacy-2026-11 fix 2: the core draws the door; once the click read the wallet's SOL, the draw stays within it
  const [walletCap, setWalletCap] = useState<{ a: bigint; cap: bigint; has: bigint } | null>(null);
  const capFor = walletCap && check.ok && walletCap.a === check.lamports ? walletCap.cap : undefined;
  const plan: FundingPlan | null = synced && check.ok && !busy ? safe(() => fundingPlan(wallet!, check.lamports, capFor)) : null;
  // two doors now, or one more door of a chained funding already started here: deposits close together, warned of
  const chained = plan?.kind === "doors" || (plan?.kind === "door" && chain.current !== null);
  // beyond what two doors add, and beyond even the shortfall: the partner's amount must come down
  const tooLargeThere = plan?.kind === "too-large" && min > plan.reach;

  async function start() {
    if (starting.current || !wallet || !depositSigner || !check.ok || !plan) return;
    starting.current = true;
    const to = parseRecipient(request);
    // the frame asks with an open request of its own balance: the amount is the user's, never one the request names
    if (!to || to.kind !== "request" || requestAmount(request) !== 0n) {
      starting.current = false;
      return setState({ phase: "failed", error: new Error("request"), deposited: false });
    }
    setState({ phase: "checking" });
    try {
      // planned again at the click, on the balance as it is now; a plan other than the one on the screen is drawn
      // first, never signed unseen (two deposits never start without their warning shown)
      const now = fundingPlan(wallet, check.lamports, capFor);
      if (!samePlan(now, plan)) {
        starting.current = false;
        return setState({ phase: "idle" });
      }
      if (now.kind === "too-large") throw Object.assign(new Error("no deposit fits"), { code: "deposit" });
      const pieces = now.kind === "door" ? [now.door] : now.kind === "doors" ? now.doors : [];
      if (pieces.length > 0 && walletLamports) {
        const needs = pieces.reduce((s, d) => s + d + DEPOSIT_FEE_MARGIN_LAMPORTS, 0n);
        const has = await walletLamports();
        if (has < needs && capFor === undefined) {
          // privacy-2026-11 fix 2: a smaller door of the draw fits what the wallet holds: drawn again within it and
          // shown; the next press runs it (never a plan other than the one on the screen)
          const budget = doorBudget(has, pieces.length)!;
          const again = budget > 0n ? safe(() => fundingPlan(wallet, check.lamports, budget)) : null;
          const fits = again && (again.kind === "door" ? [again.door] : again.kind === "doors" ? again.doors : null);
          if (again && fits && !samePlan(again, now) && fits.reduce((s, d) => s + d + DEPOSIT_FEE_MARGIN_LAMPORTS, 0n) <= has) {
            starting.current = false;
            setWalletCap({ a: check.lamports, cap: budget, has });
            return setState({ phase: "idle" });
          }
        }
        if (has < needs) {
          starting.current = false;
          return setState({ phase: "low", has, needs });
        }
      }
      if (now.kind === "doors" && chain.current === null) chain.current = newChainId();
      doorsInRun.current = pieces.length;
      run.current = scheduleSend({
        wallet,
        signer: depositSigner,
        to,
        amountLamports: now.amount,
        pieces,
        ...(chain.current !== null && pieces.length > 0 ? { chain: chain.current } : {}),
        onState: (st) => {
          if (st.phase === "failed" || st.phase === "cancelled") starting.current = false;
          setState(st);
          if (st.phase === "sent") onDone();
        },
      });
    } catch (e) {
      starting.current = false;
      setState({ phase: "failed", error: e, deposited: false });
    }
  }

  let line: string | null = null;
  if (state.phase === "checking") line = t("v2.pairPage.fundChecking");
  else if (state.phase === "depositing") line = t("v2.schedule.depositing").replace("{n}", String(state.n)).replace("{count}", String(state.count));
  else if (state.phase === "waiting" && state.reason === "hold") line = t(refusedRequest(state.hold) ? "hold.send.waitingAfterRequest" : "hold.queue.line");
  else if (state.phase === "waiting")
    line = state.waitSeconds === null ? t("v2.schedule.waitingDeposit") : t("v2.schedule.waitingDepositIn").replace("{wait}", formatWait(state.waitSeconds, state.waitMinSeconds));
  else if (state.phase === "leaving") line = t("v2.schedule.leaving");
  // the shortfall is the minimum, and only it is called "at least"
  const amountWrong = !check.ok && check.reason !== "empty" ? (check.reason === "belowMin" ? t("v2.pairPage.fundBelowMin").replace("{min}", formatSol(min)) : t(`v2.send.${check.reason}`)) : null;
  // a chained run stopped, or failed, part of the way: what was deposited, said (a failure: with why the next stopped,
  // in place of the plain failure line, whose "nothing was sent" is the next deposit's alone)
  const made = state.phase === "cancelled" || state.phase === "failed" ? (state.deposits ?? 0) : 0;
  const partway = doorsInRun.current > 1 && made > 0 && (state.phase === "cancelled" || made < doorsInRun.current);
  const reason = state.phase === "failed" ? t(errorKey(state.error, "sendGeneric")) : "";
  // held by the hold: the wait has no end to show, so the user can always stop it (what was deposited stays theirs)
  const heldNow = state.phase === "waiting" && state.reason === "hold" ? (state.hold ?? null) : null;
  // D65 (open, the interim): queueWords gives nothing for a request that money added after it would pay
  const queued = heldNow ? queueWords(t, heldNow, state.phase === "waiting" ? state.estimate : null) : null;
  // D65 (open, the interim): a plan that deposits first would pay this request with money added after it; pool-core
  // requestFunding refuses that, so no button deposits for it while the hold is on
  const depositBlocked = (plan?.kind === "door" || plan?.kind === "doors") && !!wallet?.moneyHold && requestRefused({ request: true, addsMoney: true });
  const canStop = (state.phase === "depositing" && state.count > 1) || (state.phase === "waiting" && (chain.current !== null || !!heldNow));
  return (
    <div className="space-y-2" data-testid="pair-fund" data-phase={state.phase}>
      <p className="text-xs text-p01-text-muted">{t("v2.pairPage.fund").replace("{name}", name).replace("{min}", formatSol(min))}</p>
      {!synced && <p className="text-xs text-p01-text-muted">{t("v2.pairPage.opening")}</p>}
      <label className="block space-y-1">
        <span className={LABEL}>{t("v2.pairPage.fundAmount")}</span>
        <input className={INPUT} inputMode="decimal" autoComplete="off" value={text} onChange={(e) => setText(e.target.value)} disabled={busy} data-testid="pair-fund-amount" />
      </label>
      {amountWrong && (
        <p className={WARN} data-testid="pair-fund-amount-wrong">
          {amountWrong}
        </p>
      )}
      {plan?.kind === "from-balance" && (
        <p className="text-xs text-p01-text-muted" data-testid="pair-fund-plan">
          {t("v2.pairPage.fundFromBalance")}
        </p>
      )}
      {plan?.kind === "door" && (
        <p className="text-xs text-p01-text-muted" data-testid="pair-fund-plan">
          {t("v2.pairPage.fundDoor").replace("{door}", formatSol(plan.door)).replace("{keeps}", formatSol(plan.keeps))}
          {plan.fee > 0n && <> {t("v2.pairPage.fundDoorFee").replace("{fee}", formatSol(plan.fee))}</>}
        </p>
      )}
      {plan?.kind === "doors" && (
        <div className="space-y-1" data-testid="pair-fund-doors">
          <p className="text-xs text-p01-text-muted" data-testid="pair-fund-plan">
            {t("v2.pairPage.fundDoors")
              .replace("{n}", String(plan.doors.length))
              .replace("{sizes}", plan.doors.map((d) => formatSol(d)).join(" + "))
              .replace("{keeps}", formatSol(plan.keeps))}
          </p>
          {plan.fee > 0n && <p className="text-xs text-p01-text-dim">{t("v2.pairPage.fundDoorsFee").replace("{fee}", formatSol(plan.fee))}</p>}
        </div>
      )}
      {capFor !== undefined && walletCap && plan && (plan.kind === "door" || plan.kind === "doors") && !busy && (
        <p className={WARN} data-testid="pair-fund-redrawn">
          {t("v2.schedule.redrawn")
            .replace("{has}", formatSol(walletCap.has))
            .replace("{deposit}", formatSol(plan.kind === "door" ? plan.door : plan.doors.reduce((s, d) => s + d, 0n)))}
        </p>
      )}
      {(plan?.kind === "door" || plan?.kind === "doors") && wallet?.moneyHold && (
        // D45, D47: before the click, never after: money added here is held, and never ready for this request
        <p className={WARN} data-testid="pair-fund-hold">
          {t("hold.pair.deposit").replaceAll("{name}", name)}
        </p>
      )}
      {chained && (
        <p className="text-xs text-p01-yellow" role="note" data-testid="pair-fund-warn">
          {t("v2.pairPage.fundDoorsWarn")}
        </p>
      )}
      {plan?.kind === "too-large" && (
        <p className={WARN} data-testid="pair-fund-too-large">
          {tooLargeThere
            ? t("v2.pairPage.fundTooLargePartner").replace("{reach}", formatSol(plan.reach)).replace("{name}", name).replace("{diff}", formatSol(min - plan.reach))
            : t("v2.pairPage.fundTooLargeHere").replace("{reach}", formatSol(plan.reach))}
        </p>
      )}
      {!busy &&
        (tooLargeThere ? (
          // the amount is the partner's to change: back to its card (this tab closes); the frame asks again from there
          <button type="button" className={PRIMARY} onClick={() => window.close()} data-testid="pair-fund-back">
            {t("v2.pairPage.fundBack").replace("{name}", name)}
          </button>
        ) : (
          <button
            type="button"
            className={PRIMARY}
            disabled={!synced || !wallet || !depositSigner || !plan || plan.kind === "too-large" || depositBlocked}
            onClick={() => void start()}
            data-testid="pair-fund-button"
          >
            {state.phase === "failed" || state.phase === "low"
              ? t("v2.pairPage.fundAgain")
              : plan?.kind === "doors"
                ? t("v2.pairPage.fundDoorsButton").replace("{amount}", formatSol(plan.amount)).replace("{name}", name).replace("{n}", String(plan.doors.length))
                : t("v2.pairPage.fundButton").replace("{amount}", check.ok ? formatSol(check.lamports) : text.trim() || "0").replace("{name}", name)}
          </button>
        ))}
      {line && (
        // founder 2026-10-20: the deposit's wait is the ferryman's, larger here than in the partner's frame
        <p className="flex items-center gap-3 text-xs text-p01-cyan" role="status" data-testid="pair-fund-state">
          <Ferry size="3rem" />
          <span>{line}</span>
        </p>
      )}
      {heldNow && (
        <div className="space-y-2" data-testid="pair-fund-held">
          {queued && (
            <>
              <p className="text-xs text-p01-text-muted">{t("hold.pair.held").replace("{name}", name)}</p>
              <p className="text-xs text-p01-text-muted" data-testid="pair-fund-estimate">
                {queued.estimate}
              </p>
            </>
          )}
          <HoldLine view={heldNow} payment alone lineless={!!queued} estimateHow={!!queued} testid="pair-fund-hold-line" />
        </div>
      )}
      {canStop && (
        <button type="button" className="text-xs text-p01-text-muted underline underline-offset-2" onClick={() => run.current?.cancel()} data-testid="pair-fund-stop">
          {t("v2.pairPage.fundStop")}
        </button>
      )}
      {busy && <p className="text-xs text-p01-text-dim">{t("v2.pairPage.keepOpen")}</p>}
      {partway && state.phase === "cancelled" && (
        <p className="text-xs text-p01-text-muted" role="status" data-testid="pair-fund-partway">
          {t("v2.pairPage.fundStopped").replace("{n}", String(made)).replace("{count}", String(doorsInRun.current))}
        </p>
      )}
      {state.phase === "low" && (
        <p className={WARN} data-testid="pair-fund-low">
          {t("v2.pairPage.fundLow").replace("{has}", formatSol(state.has)).replace("{needs}", formatSol(state.needs))}
        </p>
      )}
      {state.phase === "failed" && (
        <p className="text-sm text-p01-red" data-testid="pair-fund-failed" data-partway={partway ? "1" : undefined}>
          {partway
            ? t("v2.pairPage.fundPartial").replace("{n}", String(made)).replace("{count}", String(doorsInRun.current)).replace("{reason}", reason)
            : t("v2.pairPage.fundFailed").replace("{reason}", reason)}
        </p>
      )}
    </div>
  );
}

/** the plan the click would run is the one the screen shows: the same kind, the same doors */
function samePlan(a: FundingPlan, b: FundingPlan): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "door" && b.kind === "door") return a.door === b.door;
  if (a.kind === "doors" && b.kind === "doors") return a.doors.length === b.doors.length && a.doors.every((d, i) => d === b.doors[i]);
  return true;
}

function safe<T>(f: () => T): T | null {
  try {
    return f();
  } catch {
    return null;
  }
}
