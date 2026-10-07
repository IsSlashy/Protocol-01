"use client";

import { useT } from "@/i18n";
import { isStyxV2 } from "@/lib/pay-v2/switch";
import StyxShell from "../_styx/StyxShell";
import { statusKey } from "../_content/status";
import Reveal from "../_styx/Reveal";
import ContentMast from "../_content/ContentMast";
import { ChapterHead, Fact, Facts, InkBand } from "../_content/Chapter";
import "./founder.css";

/**
 * /founder, the destination of the gleaming FOUNDER word in the nav.
 *
 * In the veil's language (2026-09-30): the content masthead (paper, the words
 * first, as the interior pages of Spizz's front end open) carries the pixel
 * portrait, the name and the
 * bio; the figures sit on an ink band between two stepped edges, each with the
 * source it is read from; the mission, the journey and the scope follow on the
 * page's paper.
 *
 * Behaviour kept: `useT()` for every sentence (French is whole), PROJECT_START
 * and daysSinceStart, the six stat keys, the three external links with their
 * href, target and rel, the portrait's src and alt, the timeline entries in
 * order (the 2026 Spout Finance entry included).
 *
 * The waitlist call to action used to point at /#download, an anchor no page
 * has had since the home page became the app; it points at /waitlist, where the
 * form is.
 *
 * COPY:
 *  - founder.mission2 stays unrendered. It claimed privacy that "does not
 *    depend on anyone keeping a promise", set against "relayers that see your
 *    data". v1 does depend on this deployment: in the older-note exchange it
 *    derives the note it hands you, knows which one it is and can spend it
 *    until you do. Restoring the paragraph needs a founder decision on the
 *    sentence, not a page edit.
 *  - The scope cards are dictionary keys now (they were English literals under
 *    a French page), and they no longer list the WOTS+ and hash-timelock
 *    vaults as built: that program was closed on devnet on 2026-09-13
 *    (docs/HISTORY.md). A filled square is what runs; a hollow one is what is
 *    paused, closed, or conceded.
 *
 * The page's one gleam is the word "Slashy" in the masthead.
 */

const timeline = [
  { year: "2007", key: "origin" },
  { year: "2019", key: "coding" },
  { year: "2022", key: "ecommerce" },
  { year: "2023", key: "bachelor" },
  { year: "2023-24", key: "captnboat" },
  { year: "2025", key: "master" },
  { year: "2025", key: "freelance" },
  { year: "2026", key: "protocol01" },
  { year: "2026", key: "spout" },
];

// Project start: January 18, 2026
const PROJECT_START = new Date('2026-01-18');
const daysSinceStart = () => Math.floor((Date.now() - PROJECT_START.getTime()) / 86_400_000);

/**
 * Same six keys, same order. Each figure names where a stranger can check it:
 * the programs were read on devnet with getMultipleAccounts at slot
 * 505,697,136 on 2026-09-29 (all four executable, their program data present);
 * the circuits are the eight v1 AIRs under stark/src/air (README.md,
 * Architecture); the apps and their status are the README's. The source lines
 * are paths and dates, which read the same in both locales; the notes are keys.
 */
const V2 = isStyxV2();
const stats: { value: string; labelKey: string; noteKey?: string; source?: string }[] = [
  { value: "7+", labelKey: "yearsCode", source: "2019 →" },
  // v2 switch on: the verifier v2 joined the four on 2026-10-04; the five read executable on devnet with
  // getMultipleAccounts at slot 508,483,072 on 2026-10-07 (docs essentials). The v2 payment circuit is the one AIR
  // of v2/vjs (CIRCUIT_VJS), beside the eight of stark/src/air.
  V2
    ? { value: "5", labelKey: "programs", noteKey: "v2programs", source: "devnet · getMultipleAccounts · slot 508,483,072 · 2026-10-07" }
    : {
        value: "4",
        labelKey: "programs",
        noteKey: "programs",
        source: "devnet · getMultipleAccounts · slot 505,697,136 · 2026-09-29",
      },
  V2
    ? { value: "9", labelKey: "circuits", noteKey: "v2circuits", source: "stark/src/air · v2/vjs" }
    : { value: "8", labelKey: "circuits", source: "stark/src/air" },
  { value: String(daysSinceStart()), labelKey: "days", source: "2026-01-18 →" },
  { value: "1", labelKey: "dev" },
  { value: "3", labelKey: "apps", noteKey: "apps", source: "README.md" },
];

/**
 * The four scope cards, each a list of dictionary keys with its mark: filled
 * for what runs, hollow for what is paused, closed or conceded.
 */
