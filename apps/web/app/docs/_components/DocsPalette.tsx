"use client";

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { searchDocs, searchTerms, termPattern, type SearchChapter } from "./search";

/**
 * DocsPalette: the Ctrl/Cmd+K search, as the paper sheet Spizz drew for his
 * docs (styx-fe, src/docs/DocsSearch.tsx): high on the screen over the
 * darkened page, the field on top, every chapter holding all the words below
 * it with the passage they were found in, the words underlined.
 *
 * The keyboard model is the one this palette always had, because it IS the
 * component:
 *  - reset the query and the highlight, and focus the field, on open (focus
 *    deferred by one frame so the field exists when focus() lands);
 *  - an empty query lists every chapter;
 *  - the highlight is clamped as the results shrink;
 *  - ArrowDown / ArrowUp / Enter / Escape, each preventDefault'd;
 *  - a pointer over a row moves the highlight to it.
 *
 * And what Spizz's search got from being a native modal <dialog>, kept here
 * by hand (2026-09-30): Tab stays in the sheet, whose one field is its only
 * stop, and closing it hands focus back to where it was, without scrolling.
 *
 * What changed is what it searches: the whole chapter (its lede, its features
 * and its code), not only the title and the group.
 */
export type SearchItem = SearchChapter;

interface Props {
  open: boolean;
  onClose: () => void;
  items: SearchItem[];
  onSelect: (id: string) => void;
  placeholder: string;
  emptyLabel: string;
  statusMove: string;
  chaptersLabel: string;
}

/** A snippet with each searched word underlined where it starts a word. */
function Marked({ text, terms }: { text: string; terms: string[] }) {
  if (terms.length === 0) return <>{text}</>;
  const pieces = text.split(termPattern(terms));
  return (
    <>
      {pieces.map((piece, index) =>
        index % 2 ? <mark key={index}>{piece}</mark> : <span key={index}>{piece}</span>,
      )}
    </>
  );
}

export default function DocsPalette({
  open,
  onClose,
  items,
  onSelect,
  placeholder,
  emptyLabel,
  statusMove,
  chaptersLabel,
}: Props) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const results = useMemo(() => searchDocs(query, items), [query, items]);
  const terms = searchTerms(query);

  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setQuery("");
    setActive(0);
    const id = requestAnimationFrame(() => inputRef.current?.focus());
    return () => {
      cancelAnimationFrame(id);
      opener?.focus({ preventScroll: true });
    };
  }, [open]);

  useEffect(() => {
    setActive((a) => Math.min(a, Math.max(0, results.length - 1)));
  }, [results.length]);

  // Keep the highlighted row in view when the arrows move past the fold.
  useEffect(() => {
    const row = listRef.current?.querySelector<HTMLElement>(`[data-row="${active}"]`);
    row?.scrollIntoView?.({ block: "nearest" });
  }, [active]);

  if (!open) return null;

  const choose = (id: string) => {
    onSelect(id);
    onClose();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => Math.min(a + 1, results.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const hit = results[active];
      if (hit) choose(hit.chapter.id);
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "Tab") {
      // The field is the sheet's only stop; the page behind is out of reach
      // while it is open (aria-modal says so to a screen reader too).
      e.preventDefault();
    }
  };

  // Nothing typed, nothing said: the line under the results used to read "Search every chapter by any word in it."
  // (removed 2026-10-19). It stays in the page, empty, so a screen reader still hears the counts once you type.
  const status =
    terms.length === 0
      ? ""
      : results.length === 0
        ? emptyLabel
        : `${results.length} ${chaptersLabel} · ${statusMove}`;

  return (
    <div className="styx-docs-search-layer">
      <div className="styx-docs-search-backdrop" onClick={onClose} aria-hidden="true" />
      <div
        className="styx-docs-search"
        data-lenis-prevent=""
        role="dialog"
        aria-modal="true"
        aria-label={placeholder}
        onKeyDown={onKeyDown}
      >
        <input
          ref={inputRef}
          type="search"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          placeholder={placeholder}
          className="styx-docs-search-input"
          aria-controls="styx-docs-search-results"
          aria-activedescendant={results.length ? `styx-docs-search-${active}` : undefined}
        />
        <ul
          ref={listRef}
          id="styx-docs-search-results"
          className="styx-docs-search-results"
          role="listbox"
          aria-label={chaptersLabel}
        >
          {results.map(({ chapter, snippet }, i) => (
            <li
              key={chapter.id}
              id={`styx-docs-search-${i}`}
              data-row={i}
              role="option"
              aria-selected={i === active}
              onMouseEnter={() => setActive(i)}
              onClick={() => choose(chapter.id)}
            >
              <span className="styx-docs-search-title">
                <Marked text={chapter.title} terms={terms} />
              </span>
              <span className="styx-docs-search-meta">{chapter.group}</span>
              {snippet ? (
                <span className="styx-docs-search-snippet">
                  <Marked text={snippet} terms={terms} />
                </span>
              ) : null}
            </li>
          ))}
        </ul>
        <p className="styx-docs-search-status" role="status">
          {status}
        </p>
      </div>
    </div>
  );
}
