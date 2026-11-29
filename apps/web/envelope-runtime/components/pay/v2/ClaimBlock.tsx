"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { useT } from "@/i18n/index";
import { usePayV2 } from "@/envelope-runtime/lib/pay-v2/wire";
import { errorKey, isBackupRefusal } from "@/envelope-runtime/lib/pay-v2/errors";
import { formatSol } from "@/envelope-runtime/lib/pay-v2/amount";
import { claimLinkFromFragment, isRecipientClaimFragment, readClaimLink, slotsToSeconds } from "@/envelope-runtime/lib/pay-v2/claimLink";
import { isFixedEnvelopePool } from "@protocol-01/pool-core/envelope/fixed-envelope";
import { mergeCredit } from "@protocol-01/pool-core/envelope/link-floor";
import { useShortLinkPaste } from "@/envelope-runtime/lib/pay-v2/shortLink";
import { formatWait, INPUT, LABEL, PRIMARY, WARN } from "@/envelope-runtime/components/pay/v2/parts";
import SetupDialog from "@/envelope-runtime/components/pay/v2/SetupDialog";
import { FreshBackupButton } from "@/envelope-runtime/components/pay/v2/FreshBackup";

/**
 * Claim a link payment (founder 2026-10-04), in Receive: the link pasted here, or opened as /app#claim=..., shows its
 * amount; the core's wallet.claim signs with the one-time key the link carries (WP10e point 63, a bearer link) and
 * moves it into the private balance. No wallet signature is asked and no wallet of the holder appears on chain. The
 * screen says plainly that a link is like cash and that the sender can see when it is claimed. An expired link cannot
 * be claimed and says the payer can take it back.
 *
 * A link opened within about one epoch of its payment (WP10e section E, devnet 2026-10-07): the holder syncs completed
 * epochs, so the claim note is not found yet and the core refuses 'claim-unlanded'. The card then says in plain words
 * that the payment is still landing, syncs again and tries by itself every CLAIM_RETRY_MS, for at most
 * CLAIM_RETRY_FOR_MS (docs essentials 5a). Each try stops in the core before any proof or hand-over until the note is
 * found, so a retry sends nothing.
 *
 * privacy-2026-11 fix 10: the card says what reaches the private balance (the link's amount less the fee F), and a link
 * too small for its claim to keep anything (under V_min after F, the pool's own config) cannot be claimed: the core
 * refuses it before any proof too ('link-credits-nothing'), so its SOL stay in the link. The done line says what the
 * core credited.
 */
export const CLAIM_RETRY_MS = 20_000;
export const CLAIM_RETRY_FOR_MS = 15 * 60_000;

const isUnlanded = (e: unknown) => typeof e === "object" && e !== null && (e as { code?: unknown }).code === "claim-unlanded";

