"use client";

import { useEffect, useId, useState } from "react";
import { useT } from "@/i18n";
import { usePayV2 } from "@/lib/pay-v2/wire";
import type { HoldView } from "@/lib/pay-v2/core";
import { holdShown, holdWords, queueWords } from "@/lib/pay-v2/hold";
import { WARN } from "./parts";

/**
 * The hold line: what the screen says while money just added is held. It draws what lib/pay-v2/hold.ts holdShown
 * gives and nothing more. Nothing once the hold ended. No date, no countdown, no bar: a bar toward 40 would read as
 * progress toward an end the wallet keeps secret.
 *
 * D54 (founder 2026-11-19): by default it says "held" and NO number. The count "N of at most 40" (D42, D48) is drawn
 * only once the user unfolds the detail, with the warning not to share it right under it. Until then the count is not
 * in the page at all: not in the text, not in a folded element, not in an attribute, a title, an aria label or an id.
 * A screenshot, a copy of the page or a reader of its markup in the default state gets "held" and nothing else FROM
 * THIS LINE. That is a claim about this component, not about the card around it: until part 5 (review F2) the Send
 * card drew a count of its own beside it (the young-note line); the card now draws none while the hold holds
 * (FreeAmountSend). The fold is a button that mounts the detail, not a <details> element (whose content stays in the
 * markup while closed). It closes by itself when the hold ends, so a later hold starts folded again.
 * D59: beside a payment from old money the default line says that the amount is what holds it (still no figure).
 *
 * `payment`: the line is beside a payment of a known amount (D53's wording, see holdWords). Nothing here logs, stores
 * or sends anything. In the request case the one note says why it cannot leave, and is shown; it has no count.
 *
 * Part 6 (D63, D64, founder 2026-11-28): `estimateHow` adds, under the fold, what the queue's arrival estimate is made
 * of (lib/pay-v2/hold.ts queueWords). `takeBack`: the user's own money only (an own withdrawal, a move), the one control
 * that sends it before its hold ends; it is drawn INSIDE the unfolded detail and nowhere else, so the default flow
 * never shows it. `lineless`: a queued payment says "queued" already; the line is drawn only for old money (D59).
 */
export default function HoldLine({
  view,
  tone = "warn",
  testid = "v2-hold-line",
  payment = false,
  alone = false,
  estimateHow = false,
  takeBack,
  lineless = false,
}: {
  view: HoldView | null | undefined;
  tone?: "warn" | "quiet";
  testid?: string;
  payment?: boolean;
  /** review F1: a payment to a request or by a link, which the wallet cannot add up */
  alone?: boolean;
  estimateHow?: boolean;
  takeBack?: { label: string; onPress(): void };
  lineless?: boolean;
}) {
  const t = useT();
  const shown = holdShown(view);
  const words = holdWords(t, shown, { payment, alone });
  const [open, setOpen] = useState(false);
  const detailId = useId();
  const countable = shown.kind === "held";
  useEffect(() => {
    if (!countable) setOpen(false);
  }, [countable]);
  if (!words) return null;
  // (copy review M8: the live region is the line alone, never the fold a user opens and closes)
  const how = estimateHow ? queueWords(t, view, null)?.how : null;
  return (
    <div className={tone === "warn" ? WARN : "text-xs text-p01-text-muted"} data-testid={testid}>
      {(!lineless || (shown.kind === "held" && shown.old)) && <p role="status">{words.line}</p>}
      {words.folded ? (
        <>
          <button
            type="button"
            className="mt-1 cursor-pointer text-left underline underline-offset-2"
            aria-expanded={open}
            aria-controls={open ? detailId : undefined}
            onClick={() => setOpen((v) => !v)}
            data-testid={`${testid}-more`}
          >
            {t("hold.line.details")}
          </button>
          {open && countable && (
            <div id={detailId} data-testid={`${testid}-detail`}>
              <p className="mt-1" data-testid={`${testid}-count`}>
                {words.count}
              </p>
              <p className="mt-1">{words.countNote}</p>
              <Notes notes={words.notes} />
              {how && (
                <p className="mt-1" data-testid={`${testid}-estimate-how`}>
                  {how}
                </p>
              )}
              {takeBack && (
                <button type="button" className="btn-secondary mt-2 px-3 py-1 text-xs" onClick={takeBack.onPress} data-testid={`${testid}-take-back`}>
                  {takeBack.label}
                </button>
              )}
            </div>
          )}
        </>
      ) : (
        <Notes notes={words.notes} />
      )}
    </div>
  );
}

function Notes({ notes }: { notes: string[] }) {
  return (
    <>
      {notes.map((n) => (
        <p key={n} className="mt-1">
          {n}
        </p>
      ))}
    </>
  );
}

/**
 * The hold of the balance itself, with no payment at hand (pool-core moneyHold, local, no read): under the private
 * balance, so a user who added money sees it is held before trying to pay. It is read again at the core's own events
 * only (a sync that ended, a deposit that landed): this component starts no timer and asks for nothing, so the page
 * behaves the same held or ready.
 */
export function BalanceHold() {
  const { wallet } = usePayV2();
  const [, setTick] = useState(0);
  useEffect(() => wallet?.on(() => setTick((n) => n + 1)), [wallet]);
  let view: HoldView | null = null;
  try {
    view = wallet?.moneyHold?.() ?? null;
  } catch {
    // a balance that is locked or not synced yet has no hold to show
    view = null;
  }
  return <HoldLine view={view} tone="quiet" testid="v2-balance-hold" />;
}
