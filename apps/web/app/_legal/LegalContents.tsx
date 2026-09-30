"use client";

import { useEffect, useState } from "react";
import "./legal.css";

export interface LegalContentsItem {
  /** The id of the part the link opens. */
  id: string;
  /** Its number, as the part's cell prints it ("01"). */
  n: string;
  title: string;
  /** Places inside the part (the licences' dependency groups). */
  sub?: { id: string; title: string }[];
}

/**
 * The contents of a legal document: the parts in order, each one a link, and
 * the part being read filled in ink (Spizz's docs column).
 *
 * The list is plain links in the HTML, so it works with no script at all; the
 * one thing a script adds is the filled item. It is the last part whose top
 * has risen past a line a quarter of the way down the window, and none while
 * the reader is still above the first part, so a return to the top clears it
 * exactly as a first load finds it. (It used to be set by whichever part last
 * entered a thin band and never cleared: after scrolling down and back up a
 * late part stayed filled; review, 2026-09-30.) An IntersectionObserver says
 * when to read the parts again, whenever one crosses the line either way, and
 * so does the end of each scroll (`scrollend`, for a jump made in one step); a
 * reading is a handful of getBoundingClientRect calls, and nothing runs per
 * frame. At the very foot of the page the last part is the one
 * being read, even when it is too short to reach the line. On a small screen
 * the same list is laid out as a row of numbered cells, the titles kept for
 * assistive technology (legal.css).
 */

/** The reading line, as a share of the window's height from its top. */
const LINE = 0.25;

export default function LegalContents({
  label,
  items,
}: {
  label: string;
  items: LegalContentsItem[];
}) {
  const [active, setActive] = useState<string | null>(null);
  // A stable key for the effect: the caller builds `items` on every render.
  const ids = items.map((item) => item.id).join(" ");

  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const targets = ids
      .split(" ")
      .map((id) => document.getElementById(id))
      .filter((element): element is HTMLElement => element !== null);
    if (targets.length === 0) return;
    const read = () => {
      const line = window.innerHeight * LINE;
      let current: string | null = null;
      for (const target of targets) {
        if (target.getBoundingClientRect().top <= line) current = target.id;
      }
      const doc = document.documentElement;
      const atFoot = window.scrollY > 0 && window.innerHeight + window.scrollY >= doc.scrollHeight - 2;
      if (atFoot) {
        const last = targets[targets.length - 1];
        if (last.getBoundingClientRect().top < window.innerHeight) current = last.id;
      }
      setActive(current);
    };
    // The band is the window above the line: a part's top crossing the line,
    // either way, changes what intersects it.
    const observer = new IntersectionObserver(read, {
      rootMargin: `0px 0px -${Math.round((1 - LINE) * 100)}% 0px`,
      threshold: [0, 1],
    });
    for (const target of targets) observer.observe(target);
    // The last part coming into view, step by step, for the page's foot.
    const foot = new IntersectionObserver(read, { threshold: [0, 0.25, 0.5, 0.75, 1] });
    foot.observe(targets[targets.length - 1]);
    // And once more when a scroll comes to rest (a jump to the top with Home
    // or a link lands in one step): one reading per gesture, not per frame.
    window.addEventListener("scrollend", read, { passive: true });
    read();
    return () => {
      observer.disconnect();
      foot.disconnect();
      window.removeEventListener("scrollend", read);
    };
  }, [ids]);

  return (
    <nav className="styx-legal-contents" aria-label={label}>
      <p className="styx-legal-contents-label" aria-hidden="true">
        {label}
      </p>
      <ol>
        {items.map((item) => (
          <li key={item.id}>
            <a
              href={`#${item.id}`}
              aria-current={active === item.id ? "location" : undefined}
            >
              <span className="styx-legal-contents-n" aria-hidden="true">
                {item.n}
              </span>
              <span className="styx-legal-contents-title">{item.title}</span>
            </a>
            {item.sub && item.sub.length > 0 ? (
              <ol className="styx-legal-contents-sub">
                {item.sub.map((place) => (
                  <li key={place.id}>
                    <a href={`#${place.id}`}>
                      <span className="styx-legal-contents-n" aria-hidden="true" />
                      <span className="styx-legal-contents-title">{place.title}</span>
                    </a>
                  </li>
                ))}
              </ol>
            ) : null}
          </li>
        ))}
      </ol>
    </nav>
  );
}
