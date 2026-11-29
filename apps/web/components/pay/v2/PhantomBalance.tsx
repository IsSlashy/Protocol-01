"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useRef, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import type { PublicKey } from "@solana/web3.js";
import { localKeyFromSignature, unlockMessage } from "@protocol-01/pool-core/local-key";
import { Power } from "lucide-react";
import AppV2 from "@/envelope-runtime/components/pay/v2/AppV2";
import { WalletChoices } from "@/app/enveloppes/WalletEntrance";

const PayV2Live = dynamic(() => import("@/envelope-runtime/lib/v2/live/PayV2Live"), { ssr: false });

/** Mounted with the account as React key. Only the balance's own signature is needed here. */
function PhantomBalance({ owner, label, onClose }: { owner: PublicKey; label: string; onClose: () => void }) {
  const { connection } = useConnection();
  const { signMessage, signTransaction, signAllTransactions } = useWallet();
  const [localKey, setLocalKey] = useState<Uint8Array | null>(null);
  const [signing, setSigning] = useState(false);
  const busy = useRef(false);
  const mounted = useRef(false);
  const address = owner.toBase58();
  const deriveKey = useCallback(async () => {
    if (!signMessage) throw new Error("Message signing unavailable");
    const message = new TextEncoder().encode(unlockMessage({ domain: location.origin, address }));
    const signature = await signMessage(message);
    try { return localKeyFromSignature(signature, address); }
    finally { signature.fill(0); }
  }, [address, signMessage]);
  const open = useCallback(async () => {
    if (busy.current) return false;
    busy.current = true;
    setSigning(true);
    try {
      const key = await deriveKey();
      if (!mounted.current) { key.fill(0); return false; }
      setLocalKey(key);
      return true;
    } catch { return false; }
    finally {
      busy.current = false;
      if (mounted.current) setSigning(false);
    }
  }, [deriveKey]);
  const firstOpen = useRef(open);
  useEffect(() => {
    mounted.current = true;
    let active = true;
    queueMicrotask(() => { if (active) void firstOpen.current(); });
    return () => { active = false; mounted.current = false; };
  }, []);
  const confirm = async () => {
    if (!localKey) return false;
    const key = await deriveKey();
    try { return mounted.current && key.length === localKey.length && key.every((byte, i) => byte === localKey[i]); }
    finally { key.fill(0); }
  };
  return <div className="styx-app">
    <PayV2Live owner={owner} connection={connection} localKey={localKey}
      signOne={signTransaction ?? null} signAll={signAllTransactions ?? null}
      openWithSignature={open} confirmWallet={confirm} signing={signing}>
      <AppV2 meta={null} owner={owner} connection={connection} signOne={signTransaction ?? null} token="SOL"
        walletButton={<button type="button" onClick={onClose} className="styx-app-wallet" title={address}>
          <Power className="h-3.5 w-3.5" aria-hidden="true" /> {label}
        </button>} />
    </PayV2Live>
  </div>;
}

export default function PhantomWallet() {
  const { wallet, connected, publicKey, disconnect } = useWallet();
  if (!connected || !publicKey || wallet?.adapter.name !== "Phantom") return <WalletChoices />;
  const address = publicKey.toBase58();
  return <PhantomBalance key={address} owner={publicKey} label={address.slice(0, 4) + "…" + address.slice(-4)}
    onClose={() => { void disconnect(); }} />;
}
