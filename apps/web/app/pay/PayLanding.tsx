"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useLocale, useT } from "@/i18n";
import StyxScene from "../_styx/StyxScene";
import { formatSol } from "@/lib/pay-v2/amount";
import { appPayPath, payLinkExpired, readPayFragment, type PayLink } from "@/lib/pay-v2/payLink";
// the envelope reader takes both bytes: an envelope address or request (version 2) and one of before (version 1)
import { readPayFragment as readEnvelopePayFragment } from "@/envelope-runtime/lib/pay-v2/payLink";
import { KEPT_PAY, keepInEntry, keptInEntry } from "@/lib/pay-v2/keptFragment";
import { fragmentPool } from "@/lib/pay-v2/linkPool";

/** a fragment that names a payment; anything else (none, "#app", the skip link) is not a payment link */
const PAY_FRAGMENT = /^#(request|address)=/;

/**
 * Review F7 (2026-11-30): the link's own byte names its pool. An envelope address or request is read with the envelope
 * wallet's decoders and paid from the envelope entrance (/app?pool=envelope, where the payer picks Phantom or the
 * words); one of the previous wallet is read and paid there, as before.
 */
type ShownLink = PayLink & { envelope: boolean };
function readFragment(hash: string): ShownLink | null {
  const envelope = fragmentPool(hash) === "envelope";
  const link = envelope ? readEnvelopePayFragment(hash) : readPayFragment(hash);
  return link && { ...link, envelope };
}
const payPath = (link: ShownLink) => (link.envelope ? `/app?pool=envelope#${link.kind}=${link.text}` : appPayPath(link));

/**
 * The /pay page's content: the link read from the fragment, here in the browser, with the core's decoders. Then the
 * amount a request names ("Pay 0.005 SOL") or "You choose the amount", one line saying who asks is not shown (a request
 * and a Styx address carry no name and no wallet address), and one "Connect wallet to pay" into /app with the payment
 * in the fragment again: /app's own connect and sign steps run, then Send opens filled in and the payer only confirms
 * (components/pay/v2/AppV2.tsx). A damaged link or an expired request gets a plain state saying so. The page sends
 * the fragment nowhere: it makes no request of its own, and a browser never puts a fragment in a request or a Referer.
 * `forward` is the navigation of a plain /pay to /app (replaced in tests).
 * I4 (2026-10-19): the fragment leaves the address bar as soon as it is read; the tab's own history entry keeps it
 * (history.state, never localStorage), so a reload or Back shows the same payment instead of going on to /app.
 */
export default function PayLanding({ forward }: { forward?: (url: string) => void }) {
  const t = useT();
  const { locale } = useLocale();
  // undefined until the fragment has been read (after hydration), then the payment or null (damaged)
  const [link, setLink] = useState<ShownLink | null | undefined>(undefined);

  useEffect(() => {
    const take = (hash: string) => {
      keepInEntry(KEPT_PAY, hash);
      setLink(readFragment(hash));
    };
    const hash = window.location.hash;
    const kept = keptInEntry(KEPT_PAY);
    if (PAY_FRAGMENT.test(hash)) take(hash);
    else if (!hash && kept && PAY_FRAGMENT.test(kept)) setLink(readFragment(kept));
    else {
      (forward ?? ((url: string) => window.location.replace(url)))(`/app${hash}`);
      return;
    }
    // another link pasted into this tab changes the fragment only
    const reread = () => PAY_FRAGMENT.test(window.location.hash) && take(window.location.hash);
    window.addEventListener("hashchange", reread);
    return () => window.removeEventListener("hashchange", reread);
    // read once, at mount: `forward` is a test seam, not a dependency
  }, []);

  const expired = !!link && payLinkExpired(link, Date.now() / 1000);
  const amount = link ? formatSol(link.amount) : "";
  const shown = locale === "fr" ? amount.replace(".", ",") : amount;

  let body = null;
  if (link === null || expired) {
    const kind = expired ? "expired" : "invalid";
    body = (
      <div className="styx-claim-words" data-state={kind}>
        <p className="styx-overline">Styx &middot; {t("v2.payPage.overlineRequest")}</p>
        <h1 className="styx-h1 styx-claim-title">{t(`v2.payPage.${kind}Title`)}</h1>
        <p className="styx-claim-line">{t(`v2.payPage.${kind}Body`)}</p>
        <div className="styx-btn-row styx-claim-actions">
          <Link href="/" className="styx-btn-ghost">
            {t("v2.payPage.home")}
          </Link>
        </div>
      </div>
    );
  } else if (link) {
    const isRequest = link.kind === "request";
    body = (
      <div className="styx-claim-words" data-state="ready">
        <p className="styx-overline">
          Styx &middot; {t(isRequest ? "v2.payPage.overlineRequest" : "v2.payPage.overlineAddress")}
        </p>
        <h1 className="styx-h1 styx-claim-title" data-testid="pay-amount">
          {link.amount > 0n ? t("v2.payPage.amount").replace("{amount}", shown) : t("v2.payPage.choose")}
        </h1>
        {link.amount === 0n && <p className="styx-claim-line">{t("v2.payPage.chooseLine")}</p>}
        <p className="styx-claim-line" data-testid="pay-nobody">
          {t(isRequest ? "v2.payPage.nobodyRequest" : "v2.payPage.nobodyAddress")}
        </p>
        <div className="styx-btn-row styx-claim-actions">
          {/* a plain navigation: the payment rides in the fragment, which the request for /app does not carry */}
          <a href={payPath(link)} className="styx-btn styx-claim-button" data-testid="pay-connect">
            {t("v2.payPage.button")}
          </a>
        </div>
        <p className="styx-claim-line styx-claim-dim">{t("v2.payPage.next")}</p>
        <p className="styx-claim-line styx-claim-dim">{t("v2.payPage.devnet")}</p>
        <p className="styx-claim-discover">
          {t("v2.payPage.discover")}{" "}
          <Link href="/" className="styx-claim-discover-link">
            {t("v2.payPage.discoverLink")}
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
