import type { Metadata } from "next";
import {
  currentEdition,
  loadWhitepaperSource,
  pdfMatchesSource,
  pdfPublicPath,
  whitepaperSha256,
} from "@/lib/whitepaper/source";
import { WHITEPAPER_CANONICAL, whitepaperMetadata } from "./_meta";
import WhitepaperView from "./WhitepaperView";

/**
 * https://styx.cash/whitepaper: the current edition, rendered at build time.
 * With the v2 switch on that is docs/WHITEPAPER-v2.md, and v1 stays at
 * /whitepaper/v1; with it off, docs/WHITEPAPER.md as before.
 *
 * Static on purpose: the page always shows the paper as committed at the
 * deployed commit, and never reads the file at request time. How the file gets
 * here, and why a missing file fails the build, is explained in
 * lib/whitepaper/source.ts.
 */
export const dynamic = "force-static";
export const revalidate = false;

export function generateMetadata(): Metadata {
  const edition = currentEdition();
  return whitepaperMetadata(edition, WHITEPAPER_CANONICAL);
}

export default function WhitepaperPage() {
  const edition = currentEdition();
  const source = loadWhitepaperSource(edition);
  return (
    <WhitepaperView
      source={source}
      edition={edition}
      pdfAvailable={pdfMatchesSource(source, edition)}
      pdfHref={pdfPublicPath(edition)}
      sourceSha256={whitepaperSha256(source)}
    />
  );
}
