"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { Loader2 } from "lucide-react";
import { partnerBalanceWords } from "@protocol-01/pool-core/keys";
import { localKeyFromSignature, unlockMessage } from "@protocol-01/pool-core/local-key";
import { useT } from "@/i18n";
import { WalletProvider } from "@/components/WalletProvider";
import FreeAmountSend from "@/components/pay/v2/FreeAmountSend";
import { PRIMARY, WARN } from "@/components/pay/v2/parts";
import { usePayV2 } from "@/lib/pay-v2/wire";
import { errorKey } from "@/lib/pay-v2/errors";
import { formatSol, requestAmount } from "@/lib/pay-v2/amount";
import { isStyxV2 } from "@/lib/pay-v2/switch";
import { acceptFund, acceptPaired, pairMessage, readPairFragment, type PairAsk } from "@/lib/embed/pairing";

const PayV2Live = dynamic(() => import("@/lib/v2/live/PayV2Live"), { ssr: false });

/** how long "Done" stays before the tab closes itself */
export const CLOSE_AFTER_MS = 1_500;

/**
 * /embed/pair#pair=<id>.<nonce> (sdkv2-2026-10-17, founder pick "a styx.cash tab, once"): the one light, first-party
 * screen a partner frame opens. The wallet connects and signs once (the same signature /app asks, so the same private
 * balance opens); the partner balance's words are derived from it and posted to the frame that opened this tab, to
 * styx.cash's origin alone (lib/embed/pairing.ts); then, when the frame asks, this tab pays exactly what the partner
 * balance lacks from the user's own balance (a private pool payment); then it closes itself. Nothing is shown of any
 * words, and nothing reaches the partner's page.
 */
export default function PairPage() {
  const t = useT();
  const [ask] = useState<PairAsk | null>(() => readPairFragment(window.location.hash));
  const opener = useRef<Window | null>((window.opener as Window | null) ?? null);
  useEffect(() => {
    // the ask leaves the address bar and the history entry once read
    if (window.location.hash) window.history.replaceState(null, "", window.location.pathname);
  }, []);
  const ok = isStyxV2() && !!ask && !!opener.current;
  return (
    <div className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 p-5" data-testid="pair-page">
      <p className="font-display text-base text-p01-text">Styx</p>
      {!ok ? (
        <div className="card space-y-2 p-4" data-testid="pair-refused">
          <p className="text-sm text-p01-text">{t("v2.pairPage.refused")}</p>
        </div>
      ) : (
        <div className="card space-y-3 p-4">
          <p className="text-sm text-p01-text">{t("v2.pairPage.title").replace("{name}", ask!.integrator.name)}</p>
          <WalletProvider network="devnet">
            <PairFlow ask={ask!} opener={opener.current!} />
          </WalletProvider>
        </div>
      )}
      <p className="text-xs text-p01-text-dim">{t("v2.embed.devnet")}</p>
    </div>
  );
}

