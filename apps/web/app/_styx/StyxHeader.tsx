"use client";

import { memo, useCallback, useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { useT } from "@/i18n";

/**
 * StyxHeader: the shared navigation bar, in the veil's language (2026-09-29).
 *
 * Mono words on the paper, the wordmark at the left, one call to action at
 * the right. Everything load-bearing is kept verbatim from the bar before it:
 *
 *  - the same nav destinations, in the same order (the home page test pins
 *    them), every label a dictionary key, so the French bar is French
 *    ("Waitlist" and "Founder" were English literals until 2026-09-30);
 *  - the live-network mark as the only route to /explorer;
 *  - one strong CTA, pointing at /app (class `styx-btn`, pinned);
 *  - FOUNDER keeps its light sweep (`styx-gleam-strong`), the Protocol 01
 *    gesture in the Styx palette.
 *
 * Below 900 px the links fold behind a Menu button and drop down under the
 * bar (review of 2026-09-30: a phone had no way to the other pages but the
 * footer). It is the SAME <nav>, shown or hidden, not a second one: the page
 * keeps exactly one navigation landmark and one copy of each link. The button
 * sits before the nav in the document, so the links follow it in the tab
 * order; Escape closes the menu and puts focus back on the button, and
 * following a link closes it too.
 *
 * `overlay` is for a page that opens on a scene (the landing): while the page
 * sits at its top the bar goes clear (data-rest="true") and rests on the
 * veil's own cells, which cover this band; once the page scrolls it is paper
 * again. It starts as paper and only goes clear once a script has read the
 * scroll position, so with scripts off the bar is paper at every position
 * instead of clear over whatever scrolls under it. Fixed, not sticky: see the
 * note on .styx-header in styx.css.
 */
const LINKS: {
  href: string;
  i18nKey: string;
  gleam?: boolean;
}[] = [
  { href: "/docs", i18nKey: "nav.docs" },
  { href: "/roadmap", i18nKey: "nav.roadmap" },
  { href: "/sdk-demo", i18nKey: "nav.sdk" },
  { href: "/careers", i18nKey: "nav.careers" },
  { href: "/waitlist", i18nKey: "waitlist.navLabel" },
  { href: "/founder", i18nKey: "founder.pageLabel", gleam: true },
];

/** How far the page may scroll before an overlay bar turns back into paper. */
const REST_UNTIL = 24;
/** The width from which the links sit in the bar itself (styx.css, .styx-nav). */
const WIDE = "(min-width: 900px)";

function StyxHeader({ overlay = false }: { overlay?: boolean }) {
  const t = useT();
  const pathname = usePathname();
  const [resting, setResting] = useState(false);
  const [open, setOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!overlay) return;
    let frame = 0;
    const read = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setResting(window.scrollY < REST_UNTIL));
    };
    read();
    window.addEventListener("scroll", read, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", read);
    };
  }, [overlay]);

  // A route change closes the menu (a link inside it was followed).
  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  // While open: Escape closes it and gives focus back to the button, and a
  // window grown to the wide layout closes it (the links are in the bar again).
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      toggleRef.current?.focus();
    };
    const wide = typeof window.matchMedia === "function" ? window.matchMedia(WIDE) : null;
    const onWide = () => {
      if (wide?.matches) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    wide?.addEventListener?.("change", onWide);
    return () => {
      window.removeEventListener("keydown", onKey);
      wide?.removeEventListener?.("change", onWide);
    };
  }, [open]);

  const toggle = useCallback(() => setOpen((value) => !value), []);
  const close = useCallback(() => setOpen(false), []);

  return (
    <header
      className="styx-header"
      data-rest={overlay && resting && !open ? "true" : undefined}
      data-menu={open ? "open" : undefined}
    >
      <div className="styx-container styx-header-inner">
        <a href="/" className="styx-wordmark" aria-label="Styx Protocol, home">
          <span className="styx-wordmark-name">Styx</span>
          <span className="styx-wordmark-suffix">Protocol</span>
        </a>

        <button
          ref={toggleRef}
          type="button"
          className="styx-nav-toggle"
          aria-expanded={open}
          aria-controls="styx-nav"
          onClick={toggle}
        >
          <span className="styx-nav-toggle-mark" aria-hidden="true" />
          {open ? t("nav.close") : t("nav.menu")}
        </button>

        <nav
          id="styx-nav"
          className="styx-nav"
          aria-label="Sections"
          data-open={open ? "true" : "false"}
        >
          {LINKS.map((l) => {
            const active =
              pathname === l.href || (l.href !== "/" && !!pathname?.startsWith(l.href));
            return (
              <a
                key={l.href}
                href={l.href}
                className={`styx-nav-link${l.gleam ? " styx-gleam-strong" : ""}`}
                data-active={active ? "true" : undefined}
                aria-current={active ? "page" : undefined}
                onClick={close}
              >
                {t(l.i18nKey)}
              </a>
            );
          })}
        </nav>

        <div className="styx-header-right">
          {/* The only route to /explorer, exactly as on the old bar. */}
          <a href="/explorer" title={t("nav.explorer")} className="styx-chip styx-header-live">
            <span className="styx-dot" aria-hidden="true" />
            {t("nav.live")}
          </a>
          {/* No language switcher. The site ships English and French and picks
              by country (FR, CA, CH get French), so there is nothing to choose.
              See i18n/index.tsx and middleware.ts. */}
          <a href="/app" className="styx-btn styx-header-cta">
            {t("nav.tryNow")}
          </a>
        </div>
      </div>
    </header>
  );
}

export default memo(StyxHeader);
