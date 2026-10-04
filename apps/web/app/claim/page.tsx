import type { Metadata } from "next";
import { notFound } from "next/navigation";
import StyxShell from "../_styx/StyxShell";
import { WalletProvider } from "@/components/WalletProvider";
import { getServerLocale, getServerT } from "@/i18n/server";
import { isStyxV2 } from "@/lib/pay-v2/switch";
import ClaimLanding from "./ClaimLanding";
import "./claim.css";

/**
 * /claim: where a link payment is opened (founder 2026-10-04, v2 switch on). The payment is in the URL's fragment,
 * /claim#styx-claim:..., which never leaves the browser: a chat app's crawler fetching the URL for its preview gets
 * this page alone, and the metadata below is static, the same for every link (the founder's choice: a generic
 * preview). Nothing here reads a path segment or a query parameter.
 */

const CLAIM_CANONICAL = "https://styx.cash/claim";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getServerT();
  const locale = await getServerLocale();
  const title = t("v2.claimPage.metaTitle");
  const description = t("v2.claimPage.metaDescription");
  return {
    // Shared as a styx.cash link, so the share image resolves there (as /whitepaper does).
    metadataBase: new URL("https://styx.cash"),
    title,
    description,
    alternates: { canonical: CLAIM_CANONICAL },
    // A payment link is personal: keep the page itself out of search.
    robots: { index: false, follow: true },
    openGraph: {
      title,
      description,
      url: CLAIM_CANONICAL,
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

export default function ClaimPage() {
  if (!isStyxV2()) notFound();
  return (
    <StyxShell>
      <WalletProvider network="devnet">
        <ClaimLanding />
      </WalletProvider>
    </StyxShell>
  );
}
