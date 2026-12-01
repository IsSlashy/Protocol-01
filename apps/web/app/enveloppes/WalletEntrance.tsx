"use client";

import { useEffect, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { WalletProvider } from "@/components/WalletProvider";
import { useT } from "@/i18n";
import { isMobileBrowser, walletBrowseLinks } from "@/lib/pay/walletDeepLinks";

/**
 * A payment opened on the entrance (an envelope claim link, a Styx address or a request: review F7, 2026-11-30) goes
 * on to the envelope wallet the user picks, still in the fragment. Never into the mobile browse link: that URL is a
 * path on Phantom's server.
 */
function paymentFragment(): string {
  const hash = typeof window === "undefined" ? "" : window.location.hash;
  return /^#(?:claim|request|address|intent)=/.test(hash) ? hash : "";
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

export default function WalletEntrance() {
  return <WalletProvider network="devnet" autoConnect={false}><WalletChoices /></WalletProvider>;
}
