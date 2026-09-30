import type { ReactNode } from "react";
import MastWaves from "../_content/MastWaves";
import "./legal.css";

/**
 * LegalHero: the head of a legal document, as Spizz's docs open (styx-fe,
 * src/docs): paper, the words first, no scene.
 *
 * The mono overline, the serif title, the date and the status chips under it,
 * then the landing's hero rule (ink, the seal's square at its start), and the
 * document straight after: its contents on the left, its first part on the
 * right. Until 2026-09-30 a legal page opened on a stage of the river under
 * the stepped veil, 700 px of it at 1440 x 900 before the first word of the
 * document (review of 2026-09-30); a document is read, so it now starts at
 * the top.
 *
 * [2026-09-30, later] The founder chose side bands of the calm river for
 * these pages (pattern 3, app/_content/wavesShape.ts): a narrow stepped band
 * down each margin, never under a word, and on a phone one short band under
 * the title block. Presentation only: the document's text is the caller's,
 * word for word, and it still starts at the top. Server-safe apart from
 * MastWaves; with no script the hero is exactly the paper it was. Every word
 * is the caller's: this component adds no copy.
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
    <section className="styx-legal-hero" data-waves="sides">
      <MastWaves pattern="sides" />
      <div className="styx-container styx-legal-head" data-waves-text="lines" data-waves-under="">
        <p className="styx-overline">{overline}</p>
        <h1 className="styx-h1">{title}</h1>
        {meta ? <div className="styx-legal-meta">{meta}</div> : null}
        <div className="styx-hero-rule styx-legal-rule" aria-hidden="true" data-waves-rule="" />
      </div>
    </section>
  );
}
