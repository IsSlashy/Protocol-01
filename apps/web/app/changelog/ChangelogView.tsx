import StyxShell from "../_styx/StyxShell";
import ContentMast from "../_content/ContentMast";
import { parsePaper, renderBlocks, renderInline } from "@/lib/whitepaper/markdown";
import { WpText } from "../whitepaper/WpText";
import "../whitepaper/whitepaper.css";

/**
 * /changelog, given docs/CHANGELOG-v2.md (docs essentials, 2026-10-07): the content masthead with the file's title,
 * the devnet status line, then the changelog set for reading like the white paper. English only, and the page says
 * so. Kept apart from page.tsx so a test can render it from a fixture.
 */
export default function ChangelogView({ source }: { source: string }) {
  const paper = parsePaper(source);
  return (
    <StyxShell>
      <div className="wp-root" data-testid="changelog">
        {/* The paper masthead at full size, its title in the blue gleam, as Spizz's explorer, roadmap and SDK pages
            (2026-10-20; it had the river's side bands, the short size and the white paper's sentence-sized title). */}
        <ContentMast
          overline={<WpText k="v2site.changelog.overline" />}
          title={<span className="styx-gleam-strong">{renderInline(paper.title, "title")}</span>}
          titleId="changelog"
          note={
            <>
              <span className="cx-status">
                <span className="cx-status-tag">
                  <WpText k="v2site.status.tag" />
                </span>
                <WpText k="v2site.status.body" />
              </span>
              {/* On a line of its own under the status, as the white paper's "In English" (2026-10-20; it trailed the
                  status's block after a middle dot). */}
              <span className="cx-mast-note-line">
                <WpText k="v2site.changelog.englishOnly" />
              </span>
            </>
          }
        />
        <div className="styx-container-narrow wp-body">
          <article className="wp-article" aria-labelledby="changelog">
            {renderBlocks(paper.blocks)}
          </article>
        </div>
      </div>
    </StyxShell>
  );
}
