import type { Metadata } from "next";
import {
  loadWhitepaperSource,
  pdfMatchesSource,
  pdfPublicPath,
  whitepaperSha256,
} from "@/lib/whitepaper/source";
import { WHITEPAPER_V1_CANONICAL, whitepaperMetadata } from "../_meta";
import WhitepaperView from "../WhitepaperView";

/**
 * https://styx.cash/whitepaper/v1: the v1 paper of 2026-09-23 (docs/WHITEPAPER.md), kept reachable once /whitepaper
 * shows v2 (2026-10-07), with its own PDF and the note that it describes v1. Static, like /whitepaper.
 */
export const dynamic = "force-static";
export const revalidate = false;

export function generateMetadata(): Metadata {
  return whitepaperMetadata("v1", WHITEPAPER_V1_CANONICAL, "Styx white paper, v1 (2026-09-23)");
}

export default function WhitepaperV1Page() {
  const source = loadWhitepaperSource("v1");
  return (
    <WhitepaperView
      source={source}
      edition="v1"
      pdfAvailable={pdfMatchesSource(source, "v1")}
      pdfHref={pdfPublicPath("v1")}
      sourceSha256={whitepaperSha256(source)}
    />
  );
}
