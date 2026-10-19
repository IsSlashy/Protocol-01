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
import { isLockedPayload, readLockedLink, type LockedView } from "@protocol-01/pool-core/x-lock";
import type { XLockClient } from "@protocol-01/pool-core/transport/x-lock";
import { openShortLinkHere } from "@/lib/net/shortLinkRead";
import { KEPT_CLAIM, KEPT_PAY, keepInEntry } from "@/lib/pay-v2/keptFragment";
import LockedLinkClaim from "@/components/xlock/LockedLinkClaim";

type State =
  | { kind: "opening" | "gone" | "unreachable" | "invalid" }
  | { kind: "open"; path: "/pay" | "/claim" }
  | { kind: "locked"; view: LockedView };

/**
 * The /r page's content (founder 2026-10-16): the secret read from the fragment, here in the browser; the sealed blob
 * fetched by its id through the sealed read route (never the plain one), opened here with the key derived from the
 * secret; then the long link takes the short one's place in this tab (history.replaceState: no load, nothing more
 * sent; I4 2026-10-19: in the tab's history entry, never in its address, lib/pay-v2/keptFragment.ts) and its own
 * landing shows, /pay's for a request or a Styx address, /claim's for a link payment, which says
 * the link is like cash. A missing, expired or damaged link, or a route that does not answer, gets a plain state
 * saying so. A locked link (the X lock, founder 2026-10-17) stays here: the receiver signs in with X in a popup, and
 * once the worker released K2 to this page, the claim link it unlocks takes the short one's place and /claim's
 * landing claims it as any claim link. `read`, `xlock` and `openPopup` are test seams.
 */
export default function ShortLinkLanding({ read, xlock, openPopup }: { read?: LinkReader; xlock?: () => Promise<XLockClient>; openPopup?: (url: string) => Window | null }) {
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
      if (isLockedPayload(r.payload)) {
        const view = readLockedLink(r.payload);
        return setState(view ? { kind: "locked", view } : { kind: "gone" });
      }
      const route = shortLinkRoute(r.payload);
      if (!route) return setState({ kind: "gone" });
      keepInEntry(route.path === "/pay" ? KEPT_PAY : KEPT_CLAIM, route.hash, route.path);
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
  if (state.kind === "locked") {
    return (
      <section className="styx-claim">
        <div className="styx-container styx-claim-grid">
          <LockedLinkClaim
            view={state.view}
            client={xlock}
            open={openPopup}
            onUnlocked={(text) => {
              // the unlocked claim link takes the short one's place in this tab, as a free link's long link does
              keepInEntry(KEPT_CLAIM, `#${text}`, "/claim");
              setState({ kind: "open", path: "/claim" });
            }}
          />
          <div className="styx-claim-window" aria-hidden="true">
            <StyxScene label={t("landing.sceneLabel")} kind="window" />
          </div>
        </div>
      </section>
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
