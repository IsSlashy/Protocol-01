"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { useT } from "@/i18n";
import { errorKey, isBackupRefusal } from "@/lib/pay-v2/errors";
import { useNoteState } from "@/app/_styx/scene/useNoteState";
import { usePayV2 } from "@/lib/pay-v2/wire";
import { checkFreeAmount, formatSol, splitIntoDoors } from "@/lib/pay-v2/amount";
import { depositFee } from "@protocol-01/pool-core";
import SuccessBurst from "../SuccessBurst";
import { AmountField, PRIMARY, WARN, setupState } from "./parts";
import SetupDialog from "./SetupDialog";
import { FreshBackupButton } from "./FreshBackup";
import FundingCard from "./OneTimeFunding";

/** The smallest door (0.005 SOL): a top-up is a sum of doors, so it is a multiple of this. */
const STEP = 5_000_000n;

/**
 * The classic Shield screen's amount with the v2 switch on (founder 2026-10-04, point 7): a free amount up to 10 SOL
 * instead of the 1 SOL pill, deposited in the pool's doors (0.005 to 5 SOL, 1-2-5). The screen says before the click
 * that each deposit is public (amount, time, paying wallet). A new note is blocked while more than 1 SOL is unbacked
 * until the user overrides it explicitly (SD 9 backups, item 4), and warned above 0.1 SOL or 24 h unbacked. With no
 * private balance open on this device yet, the button opens the create or unlock dialog first (point 8) and nothing
 * is deposited before it (hotfix 2026-10-07).
 *
 * `oneTime` ("Add money", founder D45): the deposit goes from a one-time address funded by a Solana Pay request, by
 * default, as a send's deposits do (option d); the connected wallet's own deposit is the fallback the user picks.
 */
