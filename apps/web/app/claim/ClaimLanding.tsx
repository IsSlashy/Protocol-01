"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useConnection } from "@solana/wallet-adapter-react";
import { useLocale, useT } from "@/i18n";
import StyxScene from "../_styx/StyxScene";
import { formatSol } from "@/lib/pay-v2/amount";
import { claimLinkFromFragment, readClaimLink, slotsToSeconds } from "@/lib/pay-v2/claimLink";
import { formatWait } from "@/components/pay/v2/parts";

/**
 * The claim page's content: the link read from the fragment, here in the browser, then "{amount} SOL for you", the
 * wallet it is bound to, the time left, and one Claim button that opens /app on Receive with the link in its claim
 * card (/app#claim=..., the fragment again), where the payee connects that wallet and the core's wallet.claim runs.
 * With no link, a damaged one or an expired one, a plain state saying so. One line invites a newcomer to the home.
 */
export default function ClaimLanding() {
  const t = useT();
  const { locale } = useLocale();
  const { connection } = useConnection();
  // undefined until the fragment has been read (after hydration), then the link text or null.
  const [link, setLink] = useState<string | null | undefined>(undefined);
  const [slot, setSlot] = useState<bigint | null>(null);

  useEffect(() => {
    const read = () => setLink(claimLinkFromFragment(window.location.hash));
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

  const info = link ? readClaimLink(link) : null;
  const expired = !!info && slot !== null && slot > info.tExp;
  const amount = info ? formatSol(info.amount) : "";
  const shown = locale === "fr" ? amount.replace(".", ",") : amount;
  const short = (w: string) => `${w.slice(0, 4)}…${w.slice(-4)}`;

  let body;
  if (link === undefined) {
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
        <p className="styx-claim-line">{t("v2.claimPage.wallet").replace("{wallet}", short(info.wallet))}</p>
        {slot !== null && (
          <p className="styx-claim-line styx-claim-dim">
            {t("v2.claimPage.timeLeft").replace("{wait}", formatWait(slotsToSeconds(info.tExp - slot)))}
          </p>
        )}
        <div className="styx-btn-row styx-claim-actions">
          <button
            type="button"
            className="styx-btn styx-claim-button"
            onClick={() => window.location.assign(`/app#claim=${encodeURIComponent(info.text)}`)}
          >
            {t("v2.claimPage.button")}
          </button>
        </div>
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
