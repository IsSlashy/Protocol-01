import type { Metadata } from "next";
import { notFound } from "next/navigation";
import StyxShell from "../_styx/StyxShell";
import { getServerLocale, getServerT } from "@/i18n/server";
import { isStyxV2 } from "@/lib/pay-v2/switch";
import ShortLinkLanding from "./ShortLinkLanding";
import "../claim/claim.css";

/**
 * /r: where a short link is opened (founder 2026-10-16), https://styx.cash/r#<secret>. The secret is in the fragment,
 * which never leaves the browser: the server, its logs and a chat app's preview fetcher get /r alone, and the metadata
 * below is static, the same for every link. Nothing here reads a path segment or a query parameter. The page fetches
 * the sealed blob through the sealed read route, opens it here, and shows the /pay or /claim landing of the long link
 * in place (ShortLinkLanding).
 */

const SHORT_CANONICAL = "https://styx.cash/r";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getServerT();
  const locale = await getServerLocale();
  const title = t("v2.short.metaTitle");
  const description = t("v2.short.metaDescription");
  return {
    metadataBase: new URL("https://styx.cash"),
    title,
    description,
    alternates: { canonical: SHORT_CANONICAL },
    // A payment link is personal: keep the page itself out of search.
    robots: { index: false, follow: true },
    openGraph: {
      title,
      description,
      url: SHORT_CANONICAL,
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

export default function ShortLinkPage() {
  if (!isStyxV2()) notFound();
  return (
    <StyxShell>
      <ShortLinkLanding />
    </StyxShell>
  );
}