export default function ClaimBlock(props: {
  slot: bigint | null;
  initialLink?: string | null;
  v1Identity?: (() => Promise<string | null>) | null;
  /** off: the page around it says once what is not connected (/app Receive) */
  inlineNotice?: boolean;
}) {
  const t = useT();
  const { wallet, setup } = usePayV2();
  const params = (() => {
    try {
      return wallet?.poolParams?.() ?? null;
    } catch {
      return null;
    }
  })();
  const [text, setText] = useState(props.initialLink ?? "");
  const [address, setAddress] = useState("");
  const [opened, setOpened] = useState<{ sealed: string; claim: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<bigint | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const [backupRefused, setBackupRefused] = useState(false);
  const [landing, setLanding] = useState(false);
  // w1fix-2026-10-17: the relayer is catching up with the pool and kept nothing; the core claims again by itself
  const [catchingUp, setCatchingUp] = useState(false);
  useEffect(() => wallet?.on?.((e) => e.kind === "relayerCatchingUp" && setCatchingUp(true)), [wallet]);
  // the retries stop when the card goes away
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // founder 2026-10-16: a pasted short link (/r#...) becomes the claim link it holds
  useShortLinkPaste(text, (payload) => payload.startsWith("styx-claim:") && setText(payload));
  const hashAt = text.indexOf("#");
  const fragment = hashAt >= 0 ? claimLinkFromFragment(text.slice(hashAt)) : text.trim();
  const sealed = fragment && isRecipientClaimFragment(fragment) ? fragment : null;
  const link = sealed ? (opened?.sealed === sealed ? readClaimLink(opened.claim) : null) : readClaimLink(text);
  const envelopePool = !!params && isFixedEnvelopePool(params);
  const strict = envelopePool || true;
  const expired = !!link && props.slot !== null && props.slot > link.tExp;
  const needsSetup = !!setup && safeState(setup) !== "ready";
  // what the claim credits (null until the pool's config is read); 0 = too small, nothing would be kept
  const credit = link && params ? mergeCredit(link.amount, params) : null;
  const tooSmall = credit === 0n;
  const canClaim = !!wallet?.claim && !!link && !expired && !tooSmall && !busy;

  async function useEnvelopeIdentity(action: "address" | "open") {
    if (busy || !props.v1Identity || !envelopePool) return;
    setBusy(true);
    setError(null);
    try {
      const meta = await props.v1Identity();
      if (!meta) throw new Error();
      const worker = await import("@/lib/privacy/shieldClient");
      if (action === "address") {
        const publicAddress = await worker.fetchNoteReceiveAddress(meta);
        if (alive.current) setAddress(publicAddress);
      } else if (sealed) {
        const claim = await worker.openRecipientClaimForIdentity(meta, sealed);
        if (!readClaimLink(claim)) throw new Error();
        if (alive.current) setOpened({ sealed, claim });
      }
    } catch {
      if (alive.current) setError(t(action === "open" ? "v2.claim.openError" : "v2.claim.identityError"));
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  async function claim() {
    if (!wallet?.claim || !link || !canClaim) return;
    if (needsSetup) return setSetupOpen(true);
    setBusy(true);
    setError(null);
    setBackupRefused(false);
    setCatchingUp(false);
    const started = Date.now();
    try {
      for (;;) {
        try {
          const r = await wallet.claim(link.text);
          if (alive.current) setDone(typeof r?.credited === "bigint" ? r.credited : (credit ?? link.amount));
          return;
        } catch (e) {
          if (!isUnlanded(e)) throw e;
          if (!alive.current) return;
          if (Date.now() - started >= CLAIM_RETRY_FOR_MS) {
            setError(t("v2site.claim.landingStill").replace("{minutes}", String(Math.round(CLAIM_RETRY_FOR_MS / 60_000))));
            return;
          }
          setLanding(true);
          wallet.resync?.();
          await new Promise((r) => setTimeout(r, CLAIM_RETRY_MS));
          if (!alive.current) return;
        }
      }
    } catch (e) {
      if (!alive.current) return;
      setError(t("v2.claim.failed").replace("{reason}", t(errorKey(e, "claimGeneric"))));
      setBackupRefused(isBackupRefusal(e));
    } finally {
      if (alive.current) {
        setBusy(false);
        setLanding(false);
        setCatchingUp(false);
      }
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
      {envelopePool && props.v1Identity && <div>
        <button type="button" className="btn-secondary px-3 py-1 text-xs" disabled={busy}
          onClick={() => void useEnvelopeIdentity("address")}>{t("v2.claim.showAddress")}</button>
        {address && <textarea aria-label={t("v2.claim.showAddress")} className={INPUT}
          value={address} readOnly onFocus={event => event.target.select()} />}
      </div>}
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
            setOpened(null);
            setError(null);
          }}
          placeholder="styx-claim:…"
          spellCheck={false}
          autoComplete="off"
          disabled={busy}
          className={INPUT}
        />
      </div>
      {sealed && !link && <div>
        <p className="text-xs">{t(!envelopePool || !props.v1Identity ? "v2.claim.connectEnvelope" : "v2.claim.sealedOpen")}</p>
        <button type="button" className="btn-secondary px-3 py-1 text-xs" disabled={busy || !envelopePool || !props.v1Identity}
          onClick={() => void useEnvelopeIdentity("open")}>{t("v2.claim.openEnvelope")}</button>
      </div>}
      {text.trim() && !link && !sealed && (
        <p role="alert" className="text-xs text-p01-yellow">
          {t("v2.claim.invalid")}
        </p>
      )}
      {link && (
        <p className="text-xs text-p01-text-muted" data-testid="v2-claim-amount">
          {t("v2.claim.amount").replace("{amount}", formatSol(link.amount))}
        </p>
      )}
      {link && !expired && params && credit !== null && credit > 0n && (
        <p className="text-xs text-p01-text-muted" data-testid="v2-claim-credit">
          {t("v2.claim.credit").replace("{fee}", formatSol(params.F)).replace("{credit}", formatSol(credit))}
        </p>
      )}
      {link && !expired && params && tooSmall && (
        <p className={WARN} data-testid="v2-claim-too-small">
          {t("v2.claim.tooSmall").replace("{fee}", formatSol(params.F)).replace("{min}", formatSol(params.V_min))}
        </p>
      )}
      {link && !sealed && !expired && !tooSmall && (
        <p className={WARN} data-testid="v2-claim-bearer">
          {t("v2.claim.bearer")}
        </p>
      )}
      {expired && (
        <p className={WARN} data-testid="v2-claim-expired">
          {t(strict ? "v2.claim.strictExpired" : "v2.claim.expired")}
        </p>
      )}
      {link && !expired && props.slot !== null && (
        <p className="text-xs text-p01-text-dim">{t(strict ? "v2.claim.strictExpires" : "v2.claim.expires").replace("{wait}", formatWait(slotsToSeconds(link.tExp - props.slot)))}</p>
      )}
      <button type="button" onClick={() => void claim()} disabled={!canClaim} aria-busy={busy || undefined} className={PRIMARY}>
        {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
        {busy ? t("v2.claim.claiming") : t("v2.claim.button")}
      </button>
      {landing && (
        <p role="status" className="text-xs text-p01-text-muted" data-testid="v2-claim-landing">
          {t("v2site.claim.landing")}
        </p>
      )}
      {busy && catchingUp && (
        <p role="status" className="text-xs text-p01-text-muted" data-testid="v2-claim-catching-up">
          {t(strict ? "v2.send.strictCatchingUp" : "v2.claim.catchingUp")}
        </p>
      )}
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
