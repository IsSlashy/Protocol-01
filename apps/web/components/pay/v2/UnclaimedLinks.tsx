"use client";

import { useEffect, useMemo, useState } from "react";
import { Loader2 } from "lucide-react";
import { useT } from "@/i18n";
import { usePayV2 } from "@/lib/pay-v2/wire";
import { copyWhenReady } from "@/lib/pay-v2/shortLink";
import { errorKey } from "@/lib/pay-v2/errors";
import { formatSol } from "@/lib/pay-v2/amount";
import { claimShareUrl, slotsToSeconds } from "@/lib/pay-v2/claimLink";
import { isSealedEnvelopeShare } from "@/lib/pay-v2/recipientClaim";
import { isFixedEnvelopePool } from "@protocol-01/pool-core/fixed-envelope";
import { formatWait } from "./parts";

/**
 * The payer's link payments nobody has claimed yet, as one row of the Advanced list (founder 2026-10-04), shown only
 * while there is at least one (nothing at all otherwise, wired or not): the title with a count badge, and under it one
 * line per unclaimed link with its amount and a copy of the bearer link, and "Take back" once it has expired, through the take-back the
 * integration wires around the core's buildClaimRefund (StyxWalletView.claimRefunds and refundClaim). Before expiry
 * only the payee can claim it.
 * xlock2-2026-10-18: a link locked to one X account is copied again locked (its short link only, never the free link)
 * and its lock can be cancelled (nobody can claim it from then on; the take-back still waits for the expiry).
 * verify10-2026-10-18: a link payment back from the 24 words alone has lost its lock draft, so it may be locked: its
 * free link is not offered (said, take-back after expiry) unless `neverLocked`, which only /app's own balance passes.
 */