function PairFlow({ ask, opener }: { ask: PairAsk; opener: Window }) {
  const t = useT();
  const { connection } = useConnection();
  const { publicKey, connected, signMessage, signTransaction, signAllTransactions, wallets, select } = useWallet();
  const [localKey, setLocalKey] = useState<Uint8Array | null>(null);
  const [signing, setSigning] = useState(false);
  const owner = publicKey?.toBase58() ?? null;
  useEffect(() => setLocalKey(null), [owner]);

  /** the private balance's own signature, the one /app asks (pool-core unlockMessage): it moves no funds */
  const open = useCallback(async (): Promise<boolean> => {
    if (!publicKey || !signMessage) return false;
    setSigning(true);
    try {
      const sig = await signMessage(new TextEncoder().encode(unlockMessage({ domain: window.location.origin, address: publicKey.toBase58() })));
      const k = localKeyFromSignature(sig, publicKey.toBase58());
      sig.fill(0);
      setLocalKey(k);
      return true;
    } catch {
      return false;
    } finally {
      setSigning(false);
    }
  }, [publicKey, signMessage]);

  if (!connected || !publicKey) {
    const installed = wallets.filter((w) => w.readyState === "Installed" && !/protocol\s*01/i.test(w.adapter.name));
    return (
      <div className="space-y-2" data-testid="pair-connect">
        <p className="text-xs text-p01-text-muted">{t("v2.pairPage.connect").replace("{name}", ask.integrator.name)}</p>
        {installed.length === 0 && <p className={WARN}>{t("v2.pairPage.noWallet")}</p>}
        {installed.map((w) => (
          <button key={w.adapter.name} type="button" className="btn-secondary w-full" onClick={() => select(w.adapter.name)}>
            {w.adapter.name}
          </button>
        ))}
      </div>
    );
  }
  if (!localKey) {
    return (
      <div className="space-y-2" data-testid="pair-sign">
        <p className="text-xs text-p01-text-muted">{t("v2.pairPage.signLine")}</p>
        <button type="button" className={PRIMARY} onClick={() => void open()} disabled={signing || !signMessage} data-testid="pair-sign-button">
          {signing && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
          {t("v2.pairPage.sign")}
        </button>
      </div>
    );
  }
  return (
    <PayV2Live meta="" owner={publicKey} connection={connection} signOne={signTransaction ?? null} signAll={signAllTransactions ?? null} localKey={localKey} openWithSignature={open} signing={signing}>
      <PairBridge ask={ask} opener={opener} />
    </PayV2Live>
  );
}

type Phase = { kind: "opening" | "linking" | "paired" | "done" } | { kind: "funding"; request: string } | { kind: "failed"; reason: string };

/** Inside the user's open balance: derive, hand over, then pay what the frame asks, then close. */
export function PairBridge({ ask, opener }: { ask: PairAsk; opener: Window }) {
  const t = useT();
  const { privateBalance } = usePayV2();
  const [phase, setPhase] = useState<Phase>({ kind: "opening" });
  const name = ask.integrator.name;
  const ready = !!privateBalance && !privateBalance.cannotOpen && !privateBalance.signToOpen;
  const started = useRef(false);

  // once, as soon as the user's balance is open (its words are on the device; no sync is needed)
  useEffect(() => {
    if (!ready || started.current) return;
    started.current = true;
    setPhase({ kind: "linking" });
    void privateBalance!.words().then(
      (words) => {
        const partner = partnerBalanceWords(words, ask.integrator.id);
        words.fill("");
        opener.postMessage(pairMessage(ask, partner), window.location.origin);
        partner.fill("");
      },
      (e) => setPhase({ kind: "failed", reason: t(errorKey(e, "generic")) }),
    );
  }, [ready, privateBalance, ask, opener, t]);

  useEffect(() => {
    const ctx = { opener, origin: window.location.origin, nonce: ask.nonce };
    const onMessage = (e: MessageEvent) => {
      const m = { origin: e.origin, source: e.source, data: e.data };
      if (acceptPaired(m, ctx)) return setPhase((p) => (p.kind === "linking" ? { kind: "paired" } : p));
      const f = acceptFund(m, ctx);
      if (f) setPhase(f.request ? { kind: "funding", request: f.request } : { kind: "done" });
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [ask.nonce, opener]);

  useEffect(() => {
    if (phase.kind !== "done") return;
    const timer = setTimeout(() => window.close(), CLOSE_AFTER_MS);
    return () => clearTimeout(timer);
  }, [phase.kind]);

  if (privateBalance?.cannotOpen) return <p className={WARN}>{t("v2.pairPage.cannotOpen")}</p>;
  if (phase.kind === "failed") return <p className="text-sm text-p01-red">{t("v2.pairPage.failed").replace("{reason}", phase.reason)}</p>;
  if (phase.kind === "done")
    return (
      <p className="text-sm text-p01-cyan" data-testid="pair-done">
        {t("v2.pairPage.done").replace("{name}", name)}
      </p>
    );
  if (phase.kind === "funding") {
    const amount = requestAmount(phase.request);
    return (
      <div className="space-y-2" data-testid="pair-fund">
        <p className="text-xs text-p01-text-muted">{t("v2.pairPage.fund").replace("{name}", name).replace("{amount}", formatSol(amount))}</p>
        <FreeAmountSend initialTo={phase.request} initialAmount={formatSol(amount)} onSent={() => setPhase({ kind: "done" })} />
      </div>
    );
  }
  return (
    <p className="flex items-center gap-1.5 text-xs text-p01-text-muted" role="status" data-testid="pair-working">
      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> {t(phase.kind === "opening" ? "v2.pairPage.opening" : "v2.pairPage.linking").replace("{name}", name)}
    </p>
  );
}
