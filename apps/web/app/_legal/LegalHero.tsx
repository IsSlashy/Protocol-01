import type { ReactNode } from "react";
import "./legal.css";

/**
 * LegalHero: the head of a legal document, as Spizz's docs open (styx-fe,
 * src/docs): paper, the words first, no scene.
 *
 * The mono overline, the serif title, the date and the status chips under it,
 * and the document straight after: its contents on the left, its first part on
 * the right. Until 2026-09-30 a legal page opened on a stage of the river under
 * the stepped veil, 700 px of it at 1440 x 900 before the first word of the
 * document (review of 2026-09-30); a document is read, so it now starts at
 * the top.
 *
 * [2026-09-30, later] The founder chose side bands of the calm river for
 * these pages (pattern 3, MastWaves), with the landing's hero rule under the
 * title block.
 *
 * [2026-10-20] Both are gone, as on every content masthead since Spizz's
 * cleanup (the explorer, roadmap, SDK and docs pages lost their windows and
 * rule on 2026-10-19; the founder asked for every page to read the same). The
 * space the rule held stays, as padding (legal.css). Presentation only: the
 * document's text is the caller's, word for word, and this component adds no
 * copy. Server-safe.
 */
export default function LegalHero({
  overline,
  title,
  meta,
}: {
  overline: ReactNode;
  /** The h1's content. */
  title: ReactNode;
  /** The date and the status chips, under the title. */
  meta?: ReactNode;
}) {
  return (
    <section className="styx-legal-hero">
      <div className="styx-container styx-legal-head">
        <p className="styx-overline">{overline}</p>
        <h1 className="styx-h1">{title}</h1>
        {meta ? <div className="styx-legal-meta">{meta}</div> : null}
      </div>
    </section>
  );
}
