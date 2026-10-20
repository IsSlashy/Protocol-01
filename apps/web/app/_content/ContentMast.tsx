import type { ReactNode } from "react";
import MastWaves from "./MastWaves";
import type { WavesPattern } from "./wavesShape";
import "./content.css";

/**
 * ContentMast: the head of a content page, as the interior pages of the front
 * end Spizz made for Styx open (styx-fe, src/roadmap and src/sdk: no scene).
 *
 * Paper, and the words first: the mono overline, the serif title, and under
 * them the page's line on the left and its notice or panel on the right, with
 * no rule between (Spizz's cleanup, every page since 2026-10-20; a masthead
 * with `waves` keeps the old ink rule and seal). The first real content of
 * the page follows straight after. Until 2026-09-30 every content page opened
 * on the same two-window river under the veil instead, which pushed that
 * content below 880 px at 1440 x 900 on every page alike (review of
 * 2026-09-30); the scene now belongs to the landing, the 404, the deck's title
 * and the window beside the app, and the veil's cells meet the reader on these
 * pages where the paper breaks into ink (the footer, the ink bands).
 *
 * [2026-09-30, later] The waves came back, by the founder's choice from two
 * mockups: `waves="corner"` (the sky at the top right beside the title, the
 * waves at the bottom left under the words) or `waves="sides"` (a narrow band
 * down each margin), drawn by MastWaves over the calm river, and on a phone
 * one short band under the title. The masthead stays compact: the room each
 * window needs is reserved here and in content.css, the words never move, and
 * until the veil is drawn (or with no script at all) it is the paper masthead
 * above, word for word. Without `waves` it is exactly that paper masthead.
 *
 * [2026-10-20] No page passes `waves` any more: Spizz's cleanup took the
 * windows off the explorer, roadmap, SDK and docs pages, and the founder asked
 * for every page to read the same. The option stays here, tested, so the
 * windows can come back on one page without rebuilding them.
 *
 * Server-safe: its only client part is MastWaves. Every word is the caller's:
 * this component adds no copy. It renders the page's one h1.
 *
 *   <ContentMast
 *     overline="Styx Protocol · Careers"
 *     title={t("careers.heroTitle")}
 *     lede={t("careers.heroDesc")}
 *     actions={<a className="styx-btn" href="#apply">…</a>}
 *   />
 *
 * In the head: `overline`, `before`, the title, `sub`, `head`. Under it,
 * two columns from 900 px: the line (`lede`, `body`, then `actions`) on the
 * left, the side (`aside`, then `note`) on the right; either one alone takes
 * the row.
 */
export interface ContentMastProps {
  overline?: ReactNode;
  /** The h1's content. */
  title: ReactNode;
  titleId?: string;
  titleClassName?: string;
  /** A line under the title, in the head (a role, a status). */
  sub?: ReactNode;
  /** Anything else in the head, under the title (a lede of its own, a chip). */
  head?: ReactNode;
  /** Above the title (a chip, a portrait). */
  before?: ReactNode;
  /** The page's line, under the head on the left. */
  lede?: ReactNode;
  /** Any node for the left column after the lede, when the line is more than a paragraph (a bio). */
  body?: ReactNode;
  /** Under the head on the right, after the aside: the devnet line, a source. */
  note?: ReactNode;
  /** The ways on, under the lede. */
  actions?: ReactNode;
  /** Any node for the right side under the head: a notice, a form panel. */
  aside?: ReactNode;
  /** A wider right side, for a form or a panel. */
  wideAside?: boolean;
  size?: "tall" | "short";
  /** The river's windows in the masthead (MastWaves): the corner pattern, or the side bands. */
  waves?: WavesPattern;
  className?: string;
}

export default function ContentMast({
  overline,
  title,
  titleId,
  titleClassName,
  sub,
  head,
  before,
  lede,
  body,
  note,
  actions,
  aside,
  wideAside = false,
  size = "tall",
  waves,
  className,
}: ContentMastProps) {
  const main = lede || body || actions;
  const side = aside || note;

  return (
    <section
      className={`cx-mast${className ? ` ${className}` : ""}`}
      data-size={size}
      data-waves={waves}
      aria-labelledby={titleId}
    >
      {waves ? <MastWaves pattern={waves} /> : null}
      <div className="styx-container cx-mast-inner">
        <div className="cx-mast-head" data-waves-text={waves ? "lines" : undefined} data-waves-under={waves ? "" : undefined}>
          {overline ? <p className="styx-overline">{overline}</p> : null}
          {before}
          <h1 id={titleId} className={`styx-h1 cx-mast-title${titleClassName ? ` ${titleClassName}` : ""}`}>
            {title}
          </h1>
          {sub ? <p className="cx-mast-sub">{sub}</p> : null}
          {head}
        </div>
        {main || side ? (
          <div
            className="cx-mast-body"
            data-wide={wideAside ? "true" : undefined}
            data-cols={main && side ? "2" : "1"}
            data-waves-rule={waves ? "" : undefined}
          >
            {main ? (
              <div className="cx-mast-main" data-waves-text={waves ? "lines" : undefined}>
                {lede ? <p className="cx-mast-lede">{lede}</p> : null}
                {body}
                {actions ? <div className="styx-btn-row">{actions}</div> : null}
              </div>
            ) : null}
            {side ? (
              <div className="cx-mast-aside" data-waves-text={waves ? "block" : undefined}>
                {aside}
                {note ? <p className="cx-mast-note">{note}</p> : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
