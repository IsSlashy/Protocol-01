"use client";

import { useState } from "react";
import dynamic from "next/dynamic";
import { useConnection } from "@solana/wallet-adapter-react";
import type { WordsSession } from "@protocol-01/pool-core/easy";
import { WordsApp, WordsGate } from "@/components/pay/v2/WordsMode";
import { WalletProvider } from "@/components/WalletProvider";
import FixedApp from "@/envelope-runtime/components/pay/v2/AppV2";
import { useT } from "@/i18n";
import { Power } from "lucide-react";
import { usePayV2 as useEnvelopeWallet } from "@/envelope-runtime/lib/pay-v2/wire";

const FixedLive = dynamic(() => import("@/envelope-runtime/lib/v2/live/PayV2Live"), { ssr: false });

function CloseWallet({ close }: { close: () => void }) {
  const t = useT();
  const { privateBalance } = useEnvelopeWallet();
  function lock() {
    if (privateBalance?.wordsMode && !privateBalance.cannotOpen && !privateBalance.backup().wordsNoted && !confirm(t("v2.words.closeUnbacked"))) return;
    close();
  }
  return <button type="button" onClick={lock} className="styx-app-wallet" data-testid="v2-words-close">
    <Power aria-hidden="true" size={14} /> {t("v2.words.close")}
  </button>;
}

function StyxSession({ previous }: { previous: boolean }) {
  const { connection } = useConnection();
  const [session, setSession] = useState<WordsSession | null>(null);
  if (!session) return <WordsGate onOpen={setSession} storePrefix={previous ? undefined : "styx-envelope-devnet-styx-v2-wb-"} />;
  if (previous) return <WordsApp key={session.storeName} session={session} connection={connection} onSwitch={setSession} onClose={() => setSession(null)} />;
  return <div className="styx-app" data-testid="v2-words-app"><FixedLive key={session.storeName}
    owner={null} connection={connection} signOne={null} words={session} onWords={setSession}>
    <FixedApp meta={null} owner={null} connection={connection} signOne={null} token="SOL"
      walletButton={<CloseWallet close={() => setSession(null)} />} />
  </FixedLive></div>;
}

export default function StyxWallet({ previous = false }: { previous?: boolean }) {
  // v1-route 2026-12-03: the envelope wallet (not the earlier words wallet) reads on the sealed-only route
  return <WalletProvider network="devnet" autoConnect={false} sealedReads={!previous}><StyxSession previous={previous} /></WalletProvider>;
}
