"use client";

import { ScanEye } from "lucide-react";
import { useT } from "@/i18n";
import { isStyxV2 } from "@/lib/pay-v2/switch";
import StyxVeilEdge from "./StyxVeilEdge";

/**
 * StyxFooter: the shared footer, in the veil's language (2026-09-29).
 *
 * The page breaks up into ink along an edge of the veil's cells (Spizz's
 * footer edge), and the footer sits on that ink: the protocol in brief, where
 * everything else lives, and the fine print. What is kept, and why:
 *
 *  - the legal row: /privacy, /terms, /licenses;
 *  - **the discreet ScanEye link to /admin/waitlist**. That is the founder's
 *    own way into the waitlist dashboard. It looks like decoration and is not:
 *    drop it and the only entrance to the admin page is typing the URL;
 *  - Discord and X, the two live socials, and no GitHub link: the code has
 *    been private since 2026-10-02;
 *  - no second `<nav>`: the columns are lists under a heading, because the home
 *    page test counts exactly one navigation landmark (the header's).
 *
 * The copy, rewritten on 2026-09-29 from the claims survey of the redesign:
 *  - the brand line names the stealth primitives instead of "post-quantum
 *    stealth addresses" (their keys come from the Ed25519 wallet key);
 *  - the caveat says what devnet means and that no external audit exists
 *    ("Not audited" was wrong in the other direction: an internal audit ran);
 *  - the copyright names its holder, Volta Team, as /LICENSE does;
 *  - the extension is labelled paused, as it is;
 *  - with the v2 switch on, the brand line is the founder's one sentence and
 *    the legal row adds the code's status (private since 2026-10-02, no KYC)
 *    (2026-10-04); off, it is unchanged;
 *  - every heading and label is a dictionary key (2026-09-30: the French
 *    footer still printed PROTOCOL, DEVELOPERS, Devnet app, Careers...).
 */
const SECTIONS: {
  /** An i18n key: the column headings were English in both locales until 2026-09-30. */
  titleKey: string;
  /* Every label is a dictionary key. */
  links: { labelKey: string; href: string }[];
}[] = [
  {
    titleKey: "footer.colProtocol",
    links: [
      { labelKey: "footer.whitepaper", href: "/whitepaper" },
      { labelKey: "footer.devnetApp", href: "/app" },
      { labelKey: "footer.roadmap", href: "/roadmap" },
      { labelKey: "footer.updates", href: "/updates" },
    ],
  },
  {
    titleKey: "footer.colDevelopers",
    links: [
      { labelKey: "footer.documentation", href: "/docs" },
      // /sdk-demo left the footer on 2026-10-16 with the v1 SDKs it shows.
      { labelKey: "footer.extensionPaused", href: "/extension" },
    ],
  },
  {
    titleKey: "footer.colProject",
    links: [
      { labelKey: "footer.founder", href: "/founder" },
      { labelKey: "footer.careers", href: "/careers" },
      { labelKey: "footer.waitlist", href: "/waitlist" },
    ],
  },
];

/** With the v2 switch on, the Protocol column adds the v2 changelog (/changelog, docs essentials 2026-10-07). */
function sections(): typeof SECTIONS {
  if (!isStyxV2()) return SECTIONS;
  return SECTIONS.map((s) =>
    s.titleKey === "footer.colProtocol"
      ? { ...s, links: [...s.links.flatMap(link => link.href === "/app" ? [
        { labelKey: "v2site.envelopes.nav", href: "/app" },
        { labelKey: "v2site.envelopes.walletTitle", href: "/app?wallet=styx" },
      ] : [link]), { labelKey: "v2site.footer.changelog", href: "/changelog" }] }
      : s,
  );
}

/** The two live socials, at the foot of the last column: names, not words, so
    the same in both locales. They open in a new tab. */
const SOCIALS = [
  { label: "Discord", href: "https://discord.gg/EfqnVmb2dV" },
  { label: "X", href: "https://x.com/Styx_PQ" },
];

/** The first year of the copyright notice in /LICENSE ("Copyright (c) 2025-2026 Volta Team"). */
const FIRST_YEAR = 2025;

export default function StyxFooter() {
  const t = useT();
  const year = new Date().getFullYear();

  return (
    <footer className="styx-footer styx-ink">
      <StyxVeilEdge into="ink" />
      <div className="styx-container styx-footer-body">
        <div className="styx-footer-grid">
          <div className="styx-footer-brand">
            <span className="styx-wordmark">
              <span className="styx-wordmark-name">Styx</span>
              <span className="styx-wordmark-suffix">Protocol</span>
            </span>
            <p className="styx-footer-brand-line">{t(isStyxV2() ? "v2.footer.brandLine" : "footer.brandLine")}</p>
          </div>

          {sections().map((section, index) => (
            <div key={section.titleKey}>
              <p className="styx-footer-col-title">{t(section.titleKey)}</p>
              <ul className="styx-footer-links">
                {section.links.map((link) => (
                  <li key={link.href}>
                    <a className="styx-footer-link" href={link.href}>
                      {t(link.labelKey)}
                    </a>
                  </li>
                ))}
                {/* The socials close the last column, as they always have. */}
                {index === SECTIONS.length - 1
                  ? SOCIALS.map((social) => (
                      <li key={social.href}>
                        <a
                          className="styx-footer-link"
                          href={social.href}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {social.label}
                        </a>
                      </li>
                    ))
                  : null}
              </ul>
            </div>
          ))}
        </div>

        <div className="styx-footer-legal">
          <span className="styx-footer-caveat">{t(isStyxV2() ? "v2site.footer.caveat" : "footer.caveat")}</span>
          {/* v2 had a second line here, the code's status ("Code private since 2026-10-02. No KYC."), until
              2026-10-08 (spizz/landing-tweaks). */}
          <span className="styx-footer-fine">
            <a className="styx-footer-link" href="/privacy">
              {t("footer.privacy")}
            </a>
            <a className="styx-footer-link" href="/terms">
              {t("footer.terms")}
            </a>
            <a className="styx-footer-link" href="/licenses">
              {t("footer.licenses")}
            </a>
            <a className="styx-footer-link" href="/security">
              {t("footer.security")}
            </a>
            {/* Founder's entrance to the waitlist dashboard. Quiet on purpose,
                present on purpose. */}
            <a
              href="/admin/waitlist"
              aria-label="Waitlist admin"
              title="Waitlist admin"
              className="styx-footer-link"
              style={{ opacity: 0.45 }}
            >
              <ScanEye size={13} aria-hidden />
            </a>
            <span>
              &copy; {FIRST_YEAR}-{year} Volta Team
            </span>
          </span>
        </div>
      </div>
    </footer>
  );
}