const built: { titleKey: string; items: { key: string; hollow?: boolean }[] }[] = [
  {
    titleKey: "onchain",
    items: [
      { key: "onchain1" },
      { key: "onchain2" },
      { key: "onchain3" },
      { key: "onchain4", hollow: true },
    ],
  },
  {
    titleKey: "clients",
    items: [
      { key: "clients1" },
      { key: "clients2" },
      { key: "clients3", hollow: true },
      { key: "clients4", hollow: true },
    ],
  },
  {
    titleKey: "privacy",
    items: [
      { key: "privacy1" },
      { key: "privacy2" },
      { key: "privacy3", hollow: true },
      { key: "privacy4", hollow: true },
    ],
  },
  {
    titleKey: "quantum",
    items: [
      { key: "quantum1" },
      { key: "quantum2", hollow: true },
      { key: "quantum3", hollow: true },
      { key: "quantum4", hollow: true },
    ],
  },
];

/**
 * The dictionaries put real line breaks inside founder.bio and
 * founder.mission1/3, so the string is split and each line becomes a
 * paragraph. Never rewrite the strings to avoid this.
 */
function lines(value: string): string[] {
  return value.split("\n").filter((line) => line.trim().length > 0);
}

/**
 * Drops the one sentence that enumerates the build.
 *
 * founder.bio and founder.timeline.protocol01.desc each carry an inventory
 * sentence ("4 programs live on devnet, 8 STARK circuits, 3 client apps, and
 * 11 SDKs on npm"). The figures card beside them states the same counts with
 * their sources and the status of each app, so the sentence is withheld rather
 * than repeated without them.
 *
 * The marker is "STARK": in English and in French that word appears in the
 * inventory sentence and in no other sentence of founder.bio or of any
 * founder.timeline entry, which is what makes a locale-independent match
 * possible. Sentences are joined back with ". ", so only the separator is
 * rebuilt and the surviving text is verbatim dictionary copy.
 */
const BUILD_INVENTORY_MARKER = "STARK";

function dropBuildInventory(text: string): string {
  return text
    .split(". ")
    .filter((sentence) => !sentence.includes(BUILD_INVENTORY_MARKER))
    .join(". ");
}

const LINK_ICON_SIZE = 15;

