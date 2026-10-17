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
import { errorKey } from "@/lib/pay-v2/errors";
import { checkFreeAmount, formatSol, parseRecipient, requestAmount } from "@/lib/pay-v2/amount";
import { scheduleSend, type Scheduled, type ScheduleState } from "@/lib/pay-v2/scheduled";
import { formatWait, INPUT, LABEL } from "@/components/pay/v2/parts";
import { fundingPlan, type FundingPlan } from "@/lib/embed/funding";
import { isStyxV2 } from "@/lib/pay-v2/switch";
import { acceptFund, acceptPaired, pairMessage, readPairFragment, type PairAsk } from "@/lib/embed/pairing";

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
          <p className="text-sm text-p01-text">{t("v2.pairPage.title").replace("{name}", ask!.integrator.name)}</p>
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
        {installed.length === 0 && <p className={WARN}>{t("v2.pairPage.noWallet")}</p>}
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
          {signing && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
          {t("v2.pairPage.sign")}
        </button>
      </div>
    );
  }
  return (
    <PayV2Live meta="" owner={publicKey} connection={connection} signOne={signTransaction ?? null} signAll={signAllTransactions ?? null} localKey={localKey} openWithSignature={open} signing={signing}>
      <PairBridge ask={ask} opener={opener} walletLamports={() => connection.getBalance(publicKey).then(BigInt)} />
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
  if (phase.kind === "funding") return <FundStep request={phase.request} min={phase.min} name={name} walletLamports={walletLamports} onDone={() => setPhase({ kind: "done" })} />;
  return (
    <p className="flex items-center gap-1.5 text-xs text-p01-text-muted" role="status" data-testid="pair-working">
      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> {t(phase.kind === "opening" ? "v2.pairPage.opening" : "v2.pairPage.linking").replace("{name}", name)}
    </p>
  );
}

/** a deposit's network fee and margin, beyond its door, the wallet must hold (one signature, a few accounts) */
export const DEPOSIT_FEE_MARGIN_LAMPORTS = 100_000n;

/**
 * r3 and r4 (2026-10-17): the tab reused /app's whole send form; its scheduled send failed in a minute (a 0.01 SOL
 * door from a wallet holding 0.0100 SOL) and the form fell back to an empty send with a small error below. Now one
 * step: one amount and one button. sdkux-2026-10-17 (founder): the user chooses the amount, the shortfall `min` by
 * default and at least; what the user's balance lacks is deposited first as ONE door (lib/embed/funding.ts: the
 * smallest single door, no second door hours later; above what one door reaches, the limit is said and the most one
 * door adds is offered), in this tab, one wallet signature, never in the partner's frame; what the door brings beyond
 * the payment stays in the user's balance, said before the click. The wallet's SOL is checked before and a shortfall
 * said plainly; each stage is shown; a stop says why, with one "Try again". Nothing is saved for /app to resume
 * later: a tab closed mid-way pays nothing, and the frame asks again.
 */
