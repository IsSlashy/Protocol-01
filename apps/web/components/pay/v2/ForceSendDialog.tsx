"use client";

import { useState } from "react";
import { useT } from "@/i18n";
import { canForce, FORCE_SENTENCE } from "@/lib/pay-v2/hold";

/**
 * The forced send's confirmation (founder D39): the one way a payment from money just added leaves before its hold
 * ends. The dialog says first what the user gives up (the receiver may link the payment to the deposit by time and
 * amount), then what does not change, then what waiting would do. The user ticks the exact sentence pool-core checks
 * (HOLD_FORCE_ACK, shown as it is) and presses Send now; `onConfirm` hands that sentence back, and only that value
 * lets lib/pay-v2/hold.ts forceHeldFor build the core's forceHeld.
 *
 * No dark pattern either way: the box starts unticked, the two buttons have the same style and size, the one that
 * sends is not the default (Enter does nothing, Escape closes), nothing is timed and nothing is said twice to push
 * the user toward one of them.
 */
export default function ForceSendDialog({ afterRequest, busy = false, onConfirm, onClose }: { afterRequest: boolean; busy?: boolean; onConfirm(sentence: string): void; onClose(): void }) {
  const t = useT();
  const [ticked, setTicked] = useState(false);
  const gloss = t("hold.force.sentenceGloss");
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      role="dialog"
      aria-modal
      aria-labelledby="p01-v2-force-title"
      onKeyDown={(e) => e.key === "Escape" && !busy && onClose()}
      data-testid="v2-force-dialog"
    >
      <div className="glass w-full max-w-md space-y-3 p-6">
        <p id="p01-v2-force-title" className="font-display text-p01-text">
          {t("hold.force.title")}
        </p>
        <p className="text-sm text-p01-text" data-testid="v2-force-giveup">
          {t("hold.force.giveUp")}
        </p>
        <p className="text-xs text-p01-text-muted">{t("hold.force.keep")}</p>
        <p className="text-xs text-p01-text-muted" data-testid="v2-force-wait">
          {t(afterRequest ? "hold.force.waitAfterRequest" : "hold.force.wait")}
        </p>
        <div>
          <p className="text-xs text-p01-text-muted">{t("hold.force.sentenceLabel")}</p>
          <label className="mt-1 flex items-start gap-2 text-sm text-p01-text">
            <input type="checkbox" className="mt-1" checked={ticked} disabled={busy} onChange={(e) => setTicked(e.target.checked)} data-testid="v2-force-tick" />
            <span data-testid="v2-force-sentence">{FORCE_SENTENCE}</span>
          </label>
          {gloss && <p className="mt-1 text-xs text-p01-text-muted">{gloss}</p>}
        </div>
        <p className="text-xs text-p01-text-dim">{t("hold.force.record")}</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn-secondary flex-1" onClick={onClose} disabled={busy} data-testid="v2-force-cancel">
            {t(afterRequest ? "hold.force.cancelAfterRequest" : "hold.force.cancel")}
          </button>
          <button type="button" className="btn-secondary flex-1" onClick={() => canForce({ ticked, busy }) && onConfirm(FORCE_SENTENCE)} disabled={!canForce({ ticked, busy })} data-testid="v2-force-confirm">
            {t("hold.force.confirm")}
          </button>
        </div>
      </div>
    </div>
  );
}
