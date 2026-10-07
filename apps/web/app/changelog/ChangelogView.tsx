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
        <ContentMast
          waves="sides"
          size="short"
          overline={<WpText k="v2site.changelog.overline" />}
          title={renderInline(paper.title, "title")}
          titleId="changelog"
          titleClassName="wp-title"
          note={
            <>
              <span className="cx-status">
                <span className="cx-status-tag">
                  <WpText k="v2site.status.tag" />
                </span>
                <WpText k="v2site.status.body" />
              </span>{" "}
              &middot; <WpText k="v2site.changelog.englishOnly" />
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
