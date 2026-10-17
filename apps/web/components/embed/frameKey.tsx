"use client";

import { useEffect, useRef, useState, type ComponentType } from "react";
import { useT } from "@/i18n";
import { PRIMARY, WARN } from "@/components/pay/v2/parts";
import type { Integrator } from "@/lib/embed/integrators";
import { acceptPair, newNonce, pairedMessage, pairUrl, readPairFragment } from "@/lib/embed/pairing";
import PairCard from "./PairCard";

/**
 * The one place a partner frame's key model lives (sdkv2-2026-10-17). The founder has not picked one yet: model A, the
 * pairing with styx.cash/app below, is built; a styx.cash passkey with PRF is the study's recommendation (report,
 * "Frame key study"). A model hands the frame the partner balance's 24 words (never shown) through its Setup, and may
 * add a first-party half to /app (AppSide). Swapping models means replacing FRAME_KEY here: the frame
 * (EmbedFrame), PayV2Live's `frame` prop and /app only see this interface.
 */
export interface FrameKeyModel {
  id: string;
  /** the frame holds no balance for this site: get its words, then call onWords once */
  Setup: ComponentType<{ integrator: Integrator; onWords: (words: string[]) => void }>;
  /** what the model needs inside /app (first party), drawn by AppV2 above the tabs; nothing for a model without one */
  AppSide: ComponentType;
}

/** Model A: the frame opens styx.cash/app#pair=<id>.<nonce>; /app derives the words and posts them back (pairing.ts). */
function PairSetup({ integrator, onWords }: { integrator: Integrator; onWords: (w: string[]) => void }) {
  const t = useT();
  const [state, setState] = useState<"idle" | "waiting" | "blocked">("idle");
  const off = useRef<(() => void) | null>(null);
  useEffect(() => () => off.current?.(), []);
  const start = () => {
    off.current?.();
    const nonce = newNonce();
    const origin = window.location.origin;
    // a tab of styx.cash itself, first party: its opener is this frame, so it can answer this frame and nobody else
    const tab = window.open(pairUrl(origin, integrator.id, nonce), "_blank");
    if (!tab) return setState("blocked");
    setState("waiting");
    const onMessage = (e: MessageEvent) => {
      const words = acceptPair({ origin: e.origin, source: e.source, data: e.data }, { tab, origin, integratorId: integrator.id, nonce });
      if (!words) return;
      off.current?.();
      onWords(words);
      tab.postMessage(pairedMessage(nonce), origin);
    };
    window.addEventListener("message", onMessage);
    off.current = () => window.removeEventListener("message", onMessage);
  };
  return (
    <div className="card space-y-3 p-4" data-testid="embed-pair">
      <p className="text-sm text-p01-text">{t("v2.embed.pairTitle").replace("{name}", integrator.name)}</p>
      <p className="text-xs text-p01-text-muted">{t("v2.embed.pairBody").replace("{name}", integrator.name)}</p>
      <button type="button" className={PRIMARY} onClick={start} data-testid="embed-pair-start">
        {t("v2.embed.pairButton")}
      </button>
      {state === "waiting" && <p className="text-xs text-p01-text-muted">{t("v2.embed.pairWaiting")}</p>}
      {state === "blocked" && <p className={WARN}>{t("v2.embed.pairBlocked")}</p>}
    </div>
  );
}

/** Model A's half in /app: a /app#pair=... landing (read once at mount, then dropped from the address bar by AppV2). */
function PairAppSide() {
  const [ask] = useState(() => (typeof window === "undefined" ? null : readPairFragment(window.location.hash)));
  return ask ? <PairCard ask={ask} /> : null;
}

/** /app drops a landing fragment it read; this one is the model's own */
export const frameKeyLanding = (hash: string): boolean => readPairFragment(hash) !== null;

export const FRAME_KEY: FrameKeyModel = { id: "pair", Setup: PairSetup, AppSide: PairAppSide };
