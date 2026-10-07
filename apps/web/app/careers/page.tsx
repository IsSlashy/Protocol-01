"use client";

/**
 * Careers, in the veil's language (2026-09-30).
 *
 * The content masthead (paper, the words first, as the interior pages of
 * Spizz's front end open) carries
 * the open role, the title and the pitch; the role itself sits on an ink band
 * between two stepped edges, as the one block of the page a candidate reads
 * twice; the fit, the application and the closing line follow on paper.
 *
 * Presentation only, and everything load-bearing is kept: the Google
 * JobPosting JSON-LD (same object, same dangerouslySetInnerHTML mechanism,
 * still the first thing rendered), both application channels, the
 * `#bd-cofounder` deep-link anchor that external job boards and DMs point at,
 * the `#apply` anchor of the masthead's primary link, and `useT()` with the
 * same i18n keys, which is the only reason this file is a client component.
 *
 * Every dictionary sentence the page rendered is rendered again. The copy
 * corrected on 2026-09-30 is in i18n/{en,fr}.ts: the mobile app and the
 * extension are paused (README.md), the audit status is "not externally
 * audited", and careers.context.p2 names the v1 trust point (this deployment
 * derives the older note it hands out).
 */

import type { CSSProperties } from "react";
import { Briefcase, Clock, Mail, MapPin, MessageCircle, PieChart, Zap } from "lucide-react";
import { useT } from "@/i18n";
import StyxShell from "../_styx/StyxShell";
import { statusKey } from "../_content/status";
import Reveal from "../_styx/Reveal";
import ContentMast from "../_content/ContentMast";
import { ChapterHead, InkBand } from "../_content/Chapter";
import "./careers.css";

// Single source of truth for the application channels. The founder chose the
// direct personal address over careers@ so applications land in a mailbox that
// is known to work, and the public Discord as the second channel.
const APPLY_EMAIL = "amirramy.chatbi@gmail.com";
const APPLY_DISCORD = "https://discord.gg/EfqnVmb2dV";

// Internal target of the masthead's primary link, and the id of section 04. A
// new anchor, not a replacement: `#bd-cofounder` is the one external job boards
// and DMs point at, and it still marks the role.
const APPLY_ANCHOR = "apply";

const MISSION_KEYS = ["m1", "m2", "m3", "m4", "m5", "m6"] as const;
const PROFILE_KEYS = ["p1", "p2", "p3", "p4", "p5", "p6"] as const;
const NOT_KEYS = ["n1", "n2", "n3"] as const;
const OFFER_KEYS = ["o1", "o2", "o3"] as const;
const CONTEXT_KEYS = ["p1", "p2", "p3"] as const;

/**
 * Google JobPosting structured data. `datePosted` is a literal, not `new Date()`:
 * a moving date would tell crawlers the posting is re-published on every render,
 * and Google demotes listings whose date keeps sliding.
 *
 * `sameAs` and `logo` carry the frozen "protocol-01" literal and are the real
 * production domain: they stay exactly as they are.
 */
const JOB_LD = {
  "@context": "https://schema.org",
  "@type": "JobPosting",
  title: "Co-founder, Business Development",
  description:
    "Co-founder role owning the entire commercial surface of Styx Protocol, a privacy layer for Solana running on devnet and not externally audited: merchants on the payment SDK, ecosystem partnerships, narrative, and the fundraising track. Compensation is equity.",
  datePosted: "2026-08-06",
  employmentType: ["FULL_TIME", "PART_TIME"],
  hiringOrganization: {
    "@type": "Organization",
    name: "Styx Protocol",
    sameAs: "https://protocol-01.dev",
    logo: "https://protocol-01.dev/icon.png",
  },
  jobLocationType: "TELECOMMUTE",
  applicantLocationRequirements: { "@type": "Country", name: "Europe" },
  directApply: false,
};

/** Every lucide icon here sits in a flex line: it must not give up its width. */
const ICON_FIXED: CSSProperties = { flex: "none" };

