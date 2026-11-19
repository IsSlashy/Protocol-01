"use client";

import { useEffect, useState } from "react";
import { useT } from "@/i18n";
import { usePayV2 } from "@/lib/pay-v2/wire";
import type { HoldView } from "@/lib/pay-v2/core";
import { holdShown, holdWords } from "@/lib/pay-v2/hold";
import { WARN } from "./parts";

/**
 * The hold line (founder D42, D48: "N of 40"): what the screen says while money just added is held. It draws what
 * lib/pay-v2/hold.ts holdShown gives and nothing more: the public count and the most the hold can ask for, or the
 * request case with no count. Nothing once the hold ended. No date, no countdown, no bar: a bar toward 40 would read
 * as progress toward an end the wallet keeps secret.
 *
 * The count is in the text only: no data attribute, no title, no id carries it, and nothing here logs, stores or
 * sends anything. The longer words are folded, as the other notices of this app are; in the request case the one
 * note says the only two ways on, and is shown.
 */
export default function HoldLine({ view, tone = "warn", testid = "v2-hold-line" }: { view: HoldView | null | undefined; tone?: "warn" | "quiet"; testid?: string }) {
  const t = useT();
  const words = holdWords(t, holdShown(view));
  if (!words) return null;
  // (copy review M8: the live region is the line alone, never the fold a user opens and closes)
  return (
    <div className={tone === "warn" ? WARN : "text-xs text-p01-text-muted"} data-testid={testid}>
      <p role="status">{words.line}</p>
      {words.folded ? (
        <details className="mt-1">
          <summary className="cursor-pointer">{t("hold.line.details")}</summary>
          <Notes notes={words.notes} />
        </details>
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
