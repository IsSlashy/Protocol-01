"use client";

import { memo, useEffect, useRef } from "react";

/**
 * DocsRail: the chapters in their groups, down the side of the page.
 *
 * Spizz's side column (styx-fe, src/docs/DocsPage.tsx and Docs.css): a search
 * field that opens the palette, the groups as mono labels, the chapters under
 * them in the serif, the open one filled in ink. On a small screen it folds
 * into a bar that holds under the header, with a Menu toggle; the list drops
 * down from it and any chapter picked closes it again.
 *
 * Load-bearing, and kept: every chapter is a BUTTON whose accessible name is
 * exactly its title (the docs tests open chapters that way), rendered once, so
 * an exact-name query can only reach this list; the open one carries
 * aria-current. A chapter about a paused app or removed code gets a hollow
 * mark (data-status), said in words by the legend under the list.
 *
 * Also from Spizz's column: the open chapter is brought into view inside the
 * list when it is out of sight, as on a deep link to a late chapter
 * (/docs#security) or a chapter opened from the search or the pager. Measured
 * 2026-09-30 at 1440 x 900 before this: the column is 1,400 px tall in an
 * 836 px window, and #security, #migration-history and #ai-agent all opened
 * with their entry below its fold.
 */
export type NavItem = { id: string; title: string; status?: "paused" | "removed" };
export type ResolvedGroup = { label: string; items: NavItem[] };

/**
 * Scroll `box` so `item` sits in the part of it on screen, centred, when it is
 * not already there. At the top of the page the header pushes the column's
 * foot below the window, so only the part inside the window counts. It moves
 * the box's own scroll, never the page's.
 */
function bringIntoView(box: HTMLElement, item: HTMLElement) {
  const shown = box.getBoundingClientRect();
  const top = Math.max(shown.top, 0);
  const bottom = Math.min(shown.bottom, window.innerHeight);
  const at = item.getBoundingClientRect();
  if (bottom <= top || (at.top >= top && at.bottom <= bottom)) return;
  box.scrollTop += at.top + at.height / 2 - (top + bottom) / 2;
}

/** Whether the element scrolls on its own: taller inside than out, and allowed to. */
function scrollsItself(el: HTMLElement): boolean {
  return el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY);
}

interface Props {
  groups: ResolvedGroup[];
  activeId: string;
  onSelect: (id: string) => void;
  open: boolean;
  onToggle: () => void;
  onOpenSearch: () => void;
  searchLabel: string;
  searchHint: string;
  menuLabel: string;
  closeLabel: string;
  navLabel: string;
  legend: string;
}

function DocsRail({
  groups,
  activeId,
  onSelect,
  open,
  onToggle,
  onOpenSearch,
  searchLabel,
  searchHint,
  menuLabel,
  closeLabel,
  navLabel,
  legend,
}: Props) {
  const sideRef = useRef<HTMLElement>(null);
  const navRef = useRef<HTMLElement>(null);

  // On a desk the column scrolls on its own; on a phone the open menu does.
  // Whichever scrolls brings the open chapter into its view.
  useEffect(() => {
    const side = sideRef.current;
    const nav = navRef.current;
    const item = nav?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!side || !nav || !item) return;
    const box = scrollsItself(side) ? side : scrollsItself(nav) ? nav : null;
    if (box) bringIntoView(box, item);
  }, [activeId, open]);

  return (
    // data-lenis-prevent: the site's smooth scroll (components/SmoothScroll.tsx) takes every wheel for the window;
    // this lets the rail scroll itself when the pointer is over it (2026-10-19).
    <aside ref={sideRef} className="styx-docs-side" data-lenis-prevent="">
      <div className="styx-docs-side-bar">
        <button
          type="button"
          className="styx-docs-menu-toggle"
          aria-expanded={open}
          aria-controls="styx-docs-nav"
          onClick={onToggle}
        >
          {open ? closeLabel : menuLabel}
        </button>
        <button type="button" className="styx-docs-search-open" onClick={onOpenSearch}>
          <span>{searchLabel}</span>
          <kbd className="styx-kbd">{searchHint}</kbd>
        </button>
      </div>

      <nav
        ref={navRef}
        id="styx-docs-nav"
        className="styx-docs-nav"
        data-open={open ? "true" : "false"}
        aria-label={navLabel}
      >
        {groups.map((group) => (
          <div key={group.label} className="styx-docs-nav-group">
            <p className="styx-overline">{group.label}</p>
            <ul>
              {group.items.map((item) => {
                const active = item.id === activeId;
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      onClick={() => onSelect(item.id)}
                      aria-current={active ? "true" : undefined}
                      data-status={item.status}
                      className="styx-docs-nav-item"
                    >
                      {item.title}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
        <p className="styx-docs-nav-legend">{legend}</p>
      </nav>
    </aside>
  );
}

export default memo(DocsRail);
