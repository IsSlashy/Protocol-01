"use client";

import { useMemo, useState } from "react";
import QRCode from "react-qr-code";
import { useT } from "@/i18n/index";
import { errorKey, isBackupRefusal } from "@/envelope-runtime/lib/pay-v2/errors";
import { usePayV2 } from "@/envelope-runtime/lib/pay-v2/wire";
import { checkFreeAmount, formatSol } from "@/envelope-runtime/lib/pay-v2/amount";
import { payShareUrl } from "@/envelope-runtime/lib/pay-v2/payLink";
import { useShortLink } from "@/envelope-runtime/lib/pay-v2/shortLink";
import { AmountField, PRIMARY, setupState } from "@/envelope-runtime/components/pay/v2/parts";
import SetupDialog from "@/envelope-runtime/components/pay/v2/SetupDialog";
import { FreshBackupButton } from "@/envelope-runtime/components/pay/v2/FreshBackup";

/**
 * Ask for a payment with the v2 switch on: an optional free amount up to 10 SOL (empty = the payer chooses), then the
 * core's createRequest, whose secrets are backed up before the text is returned (wp9core-api). The request is shown as
 * its clickable link (founder 2026-10-07 16:10: https://<site>/pay#request=..., the request after the "#" only), with
 * Copy and the QR of that link (founder 2026-10-16: its short link /r#... first once made, "Copy the full link"
 * beside); the raw text stays folded under "Copy the raw text" for a Styx app that takes it as text. It carries no
 * address of the receiver's public wallet.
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
  const [rawCopied, setRawCopied] = useState(false);
  const [setupOpen, setSetupOpen] = useState(false);
  // the request as its clickable link (founder 2026-10-07 16:10), on this site's own origin, the request after the "#"
  const full = text ? payShareUrl("request", text, window.location.origin) : null;
  // founder 2026-10-16: the short link first once the core made it (https://<site>/r#...), the full one kept beside it
  const short = useShortLink("request", text);
  const url = short ?? full;
  const [fullCopied, setFullCopied] = useState(false);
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
    setRawCopied(false);
    setFullCopied(false);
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
      {text && url && (
        <div className="space-y-2">
          <p className="text-xs text-p01-text-muted">{t("v2.request.ready")}</p>
          {/* privacy-2026-11 fix 3: a request is single-payer by design (its pads and its secret are shared by every
              payment to it: protocol review 2.4, wallet review W-devices); said where the link is made and shared */}
          <p className="text-xs text-p01-yellow" role="note" data-testid="v2-request-one-payer">
            {t("v2.request.onePayer")}
          </p>
          <div className="flex flex-col items-start gap-3 sm:flex-row">
            <div className="shrink-0 bg-white p-2" data-testid="v2-request-qr">
              <QRCode value={url} size={128} level="L" />
            </div>
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full min-w-0 break-all rounded border border-p01-border bg-p01-void p-2 font-mono text-xs text-p01-cyan underline-offset-2 hover:underline"
              data-testid="v2-request-link"
            >
              {url}
            </a>
          </div>
          <button
            type="button"
            className="btn-secondary inline-flex items-center gap-2 px-3 py-1.5 text-xs"
            onClick={() => void navigator.clipboard?.writeText(url).then(() => setCopied(true))}
          >
            {copied ? t("v2.request.copied") : t("v2.request.copy")}
          </button>
          {short && full && (
            <>
              <button
                type="button"
                className="btn-secondary ml-2 inline-flex items-center gap-2 px-3 py-1.5 text-xs"
                onClick={() => void navigator.clipboard?.writeText(full).then(() => setFullCopied(true))}
                data-testid="v2-request-full-copy"
              >
                {fullCopied ? t("v2.request.copied") : t("v2.short.copyFull")}
              </button>
              <p className="text-xs text-p01-text-dim">{t("v2.short.note")}</p>
            </>
          )}
          <details className="text-xs text-p01-text-dim" data-testid="v2-request-raw">
            <summary className="cursor-pointer">{t("v2.request.rawSummary")}</summary>
            <p className="mt-1 break-all font-mono text-p01-text">{text}</p>
            <button
              type="button"
              className="btn-secondary mt-1 px-3 py-1 text-xs"
              onClick={() => void navigator.clipboard?.writeText(text).then(() => setRawCopied(true))}
            >
              {rawCopied ? t("v2.request.copied") : t("v2.request.rawCopy")}
            </button>
          </details>
        </div>
      )}
      {error && <p className="text-sm text-p01-red">{error}</p>}
      {error && backupRefused && <FreshBackupButton onDone={() => void ask()} />}
      {setupOpen && setup && <SetupDialog setup={setup} onClose={closeSetup} />}
    </div>
  );
}
