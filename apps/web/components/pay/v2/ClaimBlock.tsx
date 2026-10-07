"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { useT } from "@/i18n";
import { usePayV2 } from "@/lib/pay-v2/wire";
import type { ClaimSignerView } from "@/lib/pay-v2/core";
import { errorKey } from "@/lib/pay-v2/errors";
import { formatSol } from "@/lib/pay-v2/amount";
import { readClaimLink, slotsToSeconds } from "@/lib/pay-v2/claimLink";
import { formatWait, INPUT, LABEL, PRIMARY, WARN } from "./parts";
import SetupDialog from "./SetupDialog";

/**
 * Claim a link payment (founder 2026-10-04), in Receive: the link pasted here, or opened as /app#claim=..., shows its
 * amount and the wallet it is bound to; the connected wallet signs and the core's wallet.claim moves it into the
 * private balance. A wallet that is not the bound one is said plainly before any call (and the core's 'claim-key' is
 * mapped to the same words); an expired link cannot be claimed and says the payer can take it back.
 */
export default function ClaimBlock(props: {
  signer: ClaimSignerView | null;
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
  // WP10d point 54: the core refused a link bound to one of the user's deposit wallets or their funders until confirmed
  const [selfLink, setSelfLink] = useState(false);

  const link = text.trim() ? readClaimLink(text) : null;
  const short = (w: string) => `${w.slice(0, 4)}…${w.slice(-4)}`;
  const wrongWallet = !!link && !!props.signer && props.signer.publicKey !== link.wallet;
  const expired = !!link && props.slot !== null && props.slot > link.tExp;
  const needsSetup = !!setup && safeState(setup) !== "ready";
  const canClaim = !!wallet?.claim && !!props.signer && !!link && !wrongWallet && !expired && !busy;

  async function claim(confirmSelfLink = false) {
    if (!wallet?.claim || !props.signer || !link || !canClaim) return;
    if (needsSetup) return setSetupOpen(true);
    setBusy(true);
    setError(null);
    setSelfLink(false);
    try {
      if (confirmSelfLink) await wallet.claim(link.text, props.signer, { confirmSelfLink: true });
      else await wallet.claim(link.text, props.signer);
      setDone(link.amount);
    } catch (e) {
      if (typeof e === "object" && e !== null && (e as { code?: unknown }).code === "self-link") setSelfLink(true);
      else setError(t("v2.claim.failed").replace("{reason}", t(errorKey(e, "claimGeneric"))));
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
          {t("v2.claim.amount").replace("{amount}", formatSol(link.amount)).replace("{wallet}", short(link.wallet))}
        </p>
      )}
      {wrongWallet && link && (
        <p className={WARN} data-testid="v2-claim-wrong">
          {t("v2.claim.wrongWallet").replace("{wallet}", short(link.wallet))}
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
      {selfLink && link && (
        <div role="alertdialog" aria-labelledby="v2-claim-self-title" className={WARN} data-testid="v2-claim-self-link">
          <p id="v2-claim-self-title" className="font-medium">{t("v2.links.selfTitle")}</p>
          <p>{t("v2.links.selfClaim").replace("{address}", link.wallet)}</p>
          <div className="mt-2 flex gap-2">
            <button type="button" className="btn-secondary" onClick={() => setSelfLink(false)}>
              {t("v2.links.selfCancel")}
            </button>
            <button type="button" className="btn-secondary" onClick={() => void claim(true)}>
              {t("v2.links.selfConfirm")}
            </button>
          </div>
        </div>
      )}
      {error && <p className="text-sm text-p01-red">{error}</p>}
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
