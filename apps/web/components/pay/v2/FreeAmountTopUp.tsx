"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { useT } from "@/i18n";
import { errorKey, isBackupRefusal } from "@/lib/pay-v2/errors";
import { useNoteState } from "@/app/_styx/scene/useNoteState";
import { usePayV2 } from "@/lib/pay-v2/wire";
import { checkFreeAmount, formatSol, splitIntoDoors } from "@/lib/pay-v2/amount";
import { depositFee, KAPPA } from "@protocol-01/pool-core";
import { isFixedEnvelopePool } from "@protocol-01/pool-core/fixed-envelope";
import SuccessBurst from "../SuccessBurst";
import { AmountField, INPUT, LABEL, PRIMARY, WARN, setupState } from "./parts";
import SetupDialog from "./SetupDialog";
import { FreshBackupButton } from "./FreshBackup";

/** The smallest door (0.005 SOL): a top-up is a sum of doors, so it is a multiple of this. */
const STEP = 5_000_000n;

/**
 * The classic Shield screen's amount with the v2 switch on (founder 2026-10-04, point 7): a free amount up to 10 SOL
 * instead of the 1 SOL pill, deposited in the pool's doors (0.005 to 5 SOL, 1-2-5). The screen says before the click
 * that each deposit is public (amount, time, paying wallet). A new note is blocked while more than 1 SOL is unbacked
 * until the user overrides it explicitly (SD 9 backups, item 4), and warned above 0.1 SOL or 24 h unbacked. With no
 * private balance open on this device yet, the button opens the create or unlock dialog first (point 8) and nothing
 * is deposited before it (hotfix 2026-10-07).
 */
