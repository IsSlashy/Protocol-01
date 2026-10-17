"use client";

import { useEffect, useRef, useState, type ComponentType } from "react";
import { useT } from "@/i18n";
import { PRIMARY, WARN } from "@/components/pay/v2/parts";
import type { Integrator } from "@/lib/embed/integrators";
import { acceptPair, fundMessage, newNonce, pairedMessage, pairUrl } from "@/lib/embed/pairing";

/**
 * The one place a partner frame's key model lives (sdkv2-2026-10-17). Founder pick of that day: model A, "a styx.cash
 * tab, once" (lib/embed/pairing.ts, components/embed/PairPage.tsx). A model hands the frame the partner balance's 24
 * words (never shown) and a session that can ask the same first-party step to fund the balance; the frame,
 * PayV2Live's `frame` prop and the funding see only this interface.
 */
export interface FrameKeySession {
  /** the first-party step can still be asked (its tab is open) */
  alive(): boolean;
  /** pay this request from the user's own balance, or null: nothing to pay; the step then ends (the tab closes) */
  fund(request: string | null): void;
}

export interface FrameKeyModel {
  id: string;
  /** the frame holds no balance for this site: get its words; `fundOnly` when it has one and only lacks funds */
  Setup: ComponentType<{ integrator: Integrator; fundOnly?: boolean; onWords: (words: string[], session: FrameKeySession) => void }>;
}

/** Model A: one light styx.cash tab, opened from the user's click, answering this frame only. */
function openTab(integrator: Integrator, onWords: (words: string[], session: FrameKeySession) => void): "blocked" | (() => void) {
  const nonce = newNonce();
  const origin = window.location.origin;
  // a tab of styx.cash itself, first party: its opener is this frame, so it can answer this frame and nobody else
  const tab = window.open(pairUrl(origin, integrator.id, nonce), "_blank");
  if (!tab) return "blocked";
  const session: FrameKeySession = {
    alive: () => !tab.closed,
    fund: (request) => {
      if (!tab.closed) tab.postMessage(fundMessage(nonce, request), origin);
    },
  };
  const onMessage = (e: MessageEvent) => {
    const words = acceptPair({ origin: e.origin, source: e.source, data: e.data }, { tab, origin, integratorId: integrator.id, nonce });
    if (!words) return;
    window.removeEventListener("message", onMessage);
    onWords(words, session);
    tab.postMessage(pairedMessage(nonce), origin);
  };
  window.addEventListener("message", onMessage);
  return () => window.removeEventListener("message", onMessage);
}

function TabSetup({ integrator, fundOnly, onWords }: { integrator: Integrator; fundOnly?: boolean; onWords: (w: string[], s: FrameKeySession) => void }) {
  const t = useT();
  const [state, setState] = useState<"idle" | "waiting" | "blocked">("idle");
  const off = useRef<(() => void) | null>(null);
  useEffect(() => () => off.current?.(), []);
  const start = () => {
    off.current?.();
    const r = openTab(integrator, onWords);
    if (r === "blocked") return setState("blocked");
    off.current = r;
    setState("waiting");
  };
  return (
    <div className="space-y-2" data-testid="embed-pair">
      {!fundOnly && <p className="text-sm text-p01-text">{t("v2.embed.pairTitle").replace("{name}", integrator.name)}</p>}
      {!fundOnly && <p className="text-xs text-p01-text-muted">{t("v2.embed.pairBody").replace("{name}", integrator.name)}</p>}
      <button type="button" className={fundOnly ? "btn-secondary w-full" : PRIMARY} onClick={start} data-testid="embed-pair-start">
        {t(fundOnly ? "v2.embed.fundButton" : "v2.embed.pairButton")}
      </button>
      {state === "waiting" && <p className="text-xs text-p01-text-muted">{t("v2.embed.pairWaiting")}</p>}
      {state === "blocked" && <p className={WARN}>{t("v2.embed.pairBlocked")}</p>}
    </div>
  );
}

export const FRAME_KEY: FrameKeyModel = { id: "tab-once", Setup: TabSetup };
