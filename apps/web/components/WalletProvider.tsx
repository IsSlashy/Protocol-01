"use client";

import React, { useEffect, useMemo, useState } from "react";
import {
  ConnectionContext,
  WalletProvider as SolanaWalletProvider,
} from "@solana/wallet-adapter-react";
import { Connection } from "@solana/web3.js";
import { WalletModalProvider } from "@solana/wallet-adapter-react-ui";
import {
  CoinbaseWalletAdapter,
  LedgerWalletAdapter,
  TorusWalletAdapter,
} from "@solana/wallet-adapter-wallets";
import { RpcConnectionManager, type SolanaCluster } from "@protocol-01/rpc-config";
import { heldTorBase, routesFor, torBaseOnce } from "@/lib/net/torRoute";
import { appRpc, ENVELOPE_READS, pageReadRoute } from "@/lib/net/readRoute";
import { isStyxV2 } from "@/lib/pay-v2/switch";

/**
 * \U0001f6a8 A LOCAL COPY, BECAUSE THE PACKAGE'S OWN STYLESHEET FETCHES A FONT.
 *
 * `@solana/wallet-adapter-react-ui/styles.css` begins with
 * `@import url('https://fonts.googleapis.com/css2?family=DM+Sans...')`, and this
 * provider is mounted ONLY on the private app. So a request to Google for DM
 * Sans was not merely a third-party font load -- it was a beacon that said
 * "someone opened the private app", from that visitor's IP, at that moment, on
 * any cold cache. Nothing else on the site pulls it.
 *
 * \u26a0 The local copy is the upstream file with its first line removed and
 * NOTHING else changed. When the package is upgraded, re-copy it the same way.
 */
import "./pay/wallet-adapter.css";

interface WalletProviderProps {
  children: React.ReactNode;
  network?: "mainnet-beta" | "devnet" | "testnet";
  autoConnect?: boolean;
  /**
   * v1-route 2026-12-03: the envelope wallets. Their Connection is the read route in its sealed-only mode
   * (lib/net/readRoute.ts ENVELOPE_READS): with a read key in the build, no call of theirs (a read, the deposit, its
   * confirmation) ever goes in clear to the site's plain read proxy.
   */
  sealedReads?: boolean;
}

export function WalletProvider({
  children,
  network = "devnet",
  autoConnect = true,
  sealedReads = false,
}: WalletProviderProps) {
  // RPC endpoint — prefer Helius if NEXT_PUBLIC_HELIUS_API_KEY is set, else public RPC
  // Under Tor (founder 2026-10-04 point 27, v2 switch on): every read goes through our relayer's .onion, sealed to the
  // worker like outside Tor (founder 2026-10-10, double layer: the onion and our site see sealed bodies only).
  // With the v2 switch on otherwise (founder 2026-10-07 point 86): every call goes through our own site (sealed to the
  // worker when the OHTTP read route exists, lib/net/readRoute.ts); the browser never calls Helius.
  // tor-2026-10-14: under the Tor Browser signal the page starts on the .onion's route, which holds every call until
  // the detection answers; a first Connection on our site's route sent the first reads there through the Tor exit
  const [torBase, setTorBase] = useState<string | null>(() => (isStyxV2() ? heldTorBase() : null));
  useEffect(() => {
    if (!isStyxV2()) return;
    let gone = false;
    void torBaseOnce().then((b) => { if (!gone) setTorBase(b); });
    return () => { gone = true; };
  }, []);
  const rpc = useMemo(() => {
    const origin = typeof window === "undefined" ? "" : window.location.origin;
    // v2 on: our site, never a third-party RPC (the Helius key is not even read); under Tor the same sealed route on the
    // .onion, its confirmations polled (no WebSocket to the onion)
    if (isStyxV2() && origin) return { ...appRpc({ v2: true, torBase, origin, fallback: "" }), torBase };
    // a v2 build folds this to undefined at build time, so the key is not even in its bundle (point 86): both sides are
    // literals Next inlines (isStyxV2() is a call the minifier does not fold, measured in the 2026-10-07 build)
    const heliusApiKey = process.env.NEXT_PUBLIC_STYX_V2 === "1" ? undefined : process.env.NEXT_PUBLIC_HELIUS_API_KEY;
    const mgr = new RpcConnectionManager({
      cluster: network as SolanaCluster,
      commitment: "confirmed",
      heliusApiKey: heliusApiKey || undefined,
    });
    return { endpoint: routesFor(torBase, { defaultRpc: mgr.getCurrentEndpoint().http, origin, endpointsCsv: process.env.NEXT_PUBLIC_P01_V2_RELAYER_ENDPOINTS ?? "" }).rpc, routed: false, torBase };
  }, [network, torBase]);
  // v2: the one Connection on the read route of this page (its confirmations polled: no WebSocket goes out); else the
  // Connection ConnectionProvider would make (same endpoint, same commitment), so the tree keeps one shape
  const connection = useMemo(() => (rpc.routed ? pageReadRoute(rpc.torBase, sealedReads ? ENVELOPE_READS : {})?.connection() : null) ?? new Connection(rpc.endpoint, { commitment: "confirmed" }), [rpc, sealedReads]);
  const value = useMemo(() => ({ connection }), [connection]);

  // Wallets that do not announce themselves. Phantom and Solflare are not here:
  // they register through the Wallet Standard, and their legacy adapters find
  // the wallet through window.phantom / window.solana, which another extension
  // can claim. With Backpack installed, "Connect Phantom" sent the signature
  // request to Backpack (2026-10-02).
  const wallets = useMemo(
    () => [
      new CoinbaseWalletAdapter(),
      new LedgerWalletAdapter(),
      new TorusWalletAdapter(),
    ],
    []
  );

  return (
    <ConnectionContext.Provider value={value}>
      <SolanaWalletProvider wallets={wallets} autoConnect={autoConnect}>
        <WalletModalProvider>{children}</WalletModalProvider>
      </SolanaWalletProvider>
    </ConnectionContext.Provider>
  );
}

export default WalletProvider;
