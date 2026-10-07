import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeNewlines } from "../whitepaper/markdown";

/**
 * docs/CHANGELOG-v2.md, read from disk when /changelog is prerendered (docs essentials, 2026-10-07).
 *
 * The same path as the white paper (lib/whitepaper/source.ts): the file lives at the repository root, outside
 * apps/web; Vercel clones the whole monorepo and runs `next build` from apps/web, so the file sits at
 * ../../docs/CHANGELOG-v2.md; next.config.mjs also lists it under `outputFileTracingIncludes`. A missing or empty
 * file, or one without a level-1 heading, throws and fails the build, so the page is never published empty.
 */
function candidates(): string[] {
  const cwd = process.cwd();
  return [join(cwd, "..", "..", "docs", "CHANGELOG-v2.md"), join(cwd, "docs", "CHANGELOG-v2.md")];
}

export function loadChangelogSource(): string {
  const tried = candidates();
  const file = tried.find((p) => existsSync(p));
  if (!file) {
    throw new Error(`[changelog] docs/CHANGELOG-v2.md not found. Looked in:\n  ${tried.join("\n  ")}`);
  }
  const text = normalizeNewlines(readFileSync(file, "utf8")).replace(/^﻿/, "");
  if (text.trim().length === 0) throw new Error(`[changelog] ${file} is empty. Refusing to build /changelog.`);
  if (!/^# \S/m.test(text)) throw new Error(`[changelog] ${file} has no level-1 heading. Refusing to build /changelog.`);
  return text;
}
