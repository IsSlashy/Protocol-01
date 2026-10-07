"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { useT } from "@/i18n";
import { usePayV2 } from "@/lib/pay-v2/wire";
import { errorKey, isBackupRefusal } from "@/lib/pay-v2/errors";
import { formatSol } from "@/lib/pay-v2/amount";
import { readClaimLink, slotsToSeconds } from "@/lib/pay-v2/claimLink";
import { formatWait, INPUT, LABEL, PRIMARY, WARN } from "./parts";
import SetupDialog from "./SetupDialog";
import { FreshBackupButton } from "./FreshBackup";

/**
 * Claim a link payment (founder 2026-10-04), in Receive: the link pasted here, or opened as /app#claim=..., shows its
 * amount; the core's wallet.claim signs with the one-time key the link carries (WP10e point 63, a bearer link) and
 * moves it into the private balance. No wallet signature is asked and no wallet of the holder appears on chain. The
 * screen says plainly that a link is like cash and that the sender can see when it is claimed. An expired link cannot
 * be claimed and says the payer can take it back.
 */
export default function ClaimBlock(props: {
  slot: bigint | null;
  initialLink?: string | null;
  /** off: the page around it says once what is not connected (/app Receive) */
  inlineNotice?: boolean;
}) {
  const t = useT();
  const { wallet, setup } = usePayV2();
  const [text, setText] = useState(props.initialLink ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<bigint | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const [backupRefused, setBackupRefused] = useState(false);

  const link = text.trim() ? readClaimLink(text) : null;
  const expired = !!link && props.slot !== null && props.slot > link.tExp;
  const needsSetup = !!setup && safeState(setup) !== "ready";
  const canClaim = !!wallet?.claim && !!link && !expired && !busy;

  async function claim() {
    if (!wallet?.claim || !link || !canClaim) return;
    if (needsSetup) return setSetupOpen(true);
    setBusy(true);
    setError(null);
    setBackupRefused(false);
    try {
      await wallet.claim(link.text);
      setDone(link.amount);
    } catch (e) {
      setError(t("v2.claim.failed").replace("{reason}", t(errorKey(e, "claimGeneric"))));
      setBackupRefused(isBackupRefusal(e));
    } finally {
      setBusy(false);
    }
  }

  if (done !== null) {
    return (
      <div className="card p-4" data-testid="v2-claim-done">
        <p className="text-sm text-p01-cyan">{t("v2.claim.done").replace("{amount}", formatSol(done))}</p>
      </div>
    );
  }

  return (
    <div className="card space-y-3 p-4" data-testid="v2-claim">
      <p className="font-display text-sm text-p01-text">{t("v2.claim.title")}</p>
      {wallet && !wallet.claim && props.inlineNotice !== false && <p className="text-xs text-p01-text-muted">{t("v2.claim.notConnected")}</p>}
      <div>
        <label htmlFor="p01-v2-claim" className={LABEL}>
          {t("v2.claim.label")}
        </label>
        <input
          id="p01-v2-claim"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setError(null);
          }}
          placeholder="styx-claim:…"
          spellCheck={false}
          autoComplete="off"
          disabled={busy}
          className={INPUT}
        />
      </div>
      {text.trim() && !link && (
        <p role="alert" className="text-xs text-p01-yellow">
          {t("v2.claim.invalid")}
        </p>
      )}
      {link && (
        <p className="text-xs text-p01-text-muted" data-testid="v2-claim-amount">
          {t("v2.claim.amount").replace("{amount}", formatSol(link.amount))}
        </p>
      )}
      {link && !expired && (
        <p className={WARN} data-testid="v2-claim-bearer">
          {t("v2.claim.bearer")}
        </p>
      )}
      {expired && (
        <p className={WARN} data-testid="v2-claim-expired">
          {t("v2.claim.expired")}
        </p>
      )}
      {link && !expired && props.slot !== null && (
        <p className="text-xs text-p01-text-dim">{t("v2.claim.expires").replace("{wait}", formatWait(slotsToSeconds(link.tExp - props.slot)))}</p>
      )}
      <button type="button" onClick={() => void claim()} disabled={!canClaim} aria-busy={busy || undefined} className={PRIMARY}>
        {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
        {busy ? t("v2.claim.claiming") : t("v2.claim.button")}
      </button>
      {error && <p className="text-sm text-p01-red">{error}</p>}
      {error && backupRefused && <FreshBackupButton onDone={() => void claim()} />}
      {setupOpen && setup && <SetupDialog setup={setup} onClose={() => setSetupOpen(false)} />}
    </div>
  );
}

function safeState(setup: { state(): string }) {
  try {
    return setup.state();
  } catch {
    return null;
  }
}
