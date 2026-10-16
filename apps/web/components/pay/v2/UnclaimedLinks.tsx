"use client";

import { useEffect, useMemo, useState } from "react";
import { Loader2 } from "lucide-react";
import { useT } from "@/i18n";
import { usePayV2 } from "@/lib/pay-v2/wire";
import { errorKey } from "@/lib/pay-v2/errors";
import { formatSol } from "@/lib/pay-v2/amount";
import { claimShareUrl, slotsToSeconds } from "@/lib/pay-v2/claimLink";
import { formatWait } from "./parts";

/**
 * The payer's link payments nobody has claimed yet, as one row of the Advanced list (founder 2026-10-04), shown only
 * while there is at least one (nothing at all otherwise, wired or not): the title with a count badge, and under it one
 * line per unclaimed link with its amount and a copy of the bearer link, and "Take back" once it has expired, through the take-back the
 * integration wires around the core's buildClaimRefund (StyxWalletView.claimRefunds and refundClaim). Before expiry
 * only the payee can claim it.
 */
export default function UnclaimedLinks({ slot }: { slot: bigint | null }) {
  const t = useT();
  const { wallet } = usePayV2();
  const [tick, setTick] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [taken, setTaken] = useState(false);
  useEffect(() => wallet?.on(() => setTick((n) => n + 1)), [wallet]);
  const wired = !!wallet?.claimRefunds && !!wallet.refundClaim;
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
            {t("v2.takeBack.title")}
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
          return (
            <li key={c.id} className="flex items-center justify-between gap-3 py-1 text-xs">
              <div className="min-w-0">
                <p className="font-mono text-p01-text">{t("v2.takeBack.row").replace("{amount}", formatSol(c.lamports))}</p>
                {c.link && <CopyLinkAgain link={c.link} label={t("v2.takeBack.copy")} />}
                {!expired && slot !== null && (
                  <p className="styx-tool-note">{t("v2.takeBack.waiting").replace("{wait}", formatWait(slotsToSeconds(c.tExp - slot)))}</p>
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

/**
 * Copies the link again: its short link when the core makes one (founder 2026-10-16), else the full one. The short link
 * is made on the click only (no sealed put per row at every open); the clipboard gets the promise where the browser
 * takes one, so the put's wait does not lose the click.
 */
function CopyLinkAgain({ link, label }: { link: string; label: string }) {
  const { wallet } = usePayV2();
  async function copy() {
    const text = (async () => (wallet?.shortLink ? await wallet.shortLink("claim", link).catch(() => null) : null) ?? claimShareUrl(link, window.location.origin))();
    if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
      try {
        await navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((x) => new Blob([x], { type: "text/plain" })) })]);
        return;
      } catch {
        // this browser takes no promise in a ClipboardItem: the text itself below
      }
    }
    await navigator.clipboard?.writeText(await text);
  }
  return (
    <button type="button" className="styx-tool-note underline underline-offset-2" onClick={() => void copy()} data-testid="v2-takeback-copy">
      {label}
    </button>
  );
}