export function FundStep(props: { request: string; min: bigint; name: string; walletLamports?: () => Promise<bigint>; onDone: () => void }) {
  const { request, min, name, walletLamports, onDone } = props;
  const t = useT();
  const { wallet, depositSigner } = usePayV2();
  const [text, setText] = useState(() => formatSol(min));
  const [state, setState] = useState<ScheduleState | { phase: "idle" } | { phase: "checking" } | { phase: "low"; has: bigint; needs: bigint }>({ phase: "idle" });
  const run = useRef<Scheduled | null>(null);
  useEffect(() => () => run.current?.cancel(), []);
  // one funding at a time, held before the first await: a second click in the same batch still sees this draw's
  // button (verify6 probe P3); let go when a run stops, so Try again starts the next
  const starting = useRef(false);
  // r8 (2026-10-17): drawn again at every event of the core (a sync that ends among them), else a funding asked before
  // the user's balance finished its first sync kept its button disabled for good
  const [, setTick] = useState(0);
  useEffect(() => wallet?.on(() => setTick((n) => n + 1)), [wallet]);
  const synced = !!wallet && (wallet.syncState?.().everSynced ?? true);
  const params = synced ? safe(() => wallet!.poolParams()) : null;
  // when the shortfall is beyond what one door reaches, the most one door adds is the floor: the rest follows later
  const reach = synced ? safe(() => wallet!.oneDoorReach?.() ?? null) : null;
  const floor = reach !== null && reach > 0n && reach < min ? reach : min;
  const check = checkFreeAmount(text, { spendable: null, fee: params?.F ?? 0n, min: floor });
  const busy = !["idle", "failed", "low", "cancelled"].includes(state.phase);
  // said before a click only: while funding, the same plan read from the moving balance would say "nothing is
  // deposited" right after the deposit landed (devnet r3)
  const plan: FundingPlan | null = synced && check.ok && !busy ? safe(() => fundingPlan(wallet!, check.lamports)) : null;

  async function start() {
    if (starting.current || !wallet || !depositSigner || !check.ok) return;
    starting.current = true;
    const to = parseRecipient(request);
    // the frame asks with an open request of its own balance: the amount is the user's, never one the request names
    if (!to || to.kind !== "request" || requestAmount(request) !== 0n) {
      starting.current = false;
      return setState({ phase: "failed", error: new Error("request"), deposited: false });
    }
    setState({ phase: "checking" });
    try {
      // planned again at the click, on the balance as it is now
      const now = fundingPlan(wallet, check.lamports);
      if (now.kind === "over-door") throw Object.assign(new Error("no deposit fits"), { code: "deposit" });
      const pieces = now.kind === "door" ? [now.door] : [];
      if (now.kind === "door" && walletLamports) {
        const needs = now.door + DEPOSIT_FEE_MARGIN_LAMPORTS;
        const has = await walletLamports();
        if (has < needs) {
          starting.current = false;
          return setState({ phase: "low", has, needs });
        }
      }
      run.current = scheduleSend({
        wallet,
        signer: depositSigner,
        to,
        amountLamports: now.amount,
        pieces,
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
  else if (state.phase === "waiting")
    line = state.waitSeconds === null ? t("v2.schedule.waitingDeposit") : t("v2.schedule.waitingDepositIn").replace("{wait}", formatWait(state.waitSeconds, state.waitMinSeconds));
  else if (state.phase === "leaving") line = t("v2.schedule.leaving");
  const amountWrong =
    !check.ok && check.reason !== "empty" ? (check.reason === "belowMin" ? t(floor < min ? "v2.pairPage.fundBelowReach" : "v2.pairPage.fundBelowMin").replace("{min}", formatSol(floor)) : t(`v2.send.${check.reason}`)) : null;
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
      {plan?.kind === "over-door" && (
        <div className="space-y-2" data-testid="pair-fund-over">
          <p className={WARN}>
            {t("v2.pairPage.fundOverDoor").replace("{max}", formatSol(plan.max)).replace("{reach}", formatSol(plan.reach))}
            {plan.reach < min && <> {t("v2.pairPage.fundOverDoorShort")}</>}
          </p>
          {plan.reach > 0n && !busy && (
            <button type="button" className="btn-secondary w-full" onClick={() => setText(formatSol(plan.reach))} data-testid="pair-fund-reach">
              {t("v2.pairPage.fundUseReach").replace("{reach}", formatSol(plan.reach))}
            </button>
          )}
        </div>
      )}
      {!busy && (
        <button
          type="button"
          className={PRIMARY}
          disabled={!synced || !wallet || !depositSigner || !plan || plan.kind === "over-door"}
          onClick={() => void start()}
          data-testid="pair-fund-button"
        >
          {state.phase === "failed" || state.phase === "low"
            ? t("v2.pairPage.fundAgain")
            : t("v2.pairPage.fundButton").replace("{amount}", check.ok ? formatSol(check.lamports) : text.trim() || "0").replace("{name}", name)}
        </button>
      )}
      {line && (
        <p className="flex items-center gap-1.5 text-xs text-p01-cyan" role="status" data-testid="pair-fund-state">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> {line}
        </p>
      )}
      {busy && <p className="text-xs text-p01-text-dim">{t("v2.pairPage.keepOpen")}</p>}
      {state.phase === "low" && (
        <p className={WARN} data-testid="pair-fund-low">
          {t("v2.pairPage.fundLow").replace("{has}", formatSol(state.has)).replace("{needs}", formatSol(state.needs))}
        </p>
      )}
      {state.phase === "failed" && (
        <p className="text-sm text-p01-red" data-testid="pair-fund-failed">
          {t("v2.pairPage.fundFailed").replace("{reason}", t(errorKey(state.error, "sendGeneric")))}
        </p>
      )}
    </div>
  );
}

function safe<T>(f: () => T): T | null {
  try {
    return f();
  } catch {
    return null;
  }
}
