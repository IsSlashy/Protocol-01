"use client";

import { useT } from "@/i18n";
import Reveal from "../_styx/Reveal";
import { ChapterHead, Fact, Facts, InkBand } from "../_content/Chapter";
import WaitlistExits from "./WaitlistExits";

/**
 * The three evidence bands of /waitlist: the mechanism (paper), the record
 * (ink, between two stepped edges), the project (paper).
 *
 * WHY THIS IS A CLIENT COMPONENT and not part of page.tsx. t() is a context hook
 * and page.tsx has to stay a server component so it can export metadata. Every
 * sentence a reader can read comes from the dictionary. The literals left in
 * this file are the ones that are the same in every language: file paths, route
 * paths, constant names from the source, field names from the WaitlistRecord
 * interface, the enum values those fields accept, and the cron expression. They
 * are the evidence, set in the mono voice.
 *
 * Copy rule for this page: nothing here that a reader cannot check. Every claim
 * in bands 01 and 02 is a line in app/api/waitlist/*, lib/waitlist/store.ts or
 * lib/waitlist/validate.ts, the cron line is the one in the repo root
 * vercel.json, and band 03 says what is missing rather than waiting to be asked.
 *
 * Verified on 2026-08-11 against the source, since every one of these is a
 * number a reader can hold us to:
 *   - RESEND_INTERVAL_MS = 10 min, MAX_RESENDS = 5   app/api/waitlist/route.ts:25
 *   - reminder delay 24h, REMIND_WINDOW_DAYS = 7     remind/route.ts:35, :39
 *   - PURGE_DAYS = 30                                remind/route.ts:36
 *   - cron "0 10 * * *" on /api/waitlist/remind      ../../../vercel.json:9
 *   - rate limit 20 per IP per UTC hour, hash kept
 *     3600s, raw IP never stored                     lib/waitlist/store.ts:334
 *   - twelve fields in WaitlistRecord                lib/waitlist/store.ts:29
 */

const STEPS: { title: string; body: string; evidence: string }[] = [
  {
    title: "waitlist.step1Title",
    body: "waitlist.step1Body",
    evidence: "app/api/waitlist/route.ts · MAX_RESENDS = 5",
  },
  {
    title: "waitlist.step2Title",
    body: "waitlist.step2Body",
    evidence: "app/api/waitlist/confirm/route.ts · /waitlist/confirmed · /waitlist/invalid",
  },
  {
    title: "waitlist.step3Title",
    body: "waitlist.step3Body",
    evidence: "app/api/waitlist/remind/route.ts · cron 0 10 * * *",
  },
  {
    title: "waitlist.step4Title",
    body: "waitlist.step4Body",
    evidence: "app/api/waitlist/unsubscribe/route.ts · /waitlist/removed",
  },
  {
    title: "waitlist.step5Title",
    body: "waitlist.step5Body",
    evidence: "app/api/waitlist/remind/route.ts · PURGE_DAYS = 30",
  },
];

/**
 * Row keys are the field names of the WaitlistRecord interface at
 * lib/waitlist/store.ts:29, and the values are the literals the code accepts,
 * so the panel can be diffed against the type. The three sending and
 * confirming stamps share the `timestamps` row, which is what makes the count
 * twelve. The last row is not a field at all, which is the whole point of it.
 */
const RECORD: { key: string; value?: string; valueKey?: string; redacted?: boolean }[] = [
  { key: "email", valueKey: "waitlist.rowEmail" },
  { key: "status", value: "pending · confirmed" },
  { key: "tokenHash", value: "sha256(token)" },
  { key: "interest", value: "mobile · extension · sdk" },
  { key: "locale", value: "en · fr" },
  { key: "source", value: "waitlist-page · ?src=" },
  { key: "country", value: "ISO 3166-1 alpha-2" },
  { key: "timestamps", value: "createdAt · lastSentAt · confirmedAt" },
  { key: "remindedAt", valueKey: "waitlist.rowReminded" },
  { key: "resendCount", valueKey: "waitlist.rowResends" },
  { key: "ip", valueKey: "waitlist.rowIp", redacted: true },
];

