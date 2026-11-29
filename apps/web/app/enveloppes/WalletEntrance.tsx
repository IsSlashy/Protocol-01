"use client";

import { useEffect, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { WalletProvider } from "@/components/WalletProvider";
import { useT } from "@/i18n";
import { isMobileBrowser, walletBrowseLinks } from "@/lib/pay/walletDeepLinks";

export function WalletChoices() {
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
      window.location.assign("/app?wallet=phantom");
    }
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
      <a className="styx-btn-ghost" href="/app?wallet=styx">{t("v2site.envelopes.styxWallet")}</a>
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
