"use client";

import { useEffect, useState } from "react";
import { HOLD_COUNT_MAX, OWN_EXIT_CAP_MAX_SECONDS } from "@protocol-01/pool-core";
import { useT } from "@/i18n";
import { usePayV2 } from "@/lib/pay-v2/wire";
import FreeAmountTopUp from "./FreeAmountTopUp";
import { WARN } from "./parts";

/**
 * "Add money", the first step of /app (founder D45: a standing balance is the default path). A payment is private
 * without a wait only from money that is through its hold, so the product steers to adding money ahead of time, before
 * any request is on screen. This is also the screen that takes the deposit, so it is where the user learns, BEFORE the
 * deposit, that money just added is held, that the hold has no fixed end, that it covers the whole balance, and what
 * the two ways out are (wait, or the forced send). The deposit itself is the classic top-up (FreeAmountTopUp), from a
 * one-time address by default as everywhere else in this app.
 *
 * The one figure on this screen is read from pool-core: the most the hold can ask for (the wallet's own HoldView.of,
 * HOLD_COUNT_MAX until a balance is open). D50 (founder 2026-11-19): taking money back to the user's own wallet is
 * held the same way, said here before the deposit (`add.how`, `add.ownExit`). D60 (founder 2026-11-27): the one
 * exception, a withdrawal to the very wallet that made the deposit, is said right after it with the exit guard's
 * limit read from pool-core (`add.ownExitBack`); it does not cover a deposit made through a one-time address, the
 * default route of this screen, and the sentence says so.
 */
export default function AddMoney({ empty, onBusyChange, onGoSend }: { empty?: boolean; onBusyChange?: (busy: boolean) => void; onGoSend?: () => void }) {
  const t = useT();
  const { wallet } = usePayV2();
  let of: number = HOLD_COUNT_MAX;
  try {
    of = wallet?.moneyHold?.().of ?? HOLD_COUNT_MAX;
  } catch {
    // a balance not open yet: the core's constant
  }
  // Copy review H4 (2026-11-19): adding money holds the WHOLE balance again (D46). For a user who already has money
  // that is the one consequence of this click that costs something, so it is said above the amount field, unfolded,
  // from what the balance holds now: money ready to pay, or money already held.
  const [, setTick] = useState(0);
  useEffect(() => wallet?.on(() => setTick((n) => n + 1)), [wallet]);
  let reHold: "reHoldReady" | "reHoldHeld" | null = null;
  try {
    const b = wallet?.balance();
    if (b && b.v2.lamports > 0n) reHold = wallet?.moneyHold?.().state === "held" ? "reHoldHeld" : "reHoldReady";
  } catch {
    // a balance not open yet has nothing to hold again
  }
  return (
    <div className="card min-w-0 space-y-4 p-4" data-testid="v2-add-money">
      <p className="font-display text-sm text-p01-text">{t("hold.add.title")}</p>
      {empty && (
        <p className="text-xs text-p01-cyan" data-testid="v2-add-empty">
          {t("hold.add.emptyHint")}
        </p>
      )}
      <p className="text-xs text-p01-text-muted">{t("hold.add.lead")}</p>
      <div className={WARN} data-testid="v2-add-held">
        <p>{t("hold.add.how").replace("{of}", String(of))}</p>
        <p className="mt-1">{t("hold.add.length")}</p>
        <p className="mt-1">{t("hold.add.forceShort")}</p>
        <details className="mt-1">
          <summary className="cursor-pointer">{t("hold.add.more")}</summary>
          <p className="mt-1">{t("hold.add.whole")}</p>
          <p className="mt-1">{t("hold.add.force")}</p>
          <p className="mt-1">{t("hold.add.request")}</p>
          <p className="mt-1">{t("hold.line.notPeople")}</p>
          <p className="mt-1" data-testid="v2-add-own-exit">
            {t("hold.add.ownExit")}
          </p>
          <p className="mt-1" data-testid="v2-add-own-exit-back">
            {t("hold.add.ownExitBack").replace("{minutes}", String(OWN_EXIT_CAP_MAX_SECONDS / 60))}
          </p>
          <p className="mt-1">{t("hold.add.paidBefore")}</p>
        </details>
      </div>
      {reHold && (
        <p className={WARN} role="note" data-testid="v2-add-rehold">
          {t(`hold.add.${reHold}`)}
        </p>
      )}
      <FreeAmountTopUp oneTime onBusyChange={onBusyChange} />
      {onGoSend && (
        <button type="button" className="text-xs text-p01-text-muted underline underline-offset-2 hover:text-p01-cyan" onClick={onGoSend} data-testid="v2-add-go-send">
          {t("hold.add.goSend")}
        </button>
      )}
    </div>
  );
}