export default function UnclaimedLinks({ slot, neverLocked = false }: { slot: bigint | null; neverLocked?: boolean }) {
  const t = useT();
  const { wallet } = usePayV2();
  const [tick, setTick] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [taken, setTaken] = useState(false);
  useEffect(() => wallet?.on(() => setTick((n) => n + 1)), [wallet]);
  const wired = !!wallet?.claimRefunds && !!wallet.refundClaim;
  const envelopeProfile = useMemo(() => {
    if (process.env.NEXT_PUBLIC_STYX_FIXED_ENVELOPES === "1") return true;
    try {
      const p = wallet?.poolParams();
      return !!p && isFixedEnvelopePool(p);
    } catch { return true; }
  }, [wallet, tick]);
  const open = useMemo(() => {
    try {
      return wallet?.claimRefunds?.().filter((c) => !c.claimed) ?? [];
    } catch {
      return [];
    }
  }, [wallet, tick, taken]);

  async function takeBack(id: string) {
    if (!wallet?.refundClaim || busy) return;
    setBusy(id);
    setError(null);
    try {
      await wallet.refundClaim(id);
      setTaken(true);
    } catch (e) {
      setError(t("v2.takeBack.failed").replace("{reason}", t(errorKey(e, "sendGeneric"))));
    } finally {
      setBusy(null);
    }
  }

  if (!wired || open.length === 0) return null;
  return (
    <div data-testid="v2-unclaimed">
      <div className="styx-tool-row">
        <div className="min-w-0">
          <p className="styx-tool-title">
            {t("v2.takeBack.title")}{" "}
            <span className="styx-badge" data-testid="v2-unclaimed-count">
              {open.length}
            </span>
          </p>
          {taken && <p className="styx-tool-note text-p01-cyan">{t("v2.takeBack.done")}</p>}
          {error && <p className="styx-tool-note text-p01-red">{error}</p>}
        </div>
      </div>
      <ul className="space-y-1 pb-3">
        {open.map((c) => {
          const expired = slot !== null && slot > c.tExp;
          const sealedOnly = envelopeProfile || c.recipientEnvelope;
          return (
            <li key={c.id} className="flex items-center justify-between gap-3 py-1 text-xs">
              <div className="min-w-0">
                <p className="font-mono text-p01-text">{t("v2.takeBack.row").replace("{amount}", formatSol(c.lamports))}</p>
                {sealedOnly ? <EnvelopeHistoryLink id={c.id} /> : c.link && c.lockUnknown && !neverLocked ? (
                  <p className="styx-tool-note" data-testid="v2-restored-note">
                    {t("xlock.frame.restoredNote")}
                  </p>
                ) : (
                  c.link && <CopyLinkAgain link={c.link} label={t("v2.takeBack.copy")} />
                )}
                {!sealedOnly && c.locked && <LockedRow locked={c.locked} />}
                {!expired && slot !== null && (
                  <p className="styx-tool-note">{t(sealedOnly ? "v2.takeBack.strictWaiting" : "v2.takeBack.waiting").replace("{wait}", formatWait(slotsToSeconds(c.tExp - slot)))}</p>
                )}
              </div>
              {expired && (
                <button type="button" onClick={() => void takeBack(c.id)} disabled={!!busy} className="styx-tool-btn inline-flex items-center gap-2">
                  {busy === c.id && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                  {t("v2.takeBack.button")}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function EnvelopeHistoryLink({ id }: { id: string }) {
  const { wallet } = usePayV2();
  const t = useT();
  const [share, setShare] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    setShare(null);
    void wallet?.loadEnvelopeShare?.(id).then(link => {
      if (current && link && isSealedEnvelopeShare(link)) setShare(link);
    }).catch(() => {});
    return () => { current = false; };
  }, [id, wallet]);
  return share ? <button type="button" className="styx-tool-note underline underline-offset-2"
    onClick={() => void copyWhenReady(Promise.resolve(claimShareUrl(share, window.location.origin)))}>{t("v2.takeBack.copy")}</button> : null;
}

/**
 * xlock2-2026-10-18: a locked link payment's row: its short link copied again (the locked text's, the same as at the
 * send; none made now: said, nothing copied), and "Cancel the lock" while it holds; once cancelled, said.
 */
function LockedRow({ locked }: { locked: { text: string; lockId: Uint8Array; cancelled: boolean } }) {
  const t = useT();
  const { wallet } = usePayV2();
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (locked.cancelled)
    return (
      <p className="styx-tool-note" data-testid="v2-lock-cancelled">
        {t("xlock.frame.cancelled")}
      </p>
    );
  async function copy() {
    setNote(null);
    const made = (async () => {
      const u = wallet?.shortLink ? await wallet.shortLink("claim", locked.text).catch(() => null) : null;
      if (!u) throw new Error("no locked short link");
      return u;
    })();
    // the promise goes to the clipboard: a failed put rejects it, and nothing at all is copied
    await copyWhenReady(made).catch(() => setNote(t("xlock.frame.copyFailed")));
  }
  async function cancel() {
    if (!wallet?.cancelXLock || busy) return;
    setBusy(true);
    setNote(null);
    const out = await wallet.cancelXLock(locked.lockId).catch(() => "error" as const);
    setBusy(false);
    if (out !== "deleted" && out !== "missing") setNote(t("xlock.frame.cancelFailed"));
  }
  return (
    <div data-testid="v2-locked-row">
      <p className="styx-tool-note">{t("xlock.frame.lockedNote")}</p>
      <button type="button" className="styx-tool-note underline underline-offset-2" onClick={() => void copy()} data-testid="v2-locked-copy">
        {t("v2.takeBack.copy")}
      </button>
      {wallet?.cancelXLock && (
        <button type="button" className="styx-tool-note ml-3 underline underline-offset-2" onClick={() => void cancel()} disabled={busy} data-testid="v2-lock-cancel">
          {t("xlock.frame.cancelLock")}
        </button>
      )}
      {note && (
        <p className="styx-tool-note text-p01-yellow" role="status" data-testid="v2-locked-note">
          {note}
        </p>
      )}
    </div>
  );
}

/**
 * Copies the link again: its short link when the core makes one (founder 2026-10-16), else the full one. The short link
 * is made on the click only (no sealed put per row at every open); the clipboard gets the promise where the browser
 * takes one, so the put's wait does not lose the click.
 */
function CopyLinkAgain({ link, label }: { link: string; label: string }) {
  const { wallet } = usePayV2();
  async function copy() {
    await copyWhenReady((async () => (wallet?.shortLink ? await wallet.shortLink("claim", link).catch(() => null) : null) ?? claimShareUrl(link, window.location.origin))());
  }
  return (
    <button type="button" className="styx-tool-note underline underline-offset-2" onClick={() => void copy()} data-testid="v2-takeback-copy">
      {label}
    </button>
  );
}
