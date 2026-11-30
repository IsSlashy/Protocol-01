"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useConnection } from "@solana/wallet-adapter-react";
import { useLocale, useT } from "@/i18n";
import StyxScene from "../_styx/StyxScene";
import { formatSol } from "@/lib/pay-v2/amount";
import { claimLinkFromFragment, slotsToSeconds } from "@/lib/pay-v2/claimLink";
// the envelope reader takes both formats: the classic one (2) and the envelope one (3, review F7)
import { readClaimLink } from "@/envelope-runtime/lib/pay-v2/claimLink";
import { claimLinkPool } from "@/lib/pay-v2/linkPool";
import { formatWait } from "@/components/pay/v2/parts";
import { KEPT_CLAIM, keepInEntry, keptInEntry } from "@/lib/pay-v2/keptFragment";

/**
 * The claim page's content: the link read from the fragment, here in the browser, then "{amount} SOL for you", the
 * bearer line (WP10e point 63: whoever holds the link claims it, like cash; the sender sees when), the time left, and
 * one Claim button that opens /app on Receive with the link in its claim card (/app#claim=..., the fragment again),
 * where the core's wallet.claim runs with the link's own one-time key.
 * With no link, a damaged one or an expired one, a plain state saying so. One line invites a newcomer to the home.
 * I4 (2026-10-19): the fragment leaves the address bar as soon as it is read; the tab's own history entry keeps the
 * link (history.state, never localStorage), so a reload or Back shows the same claim. `go` is the navigation to /app
 * (replaced in tests).
 * Review F7 (2026-11-30): the link's own byte names its pool. An envelope link opens the envelope entrance
 * (/app?pool=envelope#claim=..., where the user picks Phantom or the words), a sealed one goes there at once (only
 * the envelope wallet can open it, and nothing of it can be shown here), a classic one opens the previous wallet as
 * before, with the envelope wallet as a second choice for a link of that wallet made before its own byte existed.
 */
export default function ClaimLanding({ go }: { go?: (url: string) => void }) {
  const t = useT();
  const { locale } = useLocale();
  const { connection } = useConnection();
  // undefined until the fragment has been read (after hydration), then the link text or null.
  const [link, setLink] = useState<string | null | undefined>(undefined);
  const [slot, setSlot] = useState<bigint | null>(null);

  useEffect(() => {
    const read = () => {
      const hash = window.location.hash;
      const fromHash = claimLinkFromFragment(hash);
      if (fromHash !== null) keepInEntry(KEPT_CLAIM, hash);
      const kept = keptInEntry(KEPT_CLAIM);
      setLink(fromHash ?? (kept ? claimLinkFromFragment(kept) : null));
    };
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);

  useEffect(() => {
    if (typeof connection?.getSlot !== "function") return;
    let live = true;
    connection
      .getSlot()
      .then((s) => live && setSlot(BigInt(s)))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [connection]);

  const pool = link ? claimLinkPool(link) : null;
  const sealed = !!link && link.startsWith("styx-sealed-claim:");
  useEffect(() => {
    if (sealed && link) (go ?? ((url: string) => window.location.assign(url)))(`/app?pool=envelope#claim=${encodeURIComponent(link)}`);
    // `go` is a test seam, not a dependency
  }, [sealed, link]);
  const info = link && !sealed ? readClaimLink(link) : null;
  const open = (where: string) => (go ?? ((url: string) => window.location.assign(url)))(`${where}#claim=${encodeURIComponent(info!.text)}`);
  const expired = !!info && slot !== null && slot > info.tExp;
  const amount = info ? formatSol(info.amount) : "";
  const shown = locale === "fr" ? amount.replace(".", ",") : amount;

  let body;
  if (link === undefined || sealed) {
    body = null;
  } else if (!link || !info || expired) {
    const kind = !link ? "empty" : !info ? "invalid" : "expired";
    body = (
      <div className="styx-claim-words" data-state={kind}>
        <p className="styx-overline">Styx &middot; {t("v2.claimPage.overline")}</p>
        <h1 className="styx-h1 styx-claim-title">{t(`v2.claimPage.${kind}Title`)}</h1>
        <p className="styx-claim-line">{t(`v2.claimPage.${kind}Body`)}</p>
        <div className="styx-btn-row styx-claim-actions">
          <Link href="/" className="styx-btn-ghost">
            {t("v2.claimPage.home")}
          </Link>
        </div>
      </div>
    );
  } else {
    body = (
      <div className="styx-claim-words" data-state="ready">
        <p className="styx-overline">Styx &middot; {t("v2.claimPage.overline")}</p>
        <h1 className="styx-h1 styx-claim-title" data-testid="claim-amount">
          {t("v2.claimPage.amount").replace("{amount}", shown)}
        </h1>
        <p className="styx-claim-line" data-testid="claim-bearer">{t("v2.claimPage.wallet")}</p>
        {slot !== null && (
          <p className="styx-claim-line styx-claim-dim">
            {t("v2.claimPage.timeLeft").replace("{wait}", formatWait(slotsToSeconds(info.tExp - slot)))}
          </p>
        )}
        <div className="styx-btn-row styx-claim-actions">
          <button
            type="button"
            className="styx-btn styx-claim-button"
            onClick={() => open(pool === "envelope" ? "/app?pool=envelope" : "/app")}
          >
            {t("v2.claimPage.button")}
          </button>
        </div>
        {pool === "classic" && (
          <p className="styx-claim-line styx-claim-dim">
            <a
              href={`/app?pool=envelope#claim=${encodeURIComponent(info.text)}`}
              className="styx-link"
              data-testid="claim-envelope-wallet"
              onClick={(e) => {
                e.preventDefault();
                open("/app?pool=envelope");
              }}
            >
              {t("v2.claimPage.envelopeWallet")}
            </a>
          </p>
        )}
        <p className="styx-claim-discover">
          {t("v2.claimPage.discover")}{" "}
          <Link href="/" className="styx-claim-discover-link">
            {t("v2.claimPage.discoverLink")}
          </Link>
        </p>
      </div>
    );
  }

  return (
    <section className="styx-claim">
      <div className="styx-container styx-claim-grid">
        {body}
        <div className="styx-claim-window" aria-hidden="true">
          <StyxScene label={t("landing.sceneLabel")} kind="window" />
        </div>
      </div>
    </section>
  );
}
