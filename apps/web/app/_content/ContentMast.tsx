import type { ReactNode } from "react";
import "./content.css";

/**
 * ContentMast: the head of a content page, as the interior pages of the front
 * end Spizz made for Styx open (styx-fe, src/roadmap and src/sdk: no scene).
 *
 * Paper, and the words first: the mono overline, the serif title, then a rule
 * in ink with the seal's square at its start, and under it the page's line on
 * the left and its notice or panel on the right. The first real content of
 * the page follows straight after. Until 2026-09-30 every content page opened
 * on the same two-window river under the veil instead, which pushed that
 * content below 880 px at 1440 x 900 on every page alike (review of
 * 2026-09-30); the scene now belongs to the landing, the 404, the deck's title
 * and the window beside the app, and the veil's cells meet the reader on these
 * pages where the paper breaks into ink (the footer, the ink bands).
 *
 * A plain server-safe component: no hook, no canvas, nothing hidden before a
 * script runs. Every word is the caller's: this component adds no copy. It
 * renders the page's one h1.
 *
 *   <ContentMast
 *     overline="Styx Protocol · Careers"
 *     title={t("careers.heroTitle")}
 *     lede={t("careers.heroDesc")}
 *     actions={<a className="styx-btn" href="#apply">…</a>}
 *   />
 *
 * Above the rule: `overline`, `before`, the title, `sub`, `head`. Under it,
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
  /** A line under the title, above the rule (a role, a status). */
  sub?: ReactNode;
  /** Anything else above the rule, under the title (a lede of its own, a chip). */
  head?: ReactNode;
  /** Above the title (a chip, a portrait). */
  before?: ReactNode;
  /** The page's line, under the rule on the left. */
  lede?: ReactNode;
  /** Any node for the left column after the lede, when the line is more than a paragraph (a bio). */
  body?: ReactNode;
  /** Under the rule on the right, after the aside: the devnet line, a source. */
  note?: ReactNode;
  /** The ways on, under the lede. */
  actions?: ReactNode;
  /** Any node for the right side under the rule: a notice, a form panel. */
  aside?: ReactNode;
  /** A wider right side, for a form or a panel. */
  wideAside?: boolean;
  size?: "tall" | "short";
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
  className,
}: ContentMastProps) {
  const main = lede || body || actions;
  const side = aside || note;

  return (
    <section
      className={`cx-mast${className ? ` ${className}` : ""}`}
      data-size={size}
      aria-labelledby={titleId}
    >
      <div className="styx-container cx-mast-inner">
        <div className="cx-mast-head">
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
          >
            {main ? (
              <div className="cx-mast-main">
                {lede ? <p className="cx-mast-lede">{lede}</p> : null}
                {body}
                {actions ? <div className="styx-btn-row">{actions}</div> : null}
              </div>
            ) : null}
            {side ? (
              <div className="cx-mast-aside">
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
