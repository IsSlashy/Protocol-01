import { Download } from "lucide-react";
import StyxShell from "../_styx/StyxShell";
import ContentMast from "../_content/ContentMast";
import { InkBand } from "../_content/Chapter";
import {
  findUnfilledPlaceholders,
  parsePaper,
  renderBlocks,
  renderInline,
  type TocEntry,
} from "@/lib/whitepaper/markdown";
import { WpReadingMeta, WpText } from "./WpText";
import { isStyxV2 } from "@/lib/pay-v2/switch";
import type { WhitepaperEdition } from "@/lib/whitepaper/source";
import "./whitepaper.css";

/**
 * /whitepaper, given the paper's markdown. Kept apart from page.tsx so the test
 * can render it from a fixture instead of the real file.
 *
 * In the veil's language (2026-09-30): the content masthead (paper, the words
 * first, as the interior pages of Spizz's front end open) carries the title,
 * the reading time and the
 * PDF; the contents sit on an ink band between two stepped edges; the paper is
 * set for reading on the page's paper below.
 *
 * Two states, and the root element says which (`data-whitepaper-state`), so
 * scripts/whitepaper-pdf.mjs can refuse to print the wrong one:
 *
 *  - "final": no placeholder is left. The paper renders, with its contents.
 *  - "pending": at least one `{{BENCH:...}}` / `{{AUDIT_STATUS}}` slot is still
 *    unfilled. NOTHING of the paper is rendered, only a "being finalised"
 *    notice, so a half-filled paper can never be read, shared or printed from
 *    this URL.
 *
 * Load-bearing for the print script: the page's one h1 is the paper's title,
 * the contents heading is `<h2 id="contents">` with its text directly inside
 * it, and the overline says "White paper" in English.
 */
export default function WhitepaperView({
  source,
  pdfAvailable,
  pdfHref = "/styx-whitepaper.pdf",
  sourceSha256,
  edition = "v1",
}: {
  source: string;
  /** True only when the PDF on disk was printed from this exact source. */
  pdfAvailable: boolean;
  pdfHref?: string;
  /** sha256 of the source (LF line endings). scripts/whitepaper-pdf.mjs checks
      it against docs/WHITEPAPER.md, so a stale build is never printed. */
  sourceSha256?: string;
  /** Which paper this is: the note beside the title points to the other edition. */
  edition?: WhitepaperEdition;
}) {
  const pending = findUnfilledPlaceholders(source);

  if (pending.length > 0) {
    return (
      <StyxShell>
        <div
          className="wp-root"
          data-whitepaper-state="pending"
          data-source-sha256={sourceSha256}
        >
          <ContentMast
            waves="sides"
            size="short"
            overline={<WpText k="whitepaper.overline" />}
            title={<WpText k="whitepaper.pendingTitle" />}
            wideAside
            aside={
              <div className="styx-admission" role="status">
                <p className="styx-admission-body">
                  <WpText k="whitepaper.pendingBody" />
                </p>
              </div>
            }
          />
        </div>
      </StyxShell>
    );
  }

  const paper = parsePaper(source);

  return (
    <StyxShell>
      <div
        className="wp-root"
        data-whitepaper-state="final"
        data-whitepaper-edition={edition}
        data-source-sha256={sourceSha256}
      >
        <ContentMast
          waves="sides"
          overline={<WpText k="whitepaper.overline" />}
          title={renderInline(paper.title, "title")}
          titleId="whitepaper"
          titleClassName="wp-title"
          aside={
            // The v2 paper points back to v1 (2026-10-07); with the v2 switch on, the v1 paper says it is v1's and
            // points to v2 and the changelog. The site says so; the PDF does not carry it.
            edition === "v2" ? (
              <div className="styx-admission wp-noprint" data-testid="whitepaper-v2-note">
                <p className="styx-admission-title">
                  <WpText k="v2site.whitepaper.v2Title" />
                </p>
                <p className="styx-admission-body">
                  <WpText k="v2site.whitepaper.v2Body" />{" "}
                  <a href="/whitepaper/v1" className="styx-link">
                    <WpText k="v2site.whitepaper.v1PaperLink" />
                  </a>
                </p>
              </div>
            ) : isStyxV2() ? (
              <div className="styx-admission wp-noprint" data-testid="whitepaper-v1-note">
                <p className="styx-admission-title">
                  <WpText k="v2site.whitepaper.v1Title" />
                </p>
                <p className="styx-admission-body">
                  <WpText k="v2site.whitepaper.v1Body" />{" "}
                  <a href="/whitepaper" className="styx-link">
                    <WpText k="v2site.whitepaper.v2PaperLink" />
                  </a>
                  {" · "}
                  <a href="/changelog" className="styx-link">
                    <WpText k="v2site.whitepaper.changelogLink" />
                  </a>
                </p>
              </div>
            ) : null
          }
          note={
            <>
              <WpReadingMeta words={paper.words} /> &middot;{" "}
              <WpText k="whitepaper.englishOnly" />
            </>
          }
          actions={
            pdfAvailable ? (
              <a
                href={pdfHref}
                download
                className="styx-btn wp-noprint"
                data-testid="whitepaper-pdf"
              >
                <Download size={13} aria-hidden="true" className="cx-icon" />
                <WpText k="whitepaper.downloadPdf" />
              </a>
            ) : null
          }
        />

        {paper.toc.length > 0 ? (
          <InkBand seed={3} className="wp-contents-band">
            <div className="styx-container">
              <Toc entries={paper.toc} />
            </div>
          </InkBand>
        ) : null}

        <div className="styx-container-narrow wp-body">
          <article className="wp-article" aria-labelledby="whitepaper">
            {renderBlocks(paper.blocks)}
          </article>
        </div>

        <a href="#contents" className="wp-totop wp-noprint">
          <span aria-hidden="true">&uarr;</span> <WpText k="whitepaper.backToContents" />
        </a>
      </div>
    </StyxShell>
  );
}

/**
 * The contents, built from the paper's level-2 and level-3 headings. A plain
 * block at the top of the paper rather than a sticky rail: the root layout's
 * `overflow-hidden` wrapper stops `position: sticky` from sticking (see the
 * note on .styx-header in app/_styx/styx.css), and a printed paper wants its
 * contents on the first pages anyway. The fixed "back to contents" link covers
 * navigation from deep in the text.
 */
function Toc({ entries }: { entries: TocEntry[] }) {
  if (entries.length === 0) return null;
  // Group each level-3 entry under the level-2 entry before it.
  const groups: { head: TocEntry | null; children: TocEntry[] }[] = [];
  for (const e of entries) {
    if (e.level === 2 || groups.length === 0) {
      groups.push(e.level === 2 ? { head: e, children: [] } : { head: null, children: [e] });
    } else {
      groups[groups.length - 1].children.push(e);
    }
  }
  return (
    <nav className="wp-toc" aria-labelledby="contents" data-testid="whitepaper-toc">
      <h2 id="contents" className="styx-overline wp-toc-title">
        <WpText k="whitepaper.contents" />
      </h2>
      <ol className="wp-toc-list">
        {groups.map((g, n) => (
          <li key={g.head?.id ?? `g${n}`}>
            {g.head ? <a href={`#${g.head.id}`}>{g.head.text}</a> : null}
            {g.children.length > 0 ? (
              <ol className="wp-toc-sub">
                {g.children.map((c) => (
                  <li key={c.id}>
                    <a href={`#${c.id}`}>{c.text}</a>
                  </li>
                ))}
              </ol>
            ) : null}
          </li>
        ))}
      </ol>
    </nav>
  );
}
