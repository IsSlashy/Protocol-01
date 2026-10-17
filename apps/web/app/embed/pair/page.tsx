import type { Metadata } from "next";
import PairPageClient from "./PairPageClient";

/**
 * /embed/pair: the one light styx.cash tab a partner frame opens (sdkv2-2026-10-17, founder pick "a styx.cash tab,
 * once"): one screen that sets up the user's balance on that partner's site from their own, funds it, and closes.
 * Under /embed, so framed by nobody (next.config.mjs) and with no analytics beacon; the ask sits after the "#".
 */
export const metadata: Metadata = {
  title: "Styx",
  robots: { index: false, follow: false },
};

export default function EmbedPairPage() {
  return <PairPageClient />;
}
