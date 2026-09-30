import type { ReactNode } from "react";

/**
 * One part of a legal document: the numbered cell, an optional mono label, the
 * heading, then the body.
 *
 * The cell is `.styx-numeral`, aria-hidden, and never the only copy of the
 * number: the heading carries it in words ("1. Our Commitment...", or the
 * screen-reader prefix the caller puts inside `heading`). /privacy's test
 * holds that pairing: each numeral's parent holds its h2.
 *
 * A plain server component: the text of a legal document must be in the HTML
 * whatever runs after it, so there is no Reveal and no hidden state here.
 */
export default function LegalPart({
  id,
  n,
  label,
  heading,
  children,
}: {
  id: string;
  /** "01". Omitted, no cell is drawn and the heading still stands whole. */
  n?: string | null;
  label?: ReactNode;
  heading: ReactNode;
  children: ReactNode;
}) {
  return (
    <section id={id} className="styx-legal-part">
      <div className="styx-legal-part-head">
        {n ? (
          <span className="styx-numeral" aria-hidden="true">
            {n}
          </span>
        ) : (
          <span aria-hidden="true" />
        )}
        <div>
          {label ? <p className="styx-index">{label}</p> : null}
          <h2 className="styx-h2">{heading}</h2>
        </div>
      </div>
      {children}
    </section>
  );
}
