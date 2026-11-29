"use client";

import { useEffect, useState } from "react";
import { useConnection } from "@solana/wallet-adapter-react";
import { useLocale, useT } from "@/i18n";
import StyxScene from "../_styx/StyxScene";
import { formatSol } from "@/lib/pay-v2/amount";
import { claimLinkFromFragment, isRecipientClaimFragment, readClaimLink, slotsToSeconds } from "@/lib/pay-v2/claimLink";
import { formatWait } from "@/components/pay/v2/parts";
import { KEPT_CLAIM, keepInEntry, keptInEntry } from "@/lib/pay-v2/keptFragment";
import { LAUNCH_FLOORS, mergeCredit } from "@protocol-01/pool-core/link-floor";

/**
 * The claim page's content: the link read from the fragment, here in the browser, then "{amount} SOL for you", the
 * bearer line (WP10e point 63: whoever holds the link claims it, like cash; the sender sees when), the time left, and
 * one Claim button that opens /app on Receive with the link in its claim card (/app#claim=..., the fragment again),
 * where the core's wallet.claim runs with the link's own one-time key.
 * With no link, a damaged one or an expired one, a plain state saying so. One line invites a newcomer to the home.
 * I4 (2026-10-19): the fragment leaves the address bar as soon as it is read; the tab's own history entry keeps the
 * link (history.state, never localStorage), so a reload or Back shows the same claim. `go` is the navigation to /app
 * (replaced in tests).
 * privacy-2026-11 fix 10: the page says what reaches the private balance (the amount less the fee F), and a link too
 * small for its claim to keep anything (under V_min after F) says so in a state of its own, with no Claim button:
 * nothing was claimed. It reads the launch values (pool-core LAUNCH_FLOORS); /app checks the pool's own config, and the
 * core refuses such a claim before any proof.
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

  const info = link ? readClaimLink(link) : null;
  const expired = !!info && slot !== null && slot > info.tExp;
  const sol = (v: bigint) => (locale === "fr" ? formatSol(v).replace(".", ",") : formatSol(v));
  const shown = info ? sol(info.amount) : "";
  const credit = info ? mergeCredit(info.amount, LAUNCH_FLOORS) : null;
  const tooSmall = credit === 0n;

  let body;
  if (link === undefined) {
    body = null;
  } else if (link && isRecipientClaimFragment(link)) {
    body = (
      <div className="styx-claim-words" data-state="sealed">
        <h1 className="styx-h1 styx-claim-title">{t("v2.claim.sealedTitle")}</h1>
        <p className="styx-claim-line">{t("v2.claim.sealedOpen")}</p>
        <button type="button" className="styx-btn styx-claim-button"
          onClick={() => (go ?? ((url: string) => window.location.assign(url)))(`/app#claim=${encodeURIComponent(link)}`)}>
          {t("v2.claimPage.button")}
        </button>
      </div>
    );
  } else if (!link || !info || expired || tooSmall) {
    const kind = !link ? "empty" : !info ? "invalid" : expired ? "expired" : "tooSmall";
    body = (
      <div className="styx-claim-words" data-state={kind}>
        <p className="styx-overline">Styx &middot; {t("v2.claimPage.overline")}</p>
        <h1 className="styx-h1 styx-claim-title">{t(`v2.claimPage.${kind}Title`)}</h1>
        <p className="styx-claim-line" data-testid={`claim-${kind}`}>
          {t(`v2.claimPage.${kind}Body`)
            .replace("{amount}", shown)
            .replace("{fee}", sol(LAUNCH_FLOORS.F))
            .replace("{min}", sol(LAUNCH_FLOORS.V_min))}
        </p>
        <div className="styx-btn-row styx-claim-actions">
          <a href="/" className="styx-btn-ghost">
            {t("v2.claimPage.home")}
          </a>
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
        {credit !== null && (
          <p className="styx-claim-line" data-testid="claim-credit">
            {t("v2.claimPage.credit").replace("{fee}", sol(LAUNCH_FLOORS.F)).replace("{credit}", sol(credit))}
          </p>
        )}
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
            onClick={() => (go ?? ((url: string) => window.location.assign(url)))(`/app#claim=${encodeURIComponent(info.text)}`)}
          >
            {t("v2.claimPage.button")}
          </button>
        </div>
        <p className="styx-claim-discover">
          {t("v2.claimPage.discover")}{" "}
          <a href="/" className="styx-claim-discover-link">
            {t("v2.claimPage.discoverLink")}
          </a>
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
