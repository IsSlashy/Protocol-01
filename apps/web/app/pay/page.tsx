import type { Metadata } from "next";
import { permanentRedirect } from "next/navigation";
import StyxShell from "../_styx/StyxShell";
import { getServerLocale, getServerT } from "@/i18n/server";
import { isStyxV2 } from "@/lib/pay-v2/switch";
import PayLanding from "./PayLanding";
import "../claim/claim.css";

/**
 * /pay: where a clickable payment link is opened (founder 2026-10-07 16:10, v2 switch on). The payment is in the URL's
 * fragment, /pay#request=... or /pay#address=..., which never leaves the browser: the server, its logs and a chat
 * app's preview fetcher get /pay alone, and the metadata below is static, the same for every link. Nothing here reads
 * a path segment or a query parameter. The look is the /claim page's (its stylesheet, its classes).
 *
 * The app lived at /pay until it moved to /app, and next.config.mjs still redirects /pay to /app while the switch is
 * off. With the switch on the redirect is gone and a plain /pay (an old bookmark) is sent on to /app by the landing.
 */

const PAY_CANONICAL = "https://styx.cash/pay";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getServerT();
  const locale = await getServerLocale();
  const title = t("v2.payPage.metaTitle");
  const description = t("v2.payPage.metaDescription");
  return {
    metadataBase: new URL("https://styx.cash"),
    title,
    description,
    alternates: { canonical: PAY_CANONICAL },
    // A payment link is personal: keep the page itself out of search.
    robots: { index: false, follow: true },
    openGraph: {
      title,
      description,
      url: PAY_CANONICAL,
      siteName: "Styx Protocol",
      type: "website",
      locale: locale === "fr" ? "fr_FR" : "en_US",
    },
    twitter: {
      card: "summary_large_image",
      title,
      description,
      site: "@Styx_PQ",
    },
  };
}

export default function PayLinkPage() {
  if (!isStyxV2()) permanentRedirect("/app");
  return (
    <StyxShell>
      <PayLanding />
    </StyxShell>
  );
}
