import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { isStyxV2 } from "@/lib/pay-v2/switch";
import { loadChangelogSource } from "@/lib/changelog/source";
import ChangelogView from "./ChangelogView";

/**
 * https://styx.cash/changelog: docs/CHANGELOG-v2.md, rendered at build time (docs essentials, 2026-10-07). What v2
 * adds over v1, each line with the test or the devnet log behind it. Static, like /whitepaper: the page shows the file
 * as committed at the deployed commit. With the v2 switch off the page does not exist, as /claim.
 */
export const dynamic = "force-static";
export const revalidate = false;

const TITLE = "Styx v2 changelog";
const DESCRIPTION =
  "What Styx v2 adds over v1, each line backed by a test or a devnet log. Live on Solana devnet since 2026-10-07: test SOL, not externally audited, no mainnet deployment.";
const CANONICAL = "https://styx.cash/changelog";

export const metadata: Metadata = {
  metadataBase: new URL("https://styx.cash"),
  title: TITLE,
  description: DESCRIPTION,
  alternates: { canonical: CANONICAL },
  openGraph: { title: TITLE, description: DESCRIPTION, url: CANONICAL, siteName: "Styx Protocol", type: "article", locale: "en_US" },
  twitter: { card: "summary", title: TITLE, description: DESCRIPTION, site: "@Styx_PQ" },
};

export default function ChangelogPage() {
  if (!isStyxV2()) notFound();
  return <ChangelogView source={loadChangelogSource()} />;
}
