import type { ReactNode } from "react";
import VeilEdgeStatic from "./VeilEdgeStatic";
import "./content.css";

/**
 * The pieces a content page is built from, below its masthead. No hooks, so a
 * server page and a client page can both use them.
 *
 *  - ChapterHead: the landing's mono eyebrow ("01  How it works") over a
 *    serif title, in the left column of a `styx-section-grid`.
 *  - InkBand: a band of ink between two stepped edges (paper breaking into
 *    ink above, ink breaking back into paper below). Put it between two
 *    plain paper sections: the edges' solid rows are the paper itself.
 *  - Facts / Fact: big serif figures on a hairline, each with its label and,
 *    when it is a figure, the source it is read from.
 */

export function ChapterHead({
  n,
  label,
  title,
  titleId,
  note,
  level = 2,
}: {
  n?: string;
  label: ReactNode;
  title?: ReactNode;
  titleId?: string;
  note?: ReactNode;
  level?: 2 | 3;
}) {
  const Title = level === 2 ? "h2" : "h3";
  return (
    <div className="styx-section-label cx-chapter-head">
      <p className="styx-eyebrow">
        {n ? <span>{n}</span> : null}
        <span>{label}</span>
      </p>
      {title ? (
        <Title id={titleId} className="styx-h2 cx-chapter-title">
          {title}
        </Title>
      ) : null}
      {note ? <p className="cx-chapter-note">{note}</p> : null}
    </div>
  );
}

export function InkBand({
  children,
  id,
  className,
  seed = 1,
  label,
}: {
  children: ReactNode;
  id?: string;
  className?: string;
  seed?: number;
  /** The band's accessible name, when it is not headed by a heading of its own. */
  label?: string;
}) {
  return (
    <>
      <VeilEdgeStatic into="ink" seed={seed} />
      <section
        id={id}
        className={`styx-band styx-ink cx-band${className ? ` ${className}` : ""}`}
        aria-label={label}
      >
        {children}
      </section>
      <VeilEdgeStatic into="paper" seed={seed + 7} />
    </>
  );
}

export function Facts({
  children,
  label,
  size = "figure",
  className,
}: {
  children: ReactNode;
  label?: string;
  /** "text" for values that are words ("Hash-based STARK"), set smaller than figures. */
  size?: "figure" | "text";
  /** A page's own layout for the row (four facts in a narrow column read better two by two). */
  className?: string;
}) {
  return (
    <dl
      className={`cx-facts${size === "text" ? " cx-facts-text" : ""}${className ? ` ${className}` : ""}`}
      aria-label={label}
    >
      {children}
    </dl>
  );
}

export function Fact({
  label,
  value,
  note,
  source,
}: {
  label: ReactNode;
  value: ReactNode;
  note?: ReactNode;
  source?: ReactNode;
}) {
  return (
    <div className="cx-fact">
      <dt className="cx-fact-label">{label}</dt>
      <dd className="cx-fact-value">{value}</dd>
      {note ? <dd className="cx-fact-note">{note}</dd> : null}
      {source ? <dd className="cx-fact-source">{source}</dd> : null}
    </div>
  );
}
