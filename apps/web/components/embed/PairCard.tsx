"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { partnerBalanceWords } from "@protocol-01/pool-core/keys";
import { useT } from "@/i18n";
import { usePayV2 } from "@/lib/pay-v2/wire";
import { errorKey } from "@/lib/pay-v2/errors";
import { acceptPaired, pairMessage, type PairAsk } from "@/lib/embed/pairing";
import { PRIMARY, WARN } from "@/components/pay/v2/parts";

/**
 * /app#pair=<id>.<nonce> (sdkv2-2026-10-17): a partner site's Styx frame asks for its private balance. On "Allow", the
 * partner balance's words are derived here from this balance's own (pool-core partnerBalanceWords) and posted to the
 * frame that opened this tab, addressed to styx.cash's origin alone (lib/embed/pairing.ts). Nothing is sent anywhere
 * else and nothing is shown: this balance's 24 words bring the partner balance back.
 */
export default function PairCard({ ask }: { ask: PairAsk }) {
  const t = useT();
  const { privateBalance } = usePayV2();
  const opener = useRef<Window | null>(typeof window === "undefined" ? null : (window.opener as Window | null));
  const [state, setState] = useState<{ phase: "ask" | "sending" | "done" | "gone" | "no" } | { phase: "failed"; reason: string }>(() => ({
    phase: opener.current ? "ask" : "gone",
  }));
  const name = ask.integrator.name;

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (acceptPaired({ origin: e.origin, source: e.source, data: e.data }, { opener: opener.current, origin: window.location.origin, nonce: ask.nonce })) {
        setState({ phase: "done" });
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [ask.nonce]);

  const ready = !!privateBalance && !privateBalance.cannotOpen && !privateBalance.signToOpen;
  async function allow() {
    if (!privateBalance || !opener.current || opener.current.closed) return setState({ phase: "gone" });
    setState({ phase: "sending" });
    try {
      const words = partnerBalanceWords(await privateBalance.words(), ask.integrator.id);
      opener.current.postMessage(pairMessage(ask, words), window.location.origin);
      words.fill("");
    } catch (e) {
      setState({ phase: "failed", reason: t(errorKey(e, "generic")) });
    }
  }

  if (state.phase === "no") return null;
  return (
    <div className="card mb-4 space-y-3 p-4" data-testid="v2-pair">
      <p className="text-sm text-p01-text">{t("v2.pair.title").replace("{name}", name)}</p>
      {state.phase === "gone" ? (
        <p className={WARN}>{t("v2.pair.gone").replace("{name}", name)}</p>
      ) : state.phase === "done" ? (
        <p className="text-sm text-p01-cyan" data-testid="v2-pair-done">
          {t("v2.pair.done").replace("{name}", name)}
        </p>
      ) : (
        <>
          <p className="text-xs text-p01-text-muted">{t("v2.pair.body").replaceAll("{name}", name)}</p>
          {!ready && <p className="text-xs text-p01-text-muted">{t("v2.pair.waitingOpen")}</p>}
          {state.phase === "failed" && <p className="text-sm text-p01-red">{t("v2.pair.failed").replace("{reason}", state.reason)}</p>}
          <div className="flex gap-2">
            <button type="button" className={PRIMARY} disabled={!ready || state.phase === "sending"} onClick={() => void allow()} data-testid="v2-pair-allow">
              {state.phase === "sending" && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
              {t("v2.pair.allow")}
            </button>
            <button type="button" className="btn-secondary" onClick={() => setState({ phase: "no" })}>
              {t("v2.pair.notNow")}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