export default function FreeAmountTopUp({ onBusyChange }: { onBusyChange?: (busy: boolean) => void }) {
  const t = useT();
  const { wallet, depositSigner, setup } = usePayV2();
  const [amountText, setAmountText] = useState("");
  const [door, setDoor] = useState<bigint | null>(null);
  const [override, setOverride] = useState(false);
  const [progress, setProgress] = useState<{ n: number; count: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<"classic" | "envelope" | null>(null);
  const depositing = useRef(false);
  const [setupOpen, setSetupOpen] = useState(false);
  const [backupRefused, setBackupRefused] = useState(false);

  // The core's events (a deposit confirmed, a note ready, a payment landed) refresh the balance shown.
  const [tick, setTick] = useState(0);
  useEffect(() => wallet?.on(() => setTick((n) => n + 1)), [wallet]);
  const params = useMemo(() => safe(() => wallet?.poolParams() ?? null), [wallet, tick]);
  const envelopeRequested = process.env.NEXT_PUBLIC_STYX_FIXED_ENVELOPES === "1";
  const envelopePool = !!params && isFixedEnvelopePool(params);
  const envelope = envelopeRequested || envelopePool;
  const localEnvelope = envelopeRequested && envelopePool && process.env.NODE_ENV !== "production"
    && typeof window !== "undefined" && ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
  const balance = useMemo(() => safe(() => wallet?.balance() ?? null), [wallet, tick, done]);
  useNoteState("pool-v2", progress !== null, !!balance && balance.v2.lamports > 0n);

  const check = checkFreeAmount(amountText, { spendable: null, fee: 0n, min: 0n });
  let alert: string | null = null;
  if (!check.ok && check.reason !== "empty") alert = t(`v2.topup.${check.reason === "belowMin" ? "step" : check.reason}`);
  else if (check.ok && check.lamports % STEP !== 0n) alert = t("v2.topup.step");

  const target = check.ok && !alert ? check.lamports : null;
  const plan = useMemo(() => {
    if (envelope) {
      return localEnvelope && door !== null && params?.doors.includes(door) ? { pieces: [door], spreadSeconds: [0] } : null;
    }
    if (target === null) return null;
    if (wallet?.planDeposit) return safe(() => wallet.planDeposit!({ targetLamports: target }));
    const pieces = params ? splitIntoDoors(target, params.doors) : null;
    // WP10f item 2: never several doors at once from one wallet (the core refuses it): an hour at least between two
    return pieces ? { pieces, spreadSeconds: pieces.map((_, i) => (i === 0 ? 0 : 3_600)) } : null;
  }, [wallet, params, target, envelope, localEnvelope, door]);

  const backup = balance?.backup;
  const blocked = !!backup?.blockNewNotes && (envelope || !override);
  const busy = progress !== null;
  const canDeposit = !!wallet && !!depositSigner && !!plan && !blocked && !busy;

  async function deposit() {
    if (!wallet || !depositSigner || !plan || blocked || busy || depositing.current) return;
    if (setup && setupState(setup) !== "ready") return setSetupOpen(true);
    depositing.current = true;
    setError(null);
    setBackupRefused(false);
    onBusyChange?.(true);
    try {
      for (let i = 0; i < plan.pieces.length; i++) {
        if (i > 0 && plan.spreadSeconds[i] > 0) await new Promise((r) => setTimeout(r, plan.spreadSeconds[i] * 1000));
        const live = safe(() => wallet.poolParams());
        const liveEnvelope = !!live && isFixedEnvelopePool(live);
        if (liveEnvelope !== envelopePool || (envelope && (!localEnvelope || !liveEnvelope || !live.doors.includes(plan.pieces[i])
          || depositFee(plan.pieces[i], live.depositFeeBps) !== depositFee(plan.pieces[i], params?.depositFeeBps)))) {
          setError(t("v2.topup.envelopeChanged"));
          setTick(n => n + 1);
          return;
        }
        setProgress({ n: i + 1, count: plan.pieces.length });
        await wallet.deposit(plan.pieces[i], depositSigner);
      }
      setDone(envelope ? "envelope" : "classic");
    } catch (e) {
      setError(t("v2.topup.failed").replace("{reason}", t(errorKey(e, "depositGeneric"))));
      setBackupRefused(isBackupRefusal(e));
    } finally {
      depositing.current = false;
      setProgress(null);
      onBusyChange?.(false);
    }
  }

  if (done) {
    return (
      <div className="space-y-2">
        <SuccessBurst label={t(done === "envelope" ? "v2.topup.envelopeSubmitted" : "v2.topup.doneTitle")} />
        <div className="card p-4">
          <p className="font-display text-sm text-p01-text">{t(done === "envelope" ? "v2.topup.envelopeSubmitted" : "v2.topup.doneTitle")}</p>
          <p className="mt-1 text-xs text-p01-text-muted">{t(done === "envelope" ? "v2.topup.envelopeSubmittedBody" : "v2.topup.doneBody")}</p>
        </div>
        <button type="button" className="btn-secondary w-full" onClick={() => { setDone(null); setAmountText(""); setDoor(null); }}>
          {t("v2.topup.button")}
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {!wallet && !envelope && <div className="card p-4 text-sm text-p01-text-muted">{t("v2.topup.notConnected")}</div>}
      {envelope ? <div>
        <label htmlFor="p01-envelope-deposit" className={LABEL}>{t("v2.topup.envelopeDoor")}</label>
        <select id="p01-envelope-deposit" className={INPUT} value={door?.toString() ?? ""}
          disabled={!localEnvelope || busy} onChange={event => {
            setDoor(params?.doors.find(value => value.toString() === event.target.value) ?? null);
            setError(null);
          }}>
          <option value="">{t("v2.topup.envelopeChoose")}</option>
          {localEnvelope && params?.doors.map(value => <option key={String(value)} value={String(value)}>{formatSol(value)} SOL</option>)}
        </select>
        {!params ? <p role="status" className="mt-1 text-xs text-p01-text-muted">{t("v2.topup.envelopeOpening")}</p>
          : !localEnvelope && <p role="alert" className={WARN}>{t("v2.topup.envelopeUnavailable")}</p>}
      </div> : <AmountField
        id="p01-v2-topup"
        label={t("v2.topup.amountLabel")}
        value={amountText}
        placeholder={t("v2.topup.amountPlaceholder")}
        alert={alert}
        disabled={busy}
        onChange={setAmountText}
      />}
      <p className="text-xs text-p01-text-muted">{t("v2.topup.publicLine")}</p>
      {plan && !envelope && (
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
      {plan && params && (envelope || (params.depositFeeBps ?? 0n) > 0n) && (() => {
        // the treasury fee (founder points 30 and 34), shown before the user signs
        const fee = plan.pieces.reduce((a, p) => a + depositFee(p, params.depositFeeBps), 0n);
        const total = plan.pieces.reduce((a, p) => a + p, 0n);
        return (
          <p className="text-xs text-p01-text-muted" data-testid="v2-deposit-fee">
            {t("v2.topup.fee")
              .replace("{fee}", formatSol(fee))
              .replace("{pct}", (Number(params.depositFeeBps ?? 0n) / 100).toString())
              .replace("{net}", formatSol(total - fee))}
          </p>
        );
      })()}
      {plan && envelope && <p className="text-xs text-p01-text-muted">{t("v2.topup.envelopeCosts").replace("{extra}", formatSol(KAPPA))}</p>}
      {backup?.blockNewNotes ? (
        <div className={WARN} data-testid="v2-backup-block">
          <p>{t("v2.topup.backupBlock")}</p>
          {!envelope && <label className="mt-2 flex items-center gap-2">
            <input type="checkbox" checked={override} onChange={(e) => setOverride(e.target.checked)} />
            {t("v2.topup.backupOverride")}
          </label>}
          {/* phase 1c: the way out of the block, a fresh backup checked (the core refuses new notes until then) */}
          <div className="mt-2">
            <FreshBackupButton onDone={() => setTick((n) => n + 1)} />
          </div>
        </div>
      ) : backup?.warning ? (
        <p className={WARN}>{t("v2.topup.backupWarn").replace("{amount}", formatSol(backup.unbackedLamports))}</p>
      ) : null}
      {wallet && !depositSigner && (!envelope || !!params) && <p className="text-xs text-p01-text-dim">{t("v2.topup.noSigner")}</p>}
      <button type="button" onClick={() => void deposit()} disabled={!canDeposit} aria-busy={busy || undefined} className={PRIMARY}>
        {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
        {t(envelope ? "v2.topup.envelopeConfirm" : "v2.topup.button")}
      </button>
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
