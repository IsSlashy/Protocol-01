import type { Metadata } from "next";
import { findUnfilledPlaceholders } from "@/lib/whitepaper/markdown";
import { loadWhitepaperSource, type WhitepaperEdition } from "@/lib/whitepaper/source";

/** The page metadata of each edition, and the two canonical URLs (2026-10-07). */
export const WHITEPAPER_CANONICAL = "https://styx.cash/whitepaper";
export const WHITEPAPER_V1_CANONICAL = "https://styx.cash/whitepaper/v1";

const META: Record<WhitepaperEdition, { title: string; description: string }> = {
  v1: {
    title: "Styx white paper",
    description:
      "How Styx makes private 1 SOL payments on Solana, checked on chain by a hash-based proof: what v1 hides and from whom, its known limits including a critical flaw, the internal audit, measured performance and what v2 is designed to fix. Devnet only, no external audit yet.",
  },
  v2: {
    title: "Styx v2 white paper",
    description:
      "How Styx v2 pays any amount up to 10 SOL on Solana from a private balance, checked on chain by a hash-based proof: who sees what, three forensics passes and the residuals we accept, measured speed, fees, and v1 against v2. Devnet only, no external audit yet.",
  },
};

/** Metadata of one edition at one URL: /whitepaper (the current edition) and /whitepaper/v1. */
export function whitepaperMetadata(edition: WhitepaperEdition, canonical: string, title?: string): Metadata {
  const meta = META[edition];
  const pending = findUnfilledPlaceholders(loadWhitepaperSource(edition)).length > 0;
  const shown = title ?? meta.title;
  return {
    // The root layout's metadataBase is protocol-01.dev; this page is shared
    // as a styx.cash link, so its share images resolve there too.
    metadataBase: new URL("https://styx.cash"),
    title: shown,
    description: meta.description,
    alternates: { canonical },
    // An unfinished paper renders only a notice: keep that out of search.
    ...(pending ? { robots: { index: false, follow: true } } : {}),
    openGraph: {
      title: shown,
      description: meta.description,
      url: canonical,
      siteName: "Styx Protocol",
      type: "article",
      locale: "en_US",
    },
    twitter: {
      card: "summary_large_image",
      title: shown,
      description: meta.description,
      site: "@Styx_PQ",
    },
  };
}
