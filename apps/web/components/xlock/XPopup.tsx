"use client";

import { useEffect, useRef, useState } from "react";
import { useT } from "@/i18n";
// the subpaths, not the package index: the popup loads no wallet core
import { pkceChallenge, pkceVerifier, xAuthorizeUrl, type XLockOutcome } from "@protocol-01/pool-core/x-lock";
import { base64url, fromBase64url } from "@protocol-01/pool-core/notes";
import type { XLockClient } from "@protocol-01/pool-core/transport/x-lock";
import { pageXLock, POPUP_MESSAGE, readPopupFragment, X_CALLBACK_PATH, X_LOGIN_PATH, type PopupParams } from "@/lib/xlock/client";

/** what the popup keeps in its own tab's storage across X's pages: the page's ask, the PKCE verifier and the state */
export const POPUP_STORE = "styx-x-lock";
/** a sign-in started more than this long ago is not finished (X's code itself lives 30 s) */
export const POPUP_MAX_AGE_MS = 10 * 60_000;

interface Stored { ask: PopupParams; verifier?: string; state?: string; at: number }

type View = "starting" | "checking" | "done" | "wrong" | "missing" | "xRefused" | "busy" | "cancelled" | "noApp" | "expired" | "noOpener";

function load(): Stored | null {
  try {
    const s = JSON.parse(window.sessionStorage.getItem(POPUP_STORE) ?? "null") as Stored | null;
    if (!s || typeof s.at !== "number" || Date.now() - s.at > POPUP_MAX_AGE_MS) return null;
    return s;
  } catch {
    return null;
  }
}
const save = (s: Stored) => window.sessionStorage.setItem(POPUP_STORE, JSON.stringify(s));

/**
 * verify10 F2: /x/login starts a sign-in only for the page that opened it when that page is of this site and still
 * open (a claim page: /r or the SDK frame, both open it with window.open and keep the opener). Without it, a URL an
 * attacker built (its own lock id, salt and session key) would have the receiver sign in and release K2 to the
 * attacker's session. A cross-origin opener throws on reading its location: no.
 */
function sameOriginOpener(): boolean {
  const o = window.opener as Window | null;
  if (!o || o.closed) return false;
  try {
    return o.location.origin === window.location.origin;
  } catch {
    return false;
  }
}
const clear = () => window.sessionStorage.removeItem(POPUP_STORE);

/**
 * The X sign-in popup of a locked link (founder 2026-10-17), on styx.cash, the one exception to "iframe only".
 * /x/login: the page's ask from the fragment (integrator, lock id, salt, the page's session public key), kept in this
 * tab's session storage, the fragment wiped; the integrator's PUBLIC app data from the worker (sealed read); a PKCE
 * verifier and a state drawn here; then X's authorize page (X's own host only; a loopback mock only in a local build
 * with NEXT_PUBLIC_STYX_X_LOOPBACK=1), scopes tweet.read and users.read, no offline.access.
 * /x/callback: X's code and state read and wiped from the address bar at once; the state checked; the code and the
 * verifier sealed to the worker, which trades them with the integrator's secret, checks the account and, on a match,
 * releases K2 sealed to the page's session key. The box goes to the page that opened this window (same origin) and
 * waits at the worker for it too; the popup never holds the session's secret, so it cannot open the box itself.
 * `client` and `nav` are test seams.
 */
export default function XPopup({ mode, client, nav }: { mode: "login" | "callback"; client?: () => Promise<XLockClient>; nav?: (url: string) => void }) {
  const t = useT();
  const [view, setView] = useState<View>(mode === "login" ? "starting" : "checking");
  const ran = useRef(false);
  const go = nav ?? ((u: string) => window.location.assign(u));

  async function login(ask: PopupParams) {
    setView("starting");
    const c = await (client ?? pageXLock)();
    const app = await c.app(ask.integrator);
    if (!app || app.redirectUri !== `${window.location.origin}${X_CALLBACK_PATH}`) return setView("noApp");
    const verifier = pkceVerifier();
    const state = base64url(crypto.getRandomValues(new Uint8Array(16)));
    const url = xAuthorizeUrl(app, { state, challenge: pkceChallenge(verifier), allowLoopback: process.env.NEXT_PUBLIC_STYX_X_LOOPBACK === "1" });
    if (!url) return setView("noApp");
    save({ ask, verifier, state, at: Date.now() });
    go(url);
  }

  async function callback() {
    const q = new URLSearchParams(window.location.search);
    // the code leaves the address bar at once (it is single-use and lives 30 s at X, but no history keeps it)
    window.history.replaceState(null, "", X_CALLBACK_PATH);
    const s = load();
    if (!s || !s.verifier || !s.state || q.get("state") !== s.state) {
      clear();
      return setView("expired");
    }
    // one try per state: a reload of this page cannot send the code again
    save({ ask: s.ask, at: s.at });
    const code = q.get("code");
    if (!code) return setView("cancelled");
    setView("checking");
    const c = await (client ?? pageXLock)();
    const r = await c.claim({ view: { integrator: s.ask.integrator, lockId: fromBase64url(s.ask.lockId), salt: fromBase64url(s.ask.salt) }, session: fromBase64url(s.ask.session), verifier: s.verifier, code });
    setView(viewOf(r.outcome));
    if (r.outcome === "released" && r.box) {
      clear();
      try {
        window.opener?.postMessage({ type: POPUP_MESSAGE, box: base64url(r.box) }, window.location.origin);
      } catch {
        // no opener (an X page's opener policy cut it): the page picks the box up from the worker
      }
      window.setTimeout(() => window.close(), 1_500);
    }
  }

  useEffect(() => {
    if (ran.current) return;
    ran.current = true;
    if (mode === "login") {
      const ask = readPopupFragment(window.location.hash);
      window.history.replaceState(null, "", X_LOGIN_PATH);
      // only from a claim page of this site; Try again (after X's pages, which may cut the opener) reads the request
      // this tab already stored, not this check
      if (!sameOriginOpener()) return setView("noOpener");
      const again = ask ?? load()?.ask ?? null;
      if (!again) return setView("expired");
      void login(again).catch(() => setView("busy"));
    } else {
      void callback().catch(() => setView("busy"));
    }
    // once, at mount: the seams are not dependencies
  }, []);

  const retry = view === "wrong" || view === "xRefused" || view === "busy" || view === "cancelled";
  return (
    <div className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 p-5" data-testid="x-popup" data-view={view}>
      <p className="font-display text-base text-p01-text">Styx &middot; {t("xlock.popup.title")}</p>
      <div className="card space-y-3 p-4">
        <p className="text-sm text-p01-text" role="status">{t(`xlock.popup.${view}`)}</p>
        {retry && (
          <button type="button" className="btn-secondary w-full" onClick={() => { const s = load(); if (s) void login(s.ask).catch(() => setView("busy")); else setView("expired"); }}>
            {t("xlock.popup.tryAgain")}
          </button>
        )}
        {(view === "done" || view === "missing" || view === "noApp" || view === "expired" || view === "noOpener") && (
          <button type="button" className="btn-secondary w-full" onClick={() => window.close()}>
            {t("xlock.popup.close")}
          </button>
        )}
      </div>
    </div>
  );
}

function viewOf(o: XLockOutcome | "error"): View {
  switch (o) {
    case "released": return "done";
    case "wrong-account": return "wrong";
    case "missing": return "missing";
    case "x-refused": return "xRefused";
    case "no-app": return "noApp";
    default: return "busy";
  }
}
