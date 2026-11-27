"use client";

import { useState } from "react";
import { useT } from "@/i18n";
import type { HoldView } from "@/lib/pay-v2/core";
import ForceSendDialog from "./ForceSendDialog";
import HoldLine from "./HoldLine";

/**
 * A move between two balances of the same user that the hold on money just added holds (founder QP6, 2026-11-19):
 * bringing another balance in (BringInBalance) and the partner sweep (PartnerBalances). Both are private payments from
 * the other balance to a request of this one, through the scheduled send, so the other balance's hold applies to them
 * as to any payment. Until now they showed the generic wait. They now show the hold line (no number by default, D54)
 * and the forced send behind the same dialog as every other screen: `onForce` gets the sentence the user ticked, and
 * the caller hands it to its scheduled send (forceNow). Nothing here sends, stores or logs anything.
 *
 * Part 5 (review F6): `onStop` ends the move (the caller cancels its scheduled send; nothing was sent, the money stays
 * in the other balance). Until now a held move had no end but "Move it now" or leaving the page.
 */
export default function HeldMove({ hold, onForce, onStop, testid }: { hold: HoldView | null | undefined; onForce(sentence: string): void; onStop(): void; testid: string }) {
  const t = useT();
  const [dialog, setDialog] = useState(false);
  if (!hold || hold.state !== "held") return null;
  return (
    <div className="space-y-2" data-testid={testid}>
      <HoldLine view={hold} payment testid={`${testid}-line`} />
      {!hold.afterRequest && <p className="styx-tool-note">{t("hold.move.waiting")}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-secondary px-3 py-1 text-xs" onClick={() => setDialog(true)} data-testid={`${testid}-now`}>
          {t("hold.move.nowButton")}
        </button>
        <button type="button" className="btn-secondary px-3 py-1 text-xs" onClick={onStop} data-testid={`${testid}-stop`}>
          {t("hold.move.stop")}
        </button>
      </div>
      {dialog && (
        <ForceSendDialog
          afterRequest={hold.afterRequest}
          kind="move"
          onClose={() => setDialog(false)}
          onConfirm={(sentence) => {
            setDialog(false);
            onForce(sentence);
          }}
        />
      )}
    </div>
  );
}
