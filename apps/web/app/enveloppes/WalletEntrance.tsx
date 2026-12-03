"use client";

import { useEffect, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { WalletProvider } from "@/components/WalletProvider";
import { useT } from "@/i18n";
import { isMobileBrowser, walletBrowseLinks } from "@/lib/pay/walletDeepLinks";
import { fragmentPool } from "@/lib/pay-v2/linkPool";

const PAYMENT_FRAGMENT = /^#(?:claim|request|address|intent)=/;

/**
 * D83 (founder 2026-12-03): an envelope payment opened on the entrance leaves the address bar at once, as the v2 app
 * does (AppV2 replaceState), because a claim link is a bearer secret and the entrance used to keep it in the URL and
 * the browser history until a wallet was picked. It is held in this page's memory only: a reload or Back loses it, and
 * the link has to be opened again (the founder's choice). A classic payment is left alone: ClassicPaymentLink sends it
 * on to the previous wallet with its fragment.
 */
let heldPayment = "";

/** Tests only: forget the payment this page took off the address bar. */
export function forgetHeldPayment(): void {
  heldPayment = "";
}

function isEnvelopePayment(url: URL): boolean {
  return PAYMENT_FRAGMENT.test(url.hash) && (url.searchParams.get("pool") === "envelope" || fragmentPool(url.hash) === "envelope");
}

/** Takes an envelope payment off the address bar into page memory; called on load and on every hash change. */
function holdEnvelopePayment(): void {
  const url = new URL(window.location.href);
  if (!isEnvelopePayment(url)) return;
  heldPayment = url.hash;
  window.history.replaceState(window.history.state, "", url.pathname + url.search);
}

/**
 * A payment opened on the entrance (an envelope claim link, a Styx address or a request: review F7, 2026-11-30) goes
 * on to the envelope wallet the user picks, in the fragment of that navigation only. Never into the mobile browse
 * link: that URL is a path on Phantom's server.
 */
function paymentFragment(): string {
  if (heldPayment) return heldPayment;
  const hash = typeof window === "undefined" ? "" : window.location.hash;
  return PAYMENT_FRAGMENT.test(hash) ? hash : "";
}

/** `go` is the navigation once Phantom is connected (replaced in tests). */
export function WalletChoices({ go }: { go?: (url: string) => void } = {}) {
  const t = useT();
  const { wallets, wallet, select } = useWallet();
  const busy = useRef(false);
  const [state, setState] = useState<"idle" | "connecting" | "authorized" | "missing" | "cancelled">("idle");
  const [mobileLink, setMobileLink] = useState("");
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  useEffect(() => {
    if (state === "authorized" && wallet?.adapter.name === "Phantom" && wallet.adapter.connected) {
      (go ?? ((url: string) => window.location.assign(url)))("/app?wallet=phantom" + paymentFragment());
    }
    // `go` is a test seam, not a dependency
  }, [state, wallet]);

  async function connect() {
    if (busy.current) return;
    const phantom = wallets.find(w => w.adapter.name === "Phantom" && w.readyState === "Installed");
    if (!phantom) {
      if (isMobileBrowser(navigator.userAgent, navigator.maxTouchPoints)) {
        const link = walletBrowseLinks(location.origin, "/app").find(link => link.name === "Phantom");
        if (link) setMobileLink(link.href);
      }
      setState("missing");
      return;
    }
    busy.current = true;
    setState("connecting");
    try {
      await phantom.adapter.connect();
      if (!active.current) return;
      if (!phantom.adapter.publicKey) throw new Error("Wallet not connected");
      select(phantom.adapter.name);
      setState("authorized");
    } catch {
      busy.current = false;
      if (active.current) setState("cancelled");
    }
  }

  return <div>
    <div className="styx-btn-row">
      <button type="button" className="styx-btn" disabled={state === "connecting" || state === "authorized"} onClick={connect}>
        {t(state === "connecting" || state === "authorized" ? "v2site.envelopes.connecting" : "v2site.envelopes.phantom")}
      </button>
      <a className="styx-btn-ghost" href="/app?wallet=styx" onClick={event => {
        const fragment = paymentFragment();
        if (!fragment) return;
        event.currentTarget.hash = fragment;
        // The link now names this same path with a payment fragment. The site's smooth scroll (Lenis, anchors on,
        // components/SmoothScroll.tsx) reads any same-path hash link clicked on the window as an in-page anchor and
        // throws on "#address=...", so the click stops here and the browser simply follows the link.
        event.stopPropagation();
      }}>{t("v2site.envelopes.styxWallet")}</a>
    </div>
    {state === "missing" && <p className="styx-note" role="status">
      {t("v2site.envelopes.noPhantom")}{" "}
      <a className="styx-link" href={mobileLink || "https://phantom.com/download"} rel="noreferrer">
        {t(mobileLink ? "v2site.envelopes.openPhantom" : "v2site.envelopes.installPhantom")}
      </a>
    </p>}
    {state === "cancelled" && <p className="styx-note" role="status">{t("v2site.envelopes.cancelled")}</p>}
  </div>;
}

/** The entrance (/app and /enveloppes). The Phantom wallet page reuses WalletChoices without this: AppV2 clears it. */
export default function WalletEntrance() {
  useEffect(() => {
    holdEnvelopePayment();
    window.addEventListener("hashchange", holdEnvelopePayment);
    return () => window.removeEventListener("hashchange", holdEnvelopePayment);
  }, []);
  return <WalletProvider network="devnet" autoConnect={false}><WalletChoices /></WalletProvider>;
}
