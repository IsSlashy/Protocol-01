import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isStyxV2 } from "@/lib/pay-v2/switch";
import { normalizeNewlines } from "./markdown";

/**
 * docs/WHITEPAPER.md (v1) and docs/WHITEPAPER-v2.md (v2), read from disk when
 * /whitepaper and /whitepaper/v1 are prerendered.
 *
 * HOW THE FILE REACHES VERCEL. The paper lives at the repository root, outside
 * apps/web. Vercel clones the whole monorepo and runs `next build` from
 * apps/web, so at build time the file sits at ../../docs/WHITEPAPER.md
 * relative to process.cwd(). The route is `force-static`: the page, its
 * metadata and its share images are rendered once, during `next build`, from
 * the committed file, and nothing reads it at request time. As a second guard,
 * next.config.mjs lists the file under `outputFileTracingIncludes` for this
 * route, so the file is also inside the server bundle should the route ever be
 * rendered on demand.
 *
 * FAILING LOUDLY. A missing or empty file throws. During `next build` that
 * aborts the prerender of /whitepaper and with it the whole build, so a
 * deploy can never publish an empty white paper page. (An unfinished paper is
 * a different case, handled by the page: see findUnfilledPlaceholders.)
 */

/**
 * The two editions (2026-10-07). v1 is docs/WHITEPAPER.md, the paper of
 * 2026-09-23; v2 is docs/WHITEPAPER-v2.md, the protocol as it runs on devnet
 * since 2026-10-07. Each has its own PDF and manifest. With the v2 switch on,
 * /whitepaper shows v2 and /whitepaper/v1 keeps v1; with it off (the classic
 * site, or a rollback), /whitepaper shows v1 as before.
 */
export type WhitepaperEdition = "v1" | "v2";

const EDITIONS: Record<WhitepaperEdition, { file: string; pdf: string; manifest: string }> = {
  v1: { file: "WHITEPAPER.md", pdf: "/styx-whitepaper.pdf", manifest: "styx-whitepaper.pdf.json" },
  v2: { file: "WHITEPAPER-v2.md", pdf: "/styx-whitepaper-v2.pdf", manifest: "styx-whitepaper-v2.pdf.json" },
};

/** The edition /whitepaper shows in this build. */
export function currentEdition(): WhitepaperEdition {
  return isStyxV2() ? "v2" : "v1";
}

/** Where the paper may be, most likely first. apps/web is the normal cwd. */
function candidates(edition: WhitepaperEdition): string[] {
  const cwd = process.cwd();
  const file = EDITIONS[edition].file;
  return [
    join(cwd, "..", "..", "docs", file),
    // `next build` run from the repository root with a path argument.
    join(cwd, "docs", file),
  ];
}

export function whitepaperPath(edition: WhitepaperEdition = "v1"): string {
  const tried = candidates(edition);
  const found = tried.find((p) => existsSync(p));
  if (!found) {
    throw new Error(
      `[whitepaper] docs/${EDITIONS[edition].file} not found. The white paper page is rendered from that ` +
        `file at build time and must not be published empty. Looked in:\n  ${tried.join("\n  ")}`,
    );
  }
  return found;
}

export function loadWhitepaperSource(edition: WhitepaperEdition = "v1"): string {
  const file = whitepaperPath(edition);
  const text = normalizeNewlines(readFileSync(file, "utf8")).replace(/^﻿/, "");
  if (text.trim().length === 0) {
    throw new Error(`[whitepaper] ${file} is empty. Refusing to build /whitepaper.`);
  }
  if (!/^# \S/m.test(text)) {
    throw new Error(
      `[whitepaper] ${file} has no level-1 heading ("# Title"). Refusing to build /whitepaper.`,
    );
  }
  return text;
}

/**
 * sha256 of the paper with line endings normalised to LF, so a Windows
 * checkout (CRLF) and the Linux build on Vercel (LF) agree. The same function
 * is duplicated in scripts/whitepaper-pdf.mjs, which records it next to the
 * PDF; the page offers the PDF only when the two match.
 */
export function whitepaperSha256(source: string): string {
  return createHash("sha256")
    .update(normalizeNewlines(source).replace(/^﻿/, ""), "utf8")
    .digest("hex");
}

/** Written by scripts/whitepaper-pdf.mjs next to public/styx-whitepaper.pdf (v1). */
export const PDF_PUBLIC_PATH = EDITIONS.v1.pdf;

/** An edition's PDF: /styx-whitepaper.pdf (v1), /styx-whitepaper-v2.pdf (v2). */
export function pdfPublicPath(edition: WhitepaperEdition): string {
  return EDITIONS[edition].pdf;
}

/**
 * True when the edition's PDF in public/ exists AND was printed from this exact
 * paper. A PDF of an older draft is never offered next to a newer page: the
 * link simply does not render until the PDF is printed again.
 */
export function pdfMatchesSource(source: string, edition: WhitepaperEdition = "v1"): boolean {
  const dir = join(process.cwd(), "public");
  const pdf = join(dir, EDITIONS[edition].pdf.slice(1));
  const manifest = join(dir, EDITIONS[edition].manifest);
  if (!existsSync(pdf) || !existsSync(manifest)) return false;
  try {
    const recorded = JSON.parse(readFileSync(manifest, "utf8")) as { sha256?: unknown };
    return recorded.sha256 === whitepaperSha256(source);
  } catch {
    return false;
  }
}