export default function CareersPage() {
  const t = useT();

  // The dictionary supplies values without labels: the icon carries the meaning.
  const meta = [
    { icon: <MapPin size={12} style={ICON_FIXED} aria-hidden />, value: t("careers.role.location") },
    { icon: <Clock size={12} style={ICON_FIXED} aria-hidden />, value: t("careers.role.commitment") },
    { icon: <PieChart size={12} style={ICON_FIXED} aria-hidden />, value: t("careers.role.comp") },
    { icon: <Zap size={12} style={ICON_FIXED} aria-hidden />, value: t("careers.role.start") },
  ];

  // heroTitle carries a literal "\n" in every locale. Line one states the fact,
  // line two is the thesis of the page and takes the single gleam this page
  // spends. If a locale ever loses the newline, the title still renders whole.
  const heroTitle = t("careers.heroTitle");
  const breakAt = heroTitle.indexOf("\n");
  const heroLead = breakAt === -1 ? heroTitle : heroTitle.slice(0, breakAt);
  const heroTail = breakAt === -1 ? null : heroTitle.slice(breakAt + 1);

  // One mailto on the page, in the apply section, labelled with the address it opens.
  const applyHref = `mailto:${APPLY_EMAIL}?subject=${encodeURIComponent(
    "Co-founder BD application",
  )}`;

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(JOB_LD) }}
      />

      <StyxShell>
        <ContentMast
          waves="corner"
          overline={<>Styx Protocol &middot; {t("careers.badge")}</>}
          before={
            <p className="cx-careers-open">
              <span className="styx-chip">
                <span className="styx-dot" aria-hidden="true" />
                {t("careers.openCount")}
              </span>
            </p>
          }
          title={
            <>
              {heroLead}
              {heroTail ? (
                <span className="styx-gleam-strong" style={{ display: "block" }}>
                  {heroTail}
                </span>
              ) : null}
            </>
          }
          titleClassName="cx-careers-title"
          lede={t("careers.heroDesc")}
          actions={
            <>
              {/* `careers.role.applyTitle` is the heading of section 04, so this
                  goes to that section; the address is the label of the mailto
                  itself, down there. */}
              <a className="styx-btn" href={`#${APPLY_ANCHOR}`}>
                {t("careers.role.applyTitle")}
              </a>
              <a
                className="styx-btn-ghost"
                href={APPLY_DISCORD}
                target="_blank"
                rel="noopener noreferrer"
              >
                <MessageCircle size={13} style={ICON_FIXED} aria-hidden />
                {t("careers.role.applyDiscordLabel")}
              </a>
            </>
          }
          note={
            <span className="cx-status">
              <span className="cx-status-tag">{t(statusKey("tag"))}</span>
              {t(statusKey("body"))}
            </span>
          }
          wideAside
        />

        {/* ── 01 · Where we stand ──────────────────────────────────────── */}
        <section className="styx-section cx-open">
          <div className="styx-container styx-section-grid">
            <ChapterHead n="01" label={t("careers.context.badge")} title={t("careers.context.title")} />
            <Reveal className="styx-prose styx-reveal cx-careers-context">
              {CONTEXT_KEYS.map((k) => (
                <p key={k}>{t(`careers.context.${k}`)}</p>
              ))}
            </Reveal>
          </div>
        </section>

        {/* ── 02 · The role, on ink ─────────────────────────────────────────
            id="bd-cofounder" is the external deep link. `.styx [id]` reserves
            the scroll margin under the fixed bar. */}
        <InkBand id="bd-cofounder" seed={21}>
          <div className="styx-container styx-section-grid">
            <ChapterHead n="02" label={t("careers.rolesTitle")} title={t("careers.role.title")} />
            <div className="cx-careers-role">
              <div className="cx-careers-role-head">
                <span className="styx-chip">
                  <Briefcase size={11} style={ICON_FIXED} aria-hidden />
                  {t("careers.role.tag")}
                </span>
                <ul className="cx-list cx-careers-meta">
                  {meta.map((m) => (
                    <li key={m.value}>
                      {m.icon}
                      <span>{m.value}</span>
                    </li>
                  ))}
                </ul>
              </div>
              <p className="styx-statement cx-careers-summary">{t("careers.role.summary")}</p>
              <h3 className="styx-h3 cx-careers-subhead">{t("careers.role.missionTitle")}</h3>
              <ol className="styx-steps cx-careers-steps">
                {MISSION_KEYS.map((k, i) => (
                  <li className="styx-step" key={k}>
                    <span className="styx-step-index">{String(i + 1).padStart(2, "0")}</span>
                    <p className="styx-step-body">{t(`careers.role.mission.${k}`)}</p>
                  </li>
                ))}
              </ol>
            </div>
          </div>
        </InkBand>

        {/* ── 03 · Fit ─────────────────────────────────────────────────── */}
        <section className="styx-section cx-open">
          <div className="styx-container">
            <div className="cx-split">
              <Reveal className="styx-reveal">
                <ChapterHead n="03" label={t("careers.role.profileTitle")} />
                <ul className="styx-points cx-careers-points">
                  {PROFILE_KEYS.map((k) => (
                    <li key={k}>{t(`careers.role.profile.${k}`)}</li>
                  ))}
                </ul>
              </Reveal>
              <Reveal className="styx-reveal" delay={80}>
                <ChapterHead n="04" label={t("careers.role.offerTitle")} />
                <ul className="styx-points cx-careers-points">
                  {OFFER_KEYS.map((k) => (
                    <li key={k}>{t(`careers.role.offer.${k}`)}</li>
                  ))}
                </ul>
              </Reveal>
            </div>

            {/* The one amber block of the page: no funding yet, so no salary
                yet, is the admission a candidate must not miss. Hollow marks:
                what the role concedes. */}
            <Reveal className="styx-admission styx-reveal cx-careers-not" delay={160}>
              <p className="styx-admission-title">{t("careers.role.notTitle")}</p>
              <ul className="styx-points">
                {NOT_KEYS.map((k) => (
                  <li key={k} data-mark="hollow" className="styx-admission-body">
                    {t(`careers.role.not.${k}`)}
                  </li>
                ))}
              </ul>
            </Reveal>
          </div>
        </section>

        {/* ── 05 · Apply ─────────────────────────────────────────────────
            id={APPLY_ANCHOR} is the masthead link's target. */}
        <section id={APPLY_ANCHOR} className="styx-section">
          <div className="styx-container styx-section-grid">
            <ChapterHead n="05" label={t("careers.applyIndex")} title={t("careers.role.applyTitle")} />
            <div className="cx-careers-apply">
              <p className="styx-lede">{t("careers.role.applyDesc")}</p>
              <div className="styx-btn-row">
                <a className="styx-btn cx-careers-mail" href={applyHref}>
                  <Mail size={14} style={ICON_FIXED} aria-hidden />
                  {/* An address has no spaces, so it may break mid-token on a
                      narrow phone rather than push out of the column. */}
                  <span className="cx-careers-address">{APPLY_EMAIL}</span>
                </a>
                <a
                  className="styx-btn-ghost"
                  href={APPLY_DISCORD}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <MessageCircle size={14} style={ICON_FIXED} aria-hidden />
                  {t("careers.role.applyDiscordLabel")}
                </a>
              </div>
              <p className="styx-note">{t("careers.role.applyNote")}</p>
            </div>
          </div>
        </section>

        {/* ── Nothing here fits ──────────────────────────────────────────── */}
        <section className="styx-section">
          <div className="styx-container-narrow styx-center">
            <h2 className="styx-h3">{t("careers.noOtherTitle")}</h2>
            <p className="styx-lede" style={{ marginInline: "auto" }}>
              {t("careers.noOtherDesc")}
            </p>
          </div>
        </section>
      </StyxShell>
    </>
  );
}
