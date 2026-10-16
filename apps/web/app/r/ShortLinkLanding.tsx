"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useT } from "@/i18n";
import StyxScene from "../_styx/StyxScene";
import PayLanding from "../pay/PayLanding";
import ClaimLanding from "../claim/ClaimLanding";
import { WalletProvider } from "@/components/WalletProvider";
// the subpaths, not the package index: this page loads no wallet core
import { readShortLink, shortLinkRoute } from "@protocol-01/pool-core/short-link";
import type { LinkReader } from "@protocol-01/pool-core/transport/short-link";
import { openShortLinkHere } from "@/lib/net/shortLinkRead";

type State = { kind: "opening" | "gone" | "unreachable" | "invalid" } | { kind: "open"; path: "/pay" | "/claim" };

/**
 * The /r page's content (founder 2026-10-16): the secret read from the fragment, here in the browser; the sealed blob
 * fetched by its id through the sealed read route (never the plain one), opened here with the key derived from the
 * secret; then the long link takes the short one's place in this tab (history.replaceState: no load, nothing more
 * sent) and its own landing shows, /pay's for a request or a Styx address, /claim's for a link payment, which says
 * the link is like cash. A missing, expired or damaged link, or a route that does not answer, gets a plain state
 * saying so. `read` is a test seam.
 */
export default function ShortLinkLanding({ read }: { read?: LinkReader }) {
  const t = useT();
  const [state, setState] = useState<State>({ kind: "opening" });

  useEffect(() => {
    let live = true;
    const s = readShortLink(window.location.hash);
    if (!s) {
      setState({ kind: "invalid" });
      return;
    }
    void openShortLinkHere(s, read).then((r) => {
      if (!live) return;
      if ("error" in r) return setState({ kind: r.error });
      const route = shortLinkRoute(r.payload);
      if (!route) return setState({ kind: "gone" });
      window.history.replaceState(null, "", `${route.path}${route.hash}`);
      setState({ kind: "open", path: route.path });
    });
    return () => {
      live = false;
    };
    // read once, at mount: `read` is a test seam, not a dependency
  }, []);

  if (state.kind === "open") {
    return state.path === "/pay" ? (
      <PayLanding />
    ) : (
      <WalletProvider network="devnet">
        <ClaimLanding />
      </WalletProvider>
    );
  }
  const k = state.kind;
  return (
    <section className="styx-claim">
      <div className="styx-container styx-claim-grid">
        <div className="styx-claim-words" data-state={k}>
          <p className="styx-overline">Styx &middot; {t("v2.short.overline")}</p>
          <h1 className="styx-h1 styx-claim-title">{t(`v2.short.${k}Title`)}</h1>
          <p className="styx-claim-line">{t(`v2.short.${k}Body`)}</p>
          {k !== "opening" && (
            <div className="styx-btn-row styx-claim-actions">
              <Link href="/" className="styx-btn-ghost">
                {t("v2.short.home")}
              </Link>
            </div>
          )}
        </div>
        <div className="styx-claim-window" aria-hidden="true">
          <StyxScene label={t("landing.sceneLabel")} kind="window" />
        </div>
      </div>
    </section>
  );
}
