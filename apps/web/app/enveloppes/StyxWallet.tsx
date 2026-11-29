"use client";

import { useState } from "react";
import { useConnection } from "@solana/wallet-adapter-react";
import type { WordsSession } from "@protocol-01/pool-core/easy";
import { WordsApp, WordsGate } from "@/components/pay/v2/WordsMode";
import { WalletProvider } from "@/components/WalletProvider";

function StyxSession() {
  const { connection } = useConnection();
  const [session, setSession] = useState<WordsSession | null>(null);
  return session
    ? <WordsApp key={session.storeName} session={session} connection={connection} onSwitch={setSession} onClose={() => setSession(null)} />
    : <WordsGate onOpen={setSession} />;
}

export default function StyxWallet() {
  return <WalletProvider network="devnet" autoConnect={false}><StyxSession /></WalletProvider>;
}
