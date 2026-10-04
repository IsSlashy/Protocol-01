"use client";

import { useEffect, useMemo, useState } from "react";
import { Loader2 } from "lucide-react";
import { useT } from "@/i18n";
import { usePayV2 } from "@/lib/pay-v2/wire";
import { errorKey } from "@/lib/pay-v2/errors";
import { formatSol } from "@/lib/pay-v2/amount";
import { slotsToSeconds } from "@/lib/pay-v2/claimLink";
import { formatWait } from "./parts";

/**
 * The payer's link payments nobody has claimed yet, under Advanced (founder 2026-10-04): each with its amount and the
 * wallet it is bound to, and "Take back" once it has expired, through the take-back the integration wires around the
 * core's buildClaimRefund (StyxWalletView.claimRefunds and refundClaim). Before expiry only the payee can claim it.
 */
export default function UnclaimedLinks({ slot }: { slot: bigint | null }) {
  const t = useT();
  const { wallet } = usePayV2();
  const [tick, setTick] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [taken, setTaken] = useState(false);
  useEffect(() => wallet?.on(() => setTick((n) => n + 1)), [wallet]);
  const open = useMemo(() => {
    try {
      return wallet?.claimRefunds?.().filter((c) => !c.claimed) ?? null;
    } catch {
      return null;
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

  const short = (w: string) => `${w.slice(0, 4)}…${w.slice(-4)}`;
  return (
    <div className="space-y-2 text-xs" data-testid="v2-unclaimed">
      <p className="font-display text-sm text-p01-text">{t("v2.takeBack.title")}</p>
      {!wallet?.claimRefunds || !wallet.refundClaim ? (
        <p className="text-p01-text-dim">{t("v2.takeBack.notConnected")}</p>
      ) : open && open.length === 0 ? (
        <p className="text-p01-text-dim">{taken ? t("v2.takeBack.done") : t("v2.takeBack.empty")}</p>
      ) : (
        <ul className="space-y-2">
          {(open ?? []).map((c) => {
            const expired = slot !== null && slot > c.tExp;
            return (
              <li key={c.id} className="card flex items-center justify-between gap-3 p-3">
                <div className="min-w-0">
                  <p className="font-mono text-sm text-p01-text">
                    {t("v2.takeBack.row").replace("{amount}", formatSol(c.lamports)).replace("{wallet}", short(c.wallet))}
                  </p>
                  {!expired && slot !== null && (
                    <p className="text-p01-text-dim">{t("v2.takeBack.waiting").replace("{wait}", formatWait(slotsToSeconds(c.tExp - slot)))}</p>
                  )}
                </div>
                {expired && (
                  <button
                    type="button"
                    onClick={() => void takeBack(c.id)}
                    disabled={!!busy}
                    className="btn-secondary inline-flex items-center gap-2 px-4 py-2 text-xs disabled:opacity-50"
                  >
                    {busy === c.id && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                    {t("v2.takeBack.button")}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {taken && open && open.length > 0 && <p className="text-p01-cyan">{t("v2.takeBack.done")}</p>}
      {error && <p className="text-p01-red">{error}</p>}
    </div>
  );
}
