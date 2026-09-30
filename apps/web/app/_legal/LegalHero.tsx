import type { ReactNode } from "react";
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
 * A plain server-safe component: no hook, nothing hidden before a script
 * runs, so a reader without scripts reads exactly this. Every word is the
 * caller's: this component adds no copy.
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
        <div className="styx-hero-rule styx-legal-rule" aria-hidden="true" />
      </div>
    </section>
  );
}
