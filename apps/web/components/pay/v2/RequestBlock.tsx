"use client";

import { useMemo, useState } from "react";
import QRCode from "react-qr-code";
import { useT } from "@/i18n";
import { errorKey, isBackupRefusal } from "@/lib/pay-v2/errors";
import { usePayV2 } from "@/lib/pay-v2/wire";
import { checkFreeAmount, formatSol } from "@/lib/pay-v2/amount";
import { AmountField, PRIMARY, setupState } from "./parts";
import SetupDialog from "./SetupDialog";
import { FreshBackupButton } from "./FreshBackup";

/**
 * Ask for a payment with the v2 switch on: an optional free amount up to 10 SOL (empty = the payer chooses), then the
 * core's createRequest, whose secrets are backed up before the text is returned (wp9core-api). The text is shown for
 * the user to pass on, with a Copy button and its QR code; it carries no address of the receiver's public wallet.
 * Like a send and a claim, a device with no private balance open yet gets the create or unlock dialog first (point 8;
 * the core refuses a request before it), and the request is made once the balance is open (hotfix 2026-10-07).
 * `inlineNotice` off: the page around it says once that the private balance is not connected (/app Receive).
 */
export default function RequestBlock({ inlineNotice = true }: { inlineNotice?: boolean }) {
  const t = useT();
  const { wallet, setup } = usePayV2();
  const [amountText, setAmountText] = useState("");
  const [text, setText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [setupOpen, setSetupOpen] = useState(false);
  const [backupRefused, setBackupRefused] = useState(false);

  const min = useMemo(() => {
    try {
      return wallet?.poolParams().V_min ?? 0n;
    } catch {
      return 0n;
    }
  }, [wallet]);
  const check = checkFreeAmount(amountText, { spendable: null, fee: 0n, min });
  const alert = !check.ok && check.reason !== "empty" ? t(`v2.request.${check.reason === "zero" ? "format" : check.reason}`).replace("{min}", formatSol(min)) : null;
  const canAsk = !!wallet && !busy && !alert;

  async function ask() {
    if (!wallet || !canAsk) return;
    if (setup && setupState(setup) !== "ready") return setSetupOpen(true);
    setBusy(true);
    setError(null);
    setBackupRefused(false);
    setCopied(false);
    try {
      const r = await wallet.createRequest(check.ok ? { amountLamports: check.lamports } : {});
      setText(r.text);
    } catch (e) {
      setError(t("v2.request.failed").replace("{reason}", t(errorKey(e, "requestGeneric"))));
      setBackupRefused(isBackupRefusal(e));
    } finally {
      setBusy(false);
    }
  }

  // The dialog closes once the balance is open (the request goes on) or on "Not now" (nothing is asked).
  function closeSetup() {
    setSetupOpen(false);
    if (setupState(setup) === "ready") void ask();
  }

  return (
    <div className="card space-y-3 p-4">
      <p className="font-display text-sm text-p01-text">{t("v2.request.title")}</p>
      {!wallet && inlineNotice && <p className="text-xs text-p01-text-muted">{t("v2.request.notConnected")}</p>}
      <AmountField
        id="p01-v2-request"
        label={t("v2.request.amountLabel")}
        value={amountText}
        placeholder={t("v2.request.placeholder")}
        alert={alert}
        disabled={busy}
        onChange={(v) => (setAmountText(v), setText(null))}
      />
      <button type="button" onClick={() => void ask()} disabled={!canAsk} className={PRIMARY}>
        {t("v2.request.button")}
      </button>
      {text && (
        <div className="space-y-2">
          <p className="text-xs text-p01-text-muted">{t("v2.request.ready")}</p>
          <div className="flex flex-col items-start gap-3 sm:flex-row">
            <div className="shrink-0 bg-white p-2" data-testid="v2-request-qr">
              <QRCode value={text} size={112} />
            </div>
            <p className="w-full min-w-0 break-all rounded border border-p01-border bg-p01-void p-2 font-mono text-xs text-p01-text">{text}</p>
          </div>
          <button
            type="button"
            className="btn-secondary inline-flex items-center gap-2 px-3 py-1.5 text-xs"
            onClick={() => void navigator.clipboard?.writeText(text).then(() => setCopied(true))}
          >
            {copied ? t("v2.request.copied") : t("v2.request.copy")}
          </button>
        </div>
      )}
      {error && <p className="text-sm text-p01-red">{error}</p>}
      {error && backupRefused && <FreshBackupButton onDone={() => void ask()} />}
      {setupOpen && setup && <SetupDialog setup={setup} onClose={closeSetup} />}
    </div>
  );
}