export default function FounderPage() {
  const t = useT();
  const bio = lines(t('founder.bio'))
    .map(dropBuildInventory)
    .filter((line) => line.trim().length > 0);
  const mission1 = lines(t('founder.mission1'));
  const mission3 = lines(t('founder.mission3'));

  return (
    <StyxShell>
      <ContentMast
        waves="corner"
        overline={<>Styx Protocol &middot; {t('founder.pageLabel')}</>}
        before={
          <div className="cx-founder-id">
            {/* The pixel portrait on the veil's paper, framed by a hairline. */}
            <span className="cx-founder-portrait">
              <img src="/images/founder-slashy.png" alt="Slashy" width={128} height={128} />
            </span>
            <span className="styx-chip">
              <span className="styx-dot" aria-hidden="true" />
              1 {t('founder.stats.dev')}
            </span>
          </div>
        }
        title={<span className="styx-gleam-strong">Slashy</span>}
        sub={t('founder.role')}
        body={
          <div className="cx-founder-bio">
            {bio.map((line, i) => (
              <p key={`bio-${i}`}>{line}</p>
            ))}
          </div>
        }
        actions={
          <>
            <a
              href="https://github.com/IsSlashy"
              target="_blank"
              rel="noopener noreferrer"
              className="styx-btn-ghost"
            >
              <svg viewBox="0 0 24 24" fill="currentColor" width={LINK_ICON_SIZE} height={LINK_ICON_SIZE} aria-hidden="true" className="cx-icon"><path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z"/></svg>
              GitHub
            </a>
            <a
              href="https://x.com/Slashy_fx"
              target="_blank"
              rel="noopener noreferrer"
              className="styx-btn-ghost"
            >
              <svg viewBox="0 0 24 24" fill="currentColor" width={LINK_ICON_SIZE} height={LINK_ICON_SIZE} aria-hidden="true" className="cx-icon"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>
              @Slashy_fx
            </a>
            {/* Same site, original domain: the URL is frozen DNS and Vercel
                configuration, so it stays verbatim. The label is the one
                dictionary key that holds the word "Website". */}
            <a
              href="https://protocol-01.dev"
              target="_blank"
              rel="noopener noreferrer"
              className="styx-btn-ghost"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width={LINK_ICON_SIZE} height={LINK_ICON_SIZE} aria-hidden="true" className="cx-icon"><circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 014 10 15.3 15.3 0 01-4 10 15.3 15.3 0 01-4-10 15.3 15.3 0 014-10z"/></svg>
              {t('sdkDemo.formWebsite')}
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

      {/* ── The figures, on ink ─────────────────────────────────────────── */}
      <InkBand seed={11} label={t('founder.figuresIndex')}>
        <div className="styx-container">
          <p className="styx-eyebrow">
            <span>00</span>
            <span>{t('founder.figuresIndex')}</span>
          </p>
          <div style={{ marginTop: "clamp(1.75rem, 4vw, 2.75rem)" }}>
            <Facts>
              {stats.map((s) => (
                <Fact
                  key={s.labelKey}
                  label={t(`founder.stats.${s.labelKey}`)}
                  value={s.value}
                  note={s.noteKey ? t(s.noteKey.startsWith("v2") ? `v2site.founder.${s.noteKey}` : `founder.statsNote.${s.noteKey}`) : undefined}
                  source={s.source}
                />
              ))}
            </Facts>
          </div>
        </div>
      </InkBand>

      {/* ── 01 · Mission ─────────────────────────────────────────────────── */}
      <section className="styx-section cx-open">
        <div className="styx-container styx-section-grid">
          <ChapterHead n="01" label={t('founder.missionBadge')} title={t('founder.missionTitle')} />
          <Reveal className="styx-reveal cx-founder-mission">
            {mission1[0] ? <p className="styx-statement">{mission1[0]}</p> : null}
            <div className="styx-prose">
              {mission1.slice(1).map((line, i) => (
                <p key={`m1-${i}`}>{line}</p>
              ))}
              {/* founder.mission2 is deliberately not rendered. See the note
                  at the top of this file. */}
            </div>
            <ul className="styx-points cx-founder-aims">
              {mission3.map((line, i) => (
                <li key={`m3-${i}`}>{line}</li>
              ))}
            </ul>
          </Reveal>
        </div>
      </section>

      {/* ── 02 · Journey ─────────────────────────────────────────────────── */}
      <section className="styx-section">
        <div className="styx-container styx-section-grid">
          <ChapterHead n="02" label={t('founder.journeyBadge')} title={t('founder.journeyTitle')} />
          <ol className="cx-log">
            {timeline.map((item, i) => (
              <Reveal key={item.key} as="li" className="cx-log-entry styx-reveal" delay={i * 50}>
                <div className="cx-log-when">
                  <strong>{item.year}</strong>
                </div>
                <div>
                  <h3 className="cx-log-title">{t(`founder.timeline.${item.key}.title`)}</h3>
                  <p className="styx-step-body">
                    {dropBuildInventory(t(`founder.timeline.${item.key}.desc`))}
                  </p>
                </div>
              </Reveal>
            ))}
          </ol>
        </div>
      </section>

      {/* ── 03 · Scope ───────────────────────────────────────────────────── */}
      <section className="styx-section">
        <div className="styx-container styx-section-grid">
          <ChapterHead
            n="03"
            label={t('founder.builtBadge')}
            title={t('founder.builtTitle')}
            note={t('founder.builtKey')}
          />
          {/* The Reveal wraps the GRID, not the cards: .styx-grid is a hairline
              bed of the rule colour, and hiding the cards alone would paint it
              as one grey slab until the observer fires. */}
          <Reveal className="styx-grid styx-grid-2 styx-reveal">
            {built.map((card) => (
              <div key={card.titleKey} className="styx-card">
                <h3 className="styx-h3">{t(`founder.built.${card.titleKey}`)}</h3>
                <ul className="styx-points">
                  {card.items.map((item) => (
                    <li key={item.key} data-mark={item.hollow ? "hollow" : undefined}>
                      {t(`founder.builtItems.${item.key}`)}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </Reveal>
        </div>
      </section>

      {/* ── The invitation ───────────────────────────────────────────────── */}
      <section className="styx-section">
        <div className="styx-container-narrow styx-center">
          <h2 className="styx-h2">{t('founder.cta')}</h2>
          <div
            className="styx-btn-row"
            style={{ justifyContent: "center", marginTop: "2.25rem" }}
          >
            <a
              className="styx-btn"
              href="https://x.com/Slashy_fx"
              target="_blank"
              rel="noopener noreferrer"
            >
              {t('founder.ctaTwitter')}
            </a>
            {/* WAITLIST MODE: the waitlist CTA instead of founder.ctaDownload ("Try the App"), restore at public launch. */}
            <a className="styx-btn-ghost" href="/waitlist">
              {t('waitlist.heroCta')}
            </a>
          </div>
        </div>
      </section>
    </StyxShell>
  );
}
