"use client";

import { useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { useT } from "@/i18n";
import { PRIMARY, WARN } from "@/components/pay/v2/parts";
import type { Integrator } from "@/lib/embed/integrators";
import { acceptFunded, acceptPair, acceptWallet, fundMessage, newNonce, pairedMessage, pairUrl, type SelfLinkKind } from "@/lib/embed/pairing";
import { Ferry } from "./Ferry";

/**
 * The one place a partner frame's key model lives (sdkv2-2026-10-17). Founder pick of that day: model A, "a styx.cash
 * tab, once" (lib/embed/pairing.ts, components/embed/PairPage.tsx). A model hands the frame the partner balance's 24
 * words (never shown) and a session that can ask the same first-party step to fund the balance; the frame,
 * PayV2Live's `frame` prop and the funding see only this interface.
 */
export interface FrameKeySession {
  /** the first-party step can still be asked (its tab is open) */
  alive(): boolean;
  /**
   * the step said its payment to this frame left, less than FUNDED_WAIT_MS ago (lisavideo f2): the funds are landing,
   * so the frame says so and does not offer to top up again
   */
  funded(): boolean;
  /**
   * pay this open request, at least `min` lamports (the user chooses how much in the tab), from the user's own
   * balance; or null: nothing to pay, the step then ends (the tab closes)
   */
  fund(ask: { request: string; min: bigint } | null): void;
}

export interface FrameKeyModel {
  id: string;
  /** the frame holds no balance for this site: get its words; `fundOnly` when it has one and only lacks funds */
  /**
   * `compact`: the inline frame's layout (one button and one short line); `hint`, the line it shows while the tab is
   * neither open nor blocked (the payment card's own line)
   */
  Setup: ComponentType<{
    integrator: Integrator;
    fundOnly?: boolean;
    compact?: boolean;
    hint?: ReactNode;
    onWords: (words: string[], session: FrameKeySession) => void;
  }>;
}

/** how long a payment the tab said it sent counts as landing: past it, the frame offers Top up again */
export const FUNDED_WAIT_MS = 15 * 60_000;

/** Model A: one light styx.cash tab, opened from the user's click, answering this frame only. */
function openTab(integrator: Integrator, onWords: (words: string[], session: FrameKeySession) => void): "blocked" | (() => void) {
  const nonce = newNonce();
  const origin = window.location.origin;
  // a tab of styx.cash itself, first party: its opener is this frame, so it can answer this frame and nobody else
  const tab = window.open(pairUrl(origin, integrator.id, nonce), "_blank");
  if (!tab) return "blocked";
  let fundedAt: number | null = null;
  const session: FrameKeySession = {
    alive: () => !tab.closed,
    funded: () => fundedAt !== null && Date.now() - fundedAt < FUNDED_WAIT_MS,
    fund: (ask) => {
      if (!tab.closed) tab.postMessage(fundMessage(nonce, ask), origin);
    },
  };
  const onMessage = (e: MessageEvent) => {
    const words = acceptPair({ origin: e.origin, source: e.source, data: e.data }, { tab, origin, integratorId: integrator.id, nonce });
    if (!words) return;
    window.removeEventListener("message", onMessage);
    onWords(words, session);
    tab.postMessage(pairedMessage(nonce), origin);
  };
  // the tab's "funded": heard even after the button that opened the tab is gone (the session outlives it), once
  const onFunded = (e: MessageEvent) => {
    if (!acceptFunded({ origin: e.origin, source: e.source, data: e.data }, { tab, origin, nonce })) return;
    fundedAt = Date.now();
    window.removeEventListener("message", onFunded);
  };
  window.addEventListener("message", onMessage);
  window.addEventListener("message", onFunded);
  return () => window.removeEventListener("message", onMessage);
}

function TabSetup(props: { integrator: Integrator; fundOnly?: boolean; compact?: boolean; hint?: ReactNode; onWords: (w: string[], s: FrameKeySession) => void }) {
  const { integrator, fundOnly, compact, hint, onWords } = props;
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
  // framedesign-2026-10-20 (founder): a short verb, no styx.cash on the button; what the tab is, in its tooltip
  if (compact)
    return (
      <div className="space-y-1.5" data-testid="embed-pair">
        <button
          type="button"
          className={PRIMARY}
          onClick={start}
          title={fundOnly ? t("v2.embed.topUpTitle") : t("v2.embed.pairShort").replace("{name}", integrator.name)}
          data-testid="embed-pair-start"
        >
          {t(fundOnly ? "v2.embed.topUp" : "v2.embed.setUp")}
        </button>
        {state === "blocked" ? (
          <p className="embed-line text-p01-yellow" role="status" data-testid="embed-pair-line">
            {t("v2.embed.tabBlocked")}
          </p>
        ) : state === "waiting" ? (
          // founder 2026-10-20: the ferryman for a deposit (the top-up tab open), not for the first setup
          <p className={`embed-line embed-quiet${fundOnly ? " embed-wait" : ""}`} role="status" data-testid="embed-pair-line">
            {fundOnly ? (
              <>
                <Ferry size="1.875rem" />
                <span>{t("v2.embed.tabWaiting")}</span>
              </>
            ) : (
              t("v2.embed.tabWaiting")
            )}
          </p>
        ) : (
          (hint ?? (
            <p className="embed-line embed-quiet" data-testid="embed-pair-line">
              {t("v2.embed.setUpLine")}
            </p>
          ))
        )}
      </div>
    );
  return (
    <div className="space-y-2" data-testid="embed-pair">
      {!fundOnly && <p className="text-sm text-p01-text">{t("v2.embed.pairTitle").replace("{name}", integrator.name)}</p>}
      {!fundOnly && <p className="text-xs text-p01-text-muted">{t("v2.embed.pairBody").replace("{name}", integrator.name)}</p>}
      <button type="button" className={fundOnly ? "btn-secondary w-full" : PRIMARY} onClick={start} data-testid="embed-pair-start">
        {t(fundOnly ? "v2.embed.fundButton" : "v2.embed.pairButton")}
      </button>
      {state === "waiting" &&
        (fundOnly ? (
          <p className="flex items-center gap-1.5 text-xs text-p01-text-muted">
            <Ferry size="1.25rem" />
            {t("v2.embed.pairWaiting")}
          </p>
        ) : (
          <p className="text-xs text-p01-text-muted">{t("v2.embed.pairWaiting")}</p>
        ))}
      {state === "blocked" && <p className={WARN}>{t("v2.embed.pairBlocked")}</p>}
    </div>
  );
}

export const FRAME_KEY: FrameKeyModel = { id: "tab-once", Setup: TabSetup };

/**
 * framedesign-2026-10-20 (founder: the partner balance withdraws to the user's own wallet; a wallet extension injects
 * into no cross-origin frame): the same light tab, asked for the user's wallet. It connects the wallet, opens the user's
 * own balance and answers this frame alone, from its own origin, with the address and its self-link on the user's own
 * record, then closes. Nothing goes in a URL.
 */
export function openWalletTab(integrator: Integrator, onWallet: (w: { address: string; selfLink: SelfLinkKind | null }) => void): "blocked" | (() => void) {
  const nonce = newNonce();
  const origin = window.location.origin;
  const tab = window.open(pairUrl(origin, integrator.id, nonce, "wallet"), "_blank");
  if (!tab) return "blocked";
  const onMessage = (e: MessageEvent) => {
    const w = acceptWallet({ origin: e.origin, source: e.source, data: e.data }, { tab, origin, nonce });
    if (!w) return;
    window.removeEventListener("message", onMessage);
    onWallet(w);
  };
  window.addEventListener("message", onMessage);
  return () => window.removeEventListener("message", onMessage);
}
