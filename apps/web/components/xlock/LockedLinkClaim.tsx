"use client";

import { useEffect, useRef, useState } from "react";
import { useT } from "@/i18n";
// the subpaths, not the package index: this page loads no wallet core
import { newLockSession, openK2, pickupIdOf, unlockClaimLink, type LockedView } from "@protocol-01/pool-core/x-lock";
import { base64url, fromBase64url } from "@protocol-01/pool-core/notes";
import type { XLockClient } from "@protocol-01/pool-core/transport/x-lock";
import { pageXLock, popupFragment, POPUP_MESSAGE, X_LOGIN_PATH } from "@/lib/xlock/client";
import { PRIMARY } from "@/components/pay/v2/parts";

type State = "idle" | "waiting" | "blocked" | "unlocking" | "failed" | "timeout";

/** how often, and how long, the page asks the worker for its released box */
export const PICKUP_EVERY_MS = 2_000;
export const PICKUP_FOR_MS = 10 * 60_000;

/**
 * A locked link (the X lock, founder 2026-10-17) on the page that holds it: /r today, the partner frame later. The
 * page draws a one-time session key (never sent; its public half goes to the popup), opens the X sign-in popup on
 * styx.cash from the click itself (a pop-up blocker lets a click's window through), then waits for K2: from the popup
 * (postMessage, same origin, from the window it opened) or, when the popup lost its opener (an X page's
 * Cross-Origin-Opener-Policy, a storage partition in a frame), from the worker's pickup slot by the session's id. K2
 * is sealed to the session key either way; the claim link it unlocks goes to `onUnlocked`, which claims it as any
 * claim link. The popup handles a wrong account, a refusal or a retry itself. `client` and `open` are test seams.
 * xlock2-2026-10-18: `variant` "frame" draws it inside the SDK frame (/embed/<id>, its card's `className`): the popup
 * opens from the frame's own click, and the pickup covers a frame whose storage the popup does not share.
 */
export default function LockedLinkClaim({ view, onUnlocked, client, open, variant = "page", className }: {
  view: LockedView;
  onUnlocked: (claimLink: string) => void;
  client?: () => Promise<XLockClient>;
  open?: (url: string) => Window | null;
  variant?: "page" | "frame";
  className?: string;
}) {
  const t = useT();
  const [state, setState] = useState<State>("idle");
  const run = useRef<{ sk: Uint8Array; pub: Uint8Array; popup: Window | null; stop: () => void } | null>(null);
  const done = useRef(false);

  useEffect(() => () => run.current?.stop(), []);

  function unlock(box: Uint8Array, sk: Uint8Array): boolean {
    if (done.current) return true;
    const k2 = openK2(box, sk);
    const text = k2 ? unlockClaimLink(view, k2) : null;
    if (!text) return false;
    done.current = true;
    run.current?.stop();
    setState("unlocking");
    onUnlocked(text);
    return true;
  }

  function start() {
    if (done.current) return;
    run.current?.stop();
    const session = newLockSession();
    const url = `${X_LOGIN_PATH}#${popupFragment({ integrator: view.integrator, lockId: base64url(view.lockId), salt: base64url(view.salt), session: base64url(session.pub) })}`;
    const popup = (open ?? ((u: string) => window.open(u, "styx-x-login", "popup,width=520,height=720")))(url);
    if (!popup) {
      setState("blocked");
      return;
    }
    let live = true;
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== window.location.origin || e.source !== popup) return;
      const d = e.data as { type?: unknown; box?: unknown } | null;
      if (!d || d.type !== POPUP_MESSAGE || typeof d.box !== "string" || !/^[A-Za-z0-9_-]+$/.test(d.box)) return;
      unlock(fromBase64url(d.box), session.sk);
    };
    window.addEventListener("message", onMessage);
    const id = pickupIdOf(session.pub);
    const until = Date.now() + PICKUP_FOR_MS;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = () => {
      live = false;
      if (timer) clearTimeout(timer);
      window.removeEventListener("message", onMessage);
    };
    run.current = { ...session, popup, stop };
    setState("waiting");
    const poll = async () => {
      if (!live) return;
      try {
        const c = await (client ?? pageXLock)();
        const box = await c.pickup(id);
        if (!live) return;
        if (box && unlock(box, session.sk)) return;
      } catch {
        // no answer this time: the next poll asks again
      }
      if (!live) return;
      if (Date.now() >= until) {
        stop();
        setState("timeout");
        return;
      }
      timer = setTimeout(() => void poll(), PICKUP_EVERY_MS);
    };
    timer = setTimeout(() => void poll(), PICKUP_EVERY_MS);
  }

  const line = state === "waiting" ? t("xlock.waiting")
    : state === "blocked" ? t("xlock.blocked")
      : state === "unlocking" ? t("xlock.unlocking")
        : state === "failed" ? t("xlock.failed")
          : state === "timeout" ? t("xlock.timeout") : t("xlock.body");
  if (variant === "frame")
    return (
      <div className={className} data-testid="embed-claim-locked" data-state={`locked-${state}`}>
        <p className="text-sm text-p01-text">{t("xlock.frame.claimTitle")}</p>
        <p className="text-xs text-p01-text-muted" aria-live="polite" data-testid="embed-claim-locked-line">
          {state === "idle" ? t("xlock.frame.claimBody") : state === "unlocking" ? t("xlock.frame.opening") : line}
        </p>
        <p className="text-xs text-p01-text-dim">{t("xlock.frame.claimPrivacy")}</p>
        {state !== "unlocking" && (
          <button type="button" className={PRIMARY} onClick={start} data-testid="embed-x-signin">
            {state === "waiting" ? t("xlock.again") : t("xlock.button")}
          </button>
        )}
      </div>
    );
  return (
    <div className="styx-claim-words" data-state={`locked-${state}`}>
      <p className="styx-overline">Styx &middot; {t("xlock.overline")}</p>
      <h1 className="styx-h1 styx-claim-title">{t("xlock.title")}</h1>
      <p className="styx-claim-line" aria-live="polite">{line}</p>
      <p className="styx-claim-line">{t("xlock.privacy")}</p>
      {state !== "unlocking" && (
        <div className="styx-btn-row styx-claim-actions">
          <button type="button" className="styx-btn" onClick={start}>
            {state === "waiting" ? t("xlock.again") : t("xlock.button")}
          </button>
        </div>
      )}
    </div>
  );
}
