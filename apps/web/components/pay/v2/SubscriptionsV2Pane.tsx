"use client";

import { createContext, useContext, type ComponentType } from "react";
import { useT } from "@/i18n";

export type SubscriptionsView = "subscribe" | "manage";

/**
 * The classic Subscribe and Subscriptions tabs with the v2 switch on (founder 2026-10-04 point 12): they open the
 * subscriptions flow of lane wp9subs (create with the horizon preset, the list with pause, resume and stop, the real
 * state on reconnect). wp9ui imports no wp9subs file: the integration provides an entry through this context, built
 * from wp9subs' SubscriptionsEntry; until then the tab says plainly that it is not connected and offers no action.
 */
export const SubscriptionsV2Context = createContext<ComponentType<{ view: SubscriptionsView }> | null>(null);

export default function SubscriptionsV2Pane({ view }: { view: SubscriptionsView }) {
  const t = useT();
  const Entry = useContext(SubscriptionsV2Context);
  if (Entry) return <Entry view={view} />;
  return <div className="card p-4 text-sm text-p01-text-muted">{t("v2.subs.notConnected")}</div>;
}
