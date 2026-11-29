"use client";

import { memo, useCallback, useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { useLocale, useT, type Locale } from "@/i18n";
import { isStyxV2 } from "@/lib/pay-v2/switch";

/**
 * StyxHeader: the shared navigation bar, Spizz's minimal header (styx-fe,
 * src/site/SiteHeader.tsx), on every page since 2026-09-30.
 *
 * Full bleed, in mono: the wordmark STYX in spaced capitals at the left; at
 * the right Docs, Roadmap and Explorer, the language switch, and one
 * outlined "Connect" that opens /app (class `styx-btn`, pinned). That is the
 * founder's decision of 2026-09-30: the other destinations the bar used to
 * carry (Careers, Waitlist, Founder, and the white paper, the updates and the
 * extension from the footer) are in the footer and in the phone menu, which
 * lists every destination. Every label is a dictionary key.
 *
 * Below 720 px (Spizz's phone width) the links fold behind a Menu button and
 * drop down under the bar. It is the SAME <nav>, shown or hidden, not a
 * second one: the page keeps exactly one navigation landmark and one copy of
 * each link. The links only the menu lists are in that nav too, marked
 * `data-more` and hidden in the wide bar by styx.css. The language switch is
 * the nav's last item, so it sits before Connect in the wide bar and at the
 * foot of the open menu on a phone. The button sits before the nav in the
 * document, so the links follow it in the tab order; Escape closes the menu
 * and puts focus back on the button, and following a link closes it too.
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
  /** Listed by the phone menu only; the wide bar leaves it to the footer. */
  more?: boolean;
  gleam?: boolean;
}[] = [
  { href: "/docs", i18nKey: "nav.docs" },
  // /sdk-demo left the bar on 2026-10-16 with the v1 SDKs it shows (retired).
  { href: "/roadmap", i18nKey: "nav.roadmap" },
  { href: "/whitepaper", i18nKey: "footer.whitepaper", more: true },
  { href: "/updates", i18nKey: "footer.updates", more: true },
  { href: "/extension", i18nKey: "footer.extensionPaused", more: true },
  { href: "/founder", i18nKey: "founder.pageLabel", more: true, gleam: true },
  { href: "/careers", i18nKey: "nav.careers", more: true },
  { href: "/waitlist", i18nKey: "waitlist.navLabel", more: true },
];

/** The two languages the site ships, each named in its own language by its title. */
const LANGUAGES: { code: Locale; nameKey: string }[] = [
  { code: "en", nameKey: "nav.langEn" },
  { code: "fr", nameKey: "nav.langFr" },
];

/** How far the page may scroll before an overlay bar turns back into paper. */
const REST_UNTIL = 24;
/** The width from which the links sit in the bar itself (styx.css, .styx-nav). */
const WIDE = "(min-width: 720px)";

/**
 * EN / FR, in the bar's mono. The site still picks a language by country the
 * first time (i18n/index.tsx); a choice made here is stored in this browser
 * and wins from then on.
 */
function LanguageSwitch() {
  const { locale, setLocale, t } = useLocale();
  return (
    <div className="styx-lang" role="group" aria-label={t("nav.language")}>
      {LANGUAGES.map(({ code, nameKey }, i) => (
        <span key={code} className="styx-lang-item">
          {i > 0 ? (
            <span className="styx-lang-sep" aria-hidden="true">
              /
            </span>
          ) : null}
          <button
            type="button"
            className="styx-lang-option"
            lang={code}
            title={t(nameKey)}
            aria-pressed={locale === code}
            onClick={() => setLocale(code)}
          >
            {code.toUpperCase()}
          </button>
        </span>
      ))}
    </div>
  );
}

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
      <div className="styx-header-inner styx-header-bar">
        {/* Set in type, "Styx", and spaced into capitals by styx.css. */}
        <a href="/" className="styx-header-mark" aria-label="Styx Protocol, home">
          Styx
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
                data-more={l.more ? "true" : undefined}
                data-active={active ? "true" : undefined}
                aria-current={active ? "page" : undefined}
                onClick={close}
              >
                {t(l.i18nKey)}
              </a>
            );
          })}
          <LanguageSwitch />
        </nav>

        <a href="/app" className="styx-btn styx-header-cta">
          {t(isStyxV2() ? "v2site.envelopes.nav" : "nav.app")}
        </a>
      </div>
    </header>
  );
}

export default memo(StyxHeader);
