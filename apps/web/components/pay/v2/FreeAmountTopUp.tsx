"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Loader2 } from "lucide-react";
import { useT } from "@/i18n";
import { errorKey, isBackupRefusal } from "@/lib/pay-v2/errors";
import { useNoteState } from "@/app/_styx/scene/useNoteState";
import { SCENE_POSTER, SCENE_VIDEO } from "@/app/_styx/StyxScene";
import { CALM_STILL } from "@/app/_styx/StyxCalmGround";
import { usePayV2 } from "@/lib/pay-v2/wire";
import { checkFreeAmount, formatSol, splitIntoDoors } from "@/lib/pay-v2/amount";
import { depositFee, KAPPA } from "@protocol-01/pool-core";
import { envelopeAmount, envelopeDepositQuote, isFixedEnvelopePool, isNetEnvelopePool } from "@protocol-01/pool-core/fixed-envelope";
import SuccessBurst from "../SuccessBurst";
import { AmountField, formatWait, INPUT, LABEL, PRIMARY, WARN, setupState } from "./parts";
import SetupDialog from "./SetupDialog";
import { FreshBackupButton } from "./FreshBackup";
import styles from "./FreeAmountTopUp.module.css";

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
export default function FreeAmountTopUp({ onBusyChange, onSend }: { onBusyChange?: (busy: boolean) => void; onSend?: () => void }) {
  const t = useT();
  const { wallet, depositSigner, setup } = usePayV2();
  const [amountText, setAmountText] = useState("");
  const [door, setDoor] = useState<bigint | null>(null);
  const [override, setOverride] = useState(false);
  const [progress, setProgress] = useState<{ n: number; count: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<"classic" | { signature: string | null; funding?: { face: bigint; reserve: bigint } } | null>(null);
  const depositing = useRef(false);
  const [setupOpen, setSetupOpen] = useState(false);
  const [backupRefused, setBackupRefused] = useState(false);

  // The core's events (a deposit confirmed, a note ready, a payment landed) refresh the balance shown.
  const [tick, setTick] = useState(0);
  useEffect(() => wallet?.on(() => setTick((n) => n + 1)), [wallet]);
  const params = useMemo(() => safe(() => wallet?.poolParams() ?? null), [wallet, tick]);
  const envelopeRequested = process.env.NEXT_PUBLIC_STYX_FIXED_ENVELOPES === "1";
  const envelopePool = !!params && isFixedEnvelopePool(params);
  const netPool = !!params && isNetEnvelopePool(params);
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
  const quote = netPool && params && plan ? safe(() => envelopeDepositQuote(plan.pieces[0], params)) : null;

  const backup = balance?.backup;
  const blocked = !!backup?.blockNewNotes && (envelope || !override);
  const busy = progress !== null;
  const canDeposit = !!wallet && !!depositSigner && !!plan && (!netPool || !!quote) && !blocked && !busy;

  async function deposit() {
    if (!wallet || !depositSigner || !plan || !canDeposit || depositing.current) return;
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
        if (liveEnvelope !== envelopePool || (envelope && (!localEnvelope || !liveEnvelope || isNetEnvelopePool(live) !== netPool || !live.doors.includes(plan.pieces[i])
          || depositFee(plan.pieces[i], live.depositFeeBps) !== depositFee(plan.pieces[i], params?.depositFeeBps)))) {
          setError(t("v2.topup.envelopeChanged"));
          setTick(n => n + 1);
          return;
        }
        setProgress({ n: i + 1, count: plan.pieces.length });
        const funding = quote ? { face: quote.face, reserve: quote.noteValue - quote.face } : undefined;
        if (envelope) setDone({ signature: null, funding });
        const signature = envelope
          ? await wallet.deposit(plan.pieces[i], depositSigner, { expectedFee: quote?.fee ?? null })
          : await wallet.deposit(plan.pieces[i], depositSigner);
        if (envelope) {
          setDone({ signature, funding });
          return;
        }
      }
      setDone("classic");
    } catch (e) {
      setDone(null);
      setError(t("v2.topup.failed").replace("{reason}", t(errorKey(e, "depositGeneric"))));
      setBackupRefused(isBackupRefusal(e));
    } finally {
      depositing.current = false;
      setProgress(null);
      onBusyChange?.(false);
    }
  }

  function newDeposit() {
    setDone(null);
    setAmountText("");
    setDoor(null);
  }

  if (done && done !== "classic") {
    const signature = done.signature;
    const note = signature ? safe(() => wallet?.depositStatus?.(signature)) : null;
    const sync = safe(() => wallet?.syncState?.()) ?? null;
    const failed = !!signature && sync?.phase === "failed";
    const ready = note?.state === "ready" && !failed;
    const spent = note?.state === "spent";
    const maturing = note?.state === "maturing";
    const minimum = ready && envelopePool && params ? envelopeAmount(1, params, "direct") + params.F : null;
    let description = t(signature ? "v2.topup.envelopeSubmittedBody" : "v2.topup.envelopeConfirm");
    if (ready && done.funding && note.credited === done.funding.face + done.funding.reserve) {
      description = t("v2.topup.netReady").replace("{face}", formatSol(done.funding.face)).replace("{reserve}", formatSol(done.funding.reserve));
    } else if (ready) description = t("v2.topup.envelopeReady").replace("{amount}", formatSol(note.credited));
    else if (spent) description = t("v2.topup.envelopeSpent");
    else if (maturing) description = t("v2.topup.envelopeMaturing").replace("{amount}", formatSol(note.credited));
    function openSend() {
      if (!signature || !onSend) return;
      if (safe(() => wallet?.depositStatus?.(signature)?.state) === "ready" &&
          safe(() => wallet?.syncState?.()?.phase) !== "failed") onSend();
      else setTick(n => n + 1);
    }
    return (
      <div className="space-y-2">
        <DepositCrossing phase={failed ? "paused" : ready ? "ready" : spent ? "spent" : "pending"}
          step={ready || spent ? "arrived" : maturing ? "maturing" : signature ? "submitted" : "signing"} />
        <div className="card space-y-2 p-4">
          <p aria-live="polite" className="text-sm text-p01-text">{description}</p>
          {!failed && maturing && note.secondsLeft !== undefined && note.secondsLeft > 0 && (
            <p className="text-xs text-p01-text-muted">{t("v2.topup.envelopeEstimate").replace("{wait}", formatWait(note.secondsLeft, note.secondsLeftMin))}</p>
          )}
          {minimum !== null && balance && balance.v2.ready < minimum &&
            <p className="text-xs text-p01-text-muted">{t("v2.topup.envelopeBelowMinimum")
              .replace("{available}", formatSol(balance.v2.ready)).replace("{minimum}", formatSol(minimum))}</p>}
          {failed && <p role="alert" className={WARN}>{t(sync.error === "check" ? "v2.app.syncFailedCheck" : "v2.app.syncFailedNetwork")}</p>}
        </div>
        {onSend && <button type="button" className={PRIMARY} style={{ visibility: ready ? "visible" : "hidden" }}
          disabled={!ready} onClick={openSend}>{t("v2.app.tabSend")}</button>}
        {failed && wallet?.resync && <button type="button" className="btn-secondary w-full" onClick={() => wallet.resync?.()}>{t("v2.app.syncRetry")}</button>}
        {(ready || spent) && <button type="button" className="btn-secondary w-full" onClick={newDeposit}>{t("v2.topup.envelopeNew")}</button>}
      </div>
    );
  }
  if (done === "classic") {
    return (
      <div className="space-y-2">
        <SuccessBurst label={t("v2.topup.doneTitle")} />
        <div className="card p-4">
          <p className="font-display text-sm text-p01-text">{t("v2.topup.doneTitle")}</p>
          <p className="mt-1 text-xs text-p01-text-muted">{t("v2.topup.doneBody")}</p>
        </div>
        <button type="button" className="btn-secondary w-full" onClick={newDeposit}>
          {t("v2.topup.button")}
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {!wallet && !envelope && <div className="card p-4 text-sm text-p01-text-muted">{t("v2.topup.notConnected")}</div>}
      {envelope ? <div>
        <label htmlFor="p01-envelope-deposit" className={LABEL}>{t(netPool ? "v2.topup.netFaceLabel" : "v2.topup.envelopeDoor")}</label>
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
      {envelope && <p className={WARN}>{t("v2.topup.strictAvailability")}</p>}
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
      {quote && <div className="space-y-1 text-sm text-p01-text" data-testid="envelope-net-quote">
        <p>{t("v2.topup.netReserve").replace("{credit}", formatSol(quote.noteValue))
          .replace("{reserve}", formatSol(quote.noteValue - quote.face)).replace("{face}", formatSol(quote.face))}</p>
        <p>{t("v2.topup.netFee").replace("{fee}", formatSol(quote.fee))}</p>
        <p>{t("v2.topup.netTotal").replace("{total}", formatSol(quote.total)).replace("{extra}", formatSol(KAPPA))}</p>
      </div>}
      {plan && params && !netPool && (envelope || (params.depositFeeBps ?? 0n) > 0n) && (() => {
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
      {plan && envelope && !netPool && <div className="space-y-1 text-xs text-p01-text-muted">
        <p>{t("v2.topup.legacyFunding")}</p>
        <p>{t("v2.topup.envelopeCosts").replace("{extra}", formatSol(KAPPA))}</p>
      </div>}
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

function DepositCrossing({ phase, step }: {
  phase: "pending" | "ready" | "spent" | "paused";
  step: "signing" | "submitted" | "maturing" | "arrived";
}) {
  const t = useT();
  const [dismissed, setDismissed] = useState(false);
  const [allowMotion, setAllowMotion] = useState(false);
  const [clipFailed, setClipFailed] = useState(false);
  useEffect(() => {
    if (!window.matchMedia) return;
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setAllowMotion(!preference.matches);
    update();
    preference.addEventListener("change", update);
    return () => preference.removeEventListener("change", update);
  }, []);
  useEffect(() => {
    setDismissed(false);
    if (phase !== "ready") return;
    const timer = window.setTimeout(() => setDismissed(true), 4500);
    return () => window.clearTimeout(timer);
  }, [phase]);
  const hidden = phase === "ready" && dismissed;
  return <div role="status" aria-atomic="true" className={styles.crossing}
    data-phase={phase} data-step={step} data-dismissed={hidden} aria-hidden={hidden}>
    <div className={styles.river} aria-hidden="true" style={{ backgroundImage: `url(${CALM_STILL})` }}>
      <div className={styles.route}>
        <div className={styles.boat}>
          <img src={SCENE_POSTER} alt="" width={1440} height={1440} />
          {phase === "pending" && allowMotion && !clipFailed &&
            <video src={SCENE_VIDEO} poster={SCENE_POSTER} muted autoPlay playsInline disablePictureInPicture
              onError={() => setClipFailed(true)}
              onTimeUpdate={({ currentTarget: clip }) => { if (clip.currentTime >= 4 && !clip.paused) clip.pause(); }} />}
        </div>
      </div>
    </div>
    <p className={styles.caption}>
      {phase === "ready" && <Check aria-hidden="true" size={16} />}
      {t(phase === "ready" ? "v2.topup.envelopeReceived" : phase === "pending" ? "v2.topup.envelopeInProgress" : "v2.topup.envelopeSubmitted")}
    </p>
  </div>;
}

function safe<T>(f: () => T): T | null {
  try {
    return f();
  } catch {
    return null;
  }
}