export default function FreeAmountTopUp({ onBusyChange, oneTime }: { onBusyChange?: (busy: boolean) => void; oneTime?: boolean }) {
  const t = useT();
  const { wallet, depositSigner: walletSigner, setup, oneTimeDeposit } = usePayV2();
  const [viaWallet, setViaWallet] = useState(false);
  const oneTimeSource = oneTime ? (oneTimeDeposit?.source ?? null) : null;
  const depositSigner = viaWallet && walletSigner ? walletSigner : (oneTimeSource ?? walletSigner);
  const oneTimeFunding = oneTimeSource && depositSigner === oneTimeSource ? (oneTimeDeposit?.funding ?? null) : null;
  const [amountText, setAmountText] = useState("");
  const [override, setOverride] = useState(false);
  const [progress, setProgress] = useState<{ n: number; count: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [setupOpen, setSetupOpen] = useState(false);
  const [backupRefused, setBackupRefused] = useState(false);
  // the user pressed "use my wallet" during the running deposit (see deposit's catch)
  const switchedRoute = useRef(false);
  // "Add money" (copy review L7 of 2026-11-19): on that tab the button, the public line and the done title say "add
  // money", as the tab does; the older Shield screen keeps "top up"
  const words = oneTime
    ? { button: "hold.add.button", doneTitle: "hold.add.doneTitle", publicLine: "hold.add.publicLine" }
    : { button: "v2.topup.button", doneTitle: "v2.topup.doneTitle", publicLine: "v2.topup.publicLine" };

  const params = useMemo(() => safe(() => wallet?.poolParams() ?? null), [wallet]);
  // The core's events (a deposit confirmed, a note ready, a payment landed) refresh the balance shown.
  const [tick, setTick] = useState(0);
  useEffect(() => wallet?.on(() => setTick((n) => n + 1)), [wallet]);
  const balance = useMemo(() => safe(() => wallet?.balance() ?? null), [wallet, tick, done]);
  useNoteState("pool-v2", progress !== null, !!balance && balance.v2.lamports > 0n);

  const check = checkFreeAmount(amountText, { spendable: null, fee: 0n, min: 0n });
  let alert: string | null = null;
  if (!check.ok && check.reason !== "empty") alert = t(`v2.topup.${check.reason === "belowMin" ? "step" : check.reason}`);
  else if (check.ok && check.lamports % STEP !== 0n) alert = t("v2.topup.step");

  const target = check.ok && !alert ? check.lamports : null;
  const plan = useMemo(() => {
    if (target === null) return null;
    if (wallet?.planDeposit) return safe(() => wallet.planDeposit!({ targetLamports: target }));
    const pieces = params ? splitIntoDoors(target, params.doors) : null;
    // WP10f item 2: never several doors at once from one wallet (the core refuses it): an hour at least between two
    return pieces ? { pieces, spreadSeconds: pieces.map((_, i) => (i === 0 ? 0 : 3_600)) } : null;
  }, [wallet, params, target]);

  const backup = balance?.backup;
  const blocked = !!backup?.blockNewNotes && !override;
  const busy = progress !== null;
  const canDeposit = !!wallet && !!depositSigner && !!plan && !blocked && !busy;

  async function deposit() {
    if (!wallet || !depositSigner || !plan || blocked || busy) return;
    if (setup && setupState(setup) !== "ready") return setSetupOpen(true);
    switchedRoute.current = false;
    setError(null);
    setBackupRefused(false);
    onBusyChange?.(true);
    try {
      for (let i = 0; i < plan.pieces.length; i++) {
        if (i > 0 && plan.spreadSeconds[i] > 0) await new Promise((r) => setTimeout(r, plan.spreadSeconds[i] * 1000));
        setProgress({ n: i + 1, count: plan.pieces.length });
        await wallet.deposit(plan.pieces[i], depositSigner);
      }
      setDone(true);
    } catch (e) {
      // Repair 2026-11-19 (the correctness review's missing case): "use my wallet" pressed while the one-time address
      // waited for its funding stops that wait, which ends this deposit. The user chose it: no red "failed" line, the
      // button now deposits from the wallet. Money that already reached the address is kept (the core's pending list).
      const stoppedByChoice = switchedRoute.current && /^funding-stopped/.test(String((e as { code?: unknown } | null)?.code ?? ""));
      if (!stoppedByChoice) {
        setError(t("v2.topup.failed").replace("{reason}", t(errorKey(e, "depositGeneric"))));
        setBackupRefused(isBackupRefusal(e));
      }
    } finally {
      setProgress(null);
      onBusyChange?.(false);
    }
  }

  if (done) {
    return (
      <div className="space-y-2">
        <SuccessBurst label={t(words.doneTitle)} />
        <div className="card p-4">
          <p className="font-display text-sm text-p01-text">{t(words.doneTitle)}</p>
          <p className="mt-1 text-xs text-p01-text-muted">{t("v2.topup.doneBody")}</p>
        </div>
        <button type="button" className="btn-secondary w-full" onClick={() => (setDone(false), setAmountText(""))}>
          {t(words.button)}
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {!wallet && <div className="card p-4 text-sm text-p01-text-muted">{t("v2.topup.notConnected")}</div>}
      <AmountField
        id="p01-v2-topup"
        label={t("v2.topup.amountLabel")}
        value={amountText}
        placeholder={t("v2.topup.amountPlaceholder")}
        alert={alert}
        disabled={busy}
        onChange={setAmountText}
      />
      <p className="text-xs text-p01-text-muted">{t(words.publicLine)}</p>
      {plan && (
        <p className="font-mono text-xs text-p01-text-dim" data-testid="v2-pieces">
          {t("v2.topup.pieces")
            .replace("{count}", String(plan.pieces.length))
            .replace("{list}", plan.pieces.map((p) => `${formatSol(p)} SOL`).join(", "))}
        </p>
      )}
      {plan && plan.pieces.length > 1 && (
        <p className="text-xs text-p01-text-muted" data-testid="v2-spread">
          {t("v2.topup.spread")}
        </p>
      )}
      {plan && (params?.depositFeeBps ?? 0n) > 0n && (() => {
        // the treasury fee (founder points 30 and 34), shown before the user signs
        const fee = plan.pieces.reduce((a, p) => a + depositFee(p, params!.depositFeeBps), 0n);
        const total = plan.pieces.reduce((a, p) => a + p, 0n);
        return (
          <p className="text-xs text-p01-text-muted" data-testid="v2-deposit-fee">
            {t("v2.topup.fee")
              .replace("{fee}", formatSol(fee))
              .replace("{pct}", (Number(params!.depositFeeBps) / 100).toString())
              .replace("{net}", formatSol(total - fee))}
          </p>
        );
      })()}
      {backup?.blockNewNotes ? (
        <div className={WARN} data-testid="v2-backup-block">
          <p>{t("v2.topup.backupBlock")}</p>
          <label className="mt-2 flex items-center gap-2">
            <input type="checkbox" checked={override} onChange={(e) => setOverride(e.target.checked)} />
            {t("v2.topup.backupOverride")}
          </label>
          {/* phase 1c: the way out of the block, a fresh backup checked (the core refuses new notes until then) */}
          <div className="mt-2">
            <FreshBackupButton onDone={() => setTick((n) => n + 1)} />
          </div>
        </div>
      ) : backup?.warning ? (
        <p className={WARN}>{t("v2.topup.backupWarn").replace("{amount}", formatSol(backup.unbackedLamports))}</p>
      ) : null}
      {wallet && !depositSigner && <p className="text-xs text-p01-text-dim">{t("v2.topup.noSigner")}</p>}
      <button type="button" onClick={() => void deposit()} disabled={!canDeposit} aria-busy={busy || undefined} className={PRIMARY}>
        {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
        {t(words.button)}
      </button>
      {busy && oneTimeFunding && (
        <FundingCard funding={oneTimeFunding} onUseWallet={walletSigner ? () => ((switchedRoute.current = true), setViaWallet(true), oneTimeFunding.stop()) : null} />
      )}
      {!busy && oneTimeSource && walletSigner && (
        <button type="button" className="styx-app-link text-left text-xs text-p01-text-muted hover:text-p01-cyan" onClick={() => setViaWallet((v) => !v)} data-testid="v2-topup-route">
          {viaWallet ? t("v2.fund.useAddress") : t("v2.fund.useWallet")}
        </button>
      )}
      {progress && (
        <p className="text-xs text-p01-text-dim">
          {t("v2.topup.depositing").replace("{n}", String(progress.n)).replace("{count}", String(progress.count))}
        </p>
      )}
      {error && <p className="text-sm text-p01-red">{error}</p>}
      {error && backupRefused && <FreshBackupButton onDone={() => void deposit()} />}
      {setupOpen && setup && <SetupDialog setup={setup} onClose={() => setSetupOpen(false)} />}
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