export default function WaitlistBands() {
  const t = useT();

  return (
    <>
      {/* ── 01 · What happens after you submit ─────────────────────────── */}
      <section className="styx-section cx-open">
        <div className="styx-container styx-section-grid">
          <ChapterHead n="01" label={t("waitlist.mechIndex")} title={t("waitlist.mechTitle")} />
          <div>
            <p className="styx-lede">{t("waitlist.mechLede")}</p>
            {/* Each step carries one mono line naming the file that implements
                it, so the sentence above it can stay a sentence in both locales
                and the path stays in the evidence voice. */}
            <ol className="styx-steps cx-waitlist-steps">
              {STEPS.map((step, i) => (
                <Reveal key={step.title} as="li" className="styx-step styx-reveal" delay={i * 80}>
                  <span className="styx-step-index">{String(i + 1).padStart(2, "0")}</span>
                  <div>
                    <h3 className="styx-h3">{t(step.title)}</h3>
                    <p className="styx-step-body">{t(step.body)}</p>
                    <p className="styx-mono cx-waitlist-evidence">{step.evidence}</p>
                  </div>
                </Reveal>
              ))}
            </ol>
          </div>
        </div>
      </section>

      {/* ── 02 · What is stored, on ink ────────────────────────────────── */}
      <InkBand seed={31}>
        <div className="styx-container styx-section-grid">
          <ChapterHead n="02" label={t("waitlist.recordIndex")} title={t("waitlist.recordTitle")} />
          <div className="styx-stack-lg">
            <p className="styx-lede">{t("waitlist.recordLede")}</p>

            <Reveal className="styx-code-panel styx-reveal cx-waitlist-record">
              <div className="styx-code-head">
                <span>WaitlistRecord</span>
                <span>lib/waitlist/store.ts</span>
              </div>
              <div className="cx-waitlist-record-body">
                <p className="styx-h3">{t("waitlist.recordPanelTitle")}</p>
                {RECORD.map((row) => (
                  <div className="styx-row" key={row.key}>
                    <span className="styx-row-key">{row.key}</span>
                    <span className="styx-row-leader" />
                    <span className={`styx-row-value${row.redacted ? " styx-redacted" : ""}`}>
                      {row.valueKey ? t(row.valueKey) : row.value}
                    </span>
                  </div>
                ))}
              </div>
            </Reveal>

            <div className="styx-prose">
              <p>
                <strong>{t("waitlist.tokenNoteTitle")}</strong> {t("waitlist.tokenNoteBody")}
              </p>
              <p>
                <strong>{t("waitlist.ipNoteTitle")}</strong> {t("waitlist.ipNoteBody")}
              </p>
              <p>
                <strong>{t("waitlist.localeNoteTitle")}</strong> {t("waitlist.localeNoteBody")}
              </p>
              {/* The whole sentence is the link, rather than a fragment of it
                  glued to an anchor: the word order around "privacy page"
                  differs per locale and gluing fragments breaks French. */}
              <p>
                <a className="styx-link" href="/privacy">
                  {t("waitlist.privacyLink")}
                </a>
              </p>
            </div>
          </div>
        </div>
      </InkBand>

      {/* ── 03 · What you are joining ──────────────────────────────────── */}
      <section className="styx-section cx-open">
        <div className="styx-container styx-section-grid">
          <ChapterHead n="03" label={t("waitlist.projectIndex")} title={t("waitlist.projectTitle")} />
          <div className="styx-stack-lg">
            {/* Four facts in the section's right column: two by two, so the
                fourth never sits alone on a row of its own. */}
            <Facts size="text" className="cx-waitlist-facts">
              <Fact
                label={t("waitlist.cardProofLabel")}
                value={t("waitlist.cardProofValue")}
                note={t("waitlist.cardProofNote")}
              />
              {/* Notation, not copy: identical in both locales. The KEM's name
                  is one token: it wraps before it, never at its hyphens. */}
              <Fact
                label={t("waitlist.cardKemLabel")}
                value={
                  <>
                    X25519 + <span className="cx-nowrap">ML-KEM-768</span>
                  </>
                }
                note={t("waitlist.cardKemNote")}
              />
              {/* The network's name, not a word. */}
              <Fact
                label={t("waitlist.cardStatusLabel")}
                value="Devnet"
                note={t("waitlist.cardStatusNote")}
              />
              <Fact
                label={t("waitlist.cardAuditLabel")}
                value={t("waitlist.cardAuditValue")}
                note={t("waitlist.cardAuditNote")}
              />
            </Facts>

            <div className="styx-prose">
              <p>{t("waitlist.projectNoteSignatures")}</p>
              <p>{t("waitlist.projectNoteInterest")}</p>
              {/* Same rule as the privacy link above: the sentence is the link. */}
              <p>
                <a className="styx-link" href="/roadmap">
                  {t("waitlist.roadmapLink")}
                </a>
              </p>
            </div>

            {/* The page's single amber element. */}
            <div className="styx-admission">
              <p className="styx-admission-title">{t("waitlist.admissionTitle")}</p>
              <p className="styx-admission-body">{t("waitlist.admissionBody")}</p>
            </div>

            <WaitlistExits />
          </div>
        </div>
      </section>
    </>
  );
}
