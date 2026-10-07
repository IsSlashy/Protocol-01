"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { useT } from "@/i18n";
import StyxShell from "../_styx/StyxShell";
import { statusKey } from "../_content/status";
import Reveal from "../_styx/Reveal";
import ContentMast from "../_content/ContentMast";
import { ChapterHead } from "../_content/Chapter";
import "./extension.css";

/**
 * /extension: how the browser extension got installed, and why you cannot
 * install it now. In the veil's language (2026-09-30): the content masthead
 * (paper, the words first, as the interior pages of Spizz's front end open)
 * says the build is paused
 * and warns whoever installed it; the build itself sits on an ink panel; the
 * five steps follow as a record.
 *
 * The 0.5.0 archive itself (public/protocol01-extension-0.5.0.zip) was DELETED
 * on 2026-09-23. It shipped Groth16 artifacts and a STARK worker without
 * circuit 7, which the chain has rejected since 2026-08-04, so it could never
 * be offered again (README.md: the extension is paused; its released build
 * makes proofs the current verifier rejects). A new build ships its own
 * archive; the install steps below name no file.
 *
 * The waitlist link used to point at /#download, an anchor no page has had
 * since the home page became the app; it points at /waitlist, where the form is.
 *
 * TRANSLATION RULE FOR THIS PAGE: every visible string resolves through a key
 * that exists in both en.ts and fr.ts. Borrowed keys: waitlist.extension*
 * (the notice and the warning), sdkDemo.installTitle, notFound.returnHome,
 * contentStatus.* (the devnet line). Its own statement of what the build was
 * for is extensionPage.lede (review of 2026-09-30): hero.desc3 said "Live on
 * devnet" under a heading about a paused beta, and this build is not live.
 *
 * Still deliberately NOT rendered: extensionPage.subtitle ("cross-device
 * recurring subscriptions", a design document, not a shipped path),
 * extensionPage.trust (an absolute security guarantee about code that has had
 * no external audit) and extensionPage.back (the retired site brand).
 *
 * extensionPage.title ("Install Protocol 01") IS rendered, as the heading of
 * section 02: "Protocol 01" there is the artifact's own name (the manifest.json
 * of the 0.5.0 build reads {"name": "Protocol 01"}), the label Chrome prints in
 * the extensions list of anyone who installed it.
 */

/* The version of the last build that was handed out, the one the amber
   warning is about. */
const VERSION = "0.5.0";

/* Inline evidence: a file extension, a browser URL. */
const codeCls = "styx-kbd";

export default function ExtensionPage() {
  const t = useT();

  /* The five steps, verbatim in their translated strings and in their <code>
     literals: chrome://extensions and its three siblings are instructions, not
     copy. The titles carry their own "1 ·" … "5 ·" numbering in every locale,
     which is why the list adds no second numeral column. */
  const steps: { title: string; body: ReactNode }[] = [
    {
      title: t("extensionPage.step1Title"),
      body: (
        <>
          {t("extensionPage.step1a")} <code className={codeCls}>.zip</code>{" "}
          {t("extensionPage.step1b")}
        </>
      ),
    },
    {
      title: t("extensionPage.step2Title"),
      body: (
        <>
          {t("extensionPage.step2a")} <code className={codeCls}>chrome://extensions</code> (Opera:{" "}
          <code className={codeCls}>opera://extensions</code>, Edge:{" "}
          <code className={codeCls}>edge://extensions</code>, Brave:{" "}
          <code className={codeCls}>brave://extensions</code>).
        </>
      ),
    },
    {
      title: t("extensionPage.step3Title"),
      body: (
        <>
          {t("extensionPage.step3a")} <strong>{t("extensionPage.step3mode")}</strong>{" "}
          {t("extensionPage.step3b")}
        </>
      ),
    },
    {
      title: t("extensionPage.step4Title"),
      body: (
        <>
          {t("extensionPage.step4a")} <strong>{t("extensionPage.step4action")}</strong>{" "}
          {t("extensionPage.step4b")}.
        </>
      ),
    },
    {
      title: t("extensionPage.step5Title"),
      body: <>{t("extensionPage.step5")}</>,
    },
  ];

  return (
    <StyxShell>
      <ContentMast
        waves="corner"
        overline={<>Styx Protocol &middot; {t("extensionPage.badge")}</>}
        title={t("waitlist.extensionNoticeTitle")}
        titleClassName="cx-extension-title"
        lede={t("waitlist.extensionNoticeBody")}
        aside={
          /* Nobody NEW can install 0.5.0 from here. The exposure is the other
             direction: whoever installed the build before the pause has had a
             client the chain rejects since 2026-08-04, so the warning is the
             first thing in the lower field, with the web app as the way out. */
          <div className="styx-admission cx-extension-warning">
            <p className="styx-admission-title">{t("waitlist.extensionIncompatTitle")}</p>
            <p className="styx-admission-body">{t("waitlist.extensionIncompatBody")}</p>
          </div>
        }
        actions={
          <>
            <Link href="/app" className="styx-btn">
              {t("waitlist.extensionIncompatCta")}
            </Link>
            <Link href="/waitlist" className="styx-btn-ghost">
              {t("waitlist.extensionNoticeCta")}
            </Link>
          </>
        }
        wideAside
      />

      {/* ── 01 · What this build was ─────────────────────────────────────── */}
      <section className="styx-section cx-open">
        <div className="styx-container styx-section-grid">
          <ChapterHead n="01" label={t("extensionPage.betaBadge")} title={t("extensionPage.betaTitle")} />
          <div className="styx-stack-lg">
            {/* What this build was for, and that it is not what runs on devnet. */}
            <p className="styx-lede">{t("extensionPage.lede")}</p>
            <div className="styx-code-panel cx-extension-build">
              <div className="styx-code-head">
                <span>Protocol 01</span>
                <span>v{VERSION}</span>
              </div>
              <div className="cx-extension-build-body">
                <div className="styx-row">
                  <span className="styx-row-key">{t("sdkDemo.installTitle")}</span>
                  <span className="styx-row-leader" aria-hidden="true" />
                  <span className="styx-row-value">{t("extensionPage.step3mode")}</span>
                </div>
                <p className="styx-note cx-extension-compat">{t("extensionPage.compat")}</p>
                <p className="cx-extension-body">{t("extensionPage.betaBody")}</p>
              </div>
            </div>
            <p className="cx-status">
              <span className="cx-status-tag">{t(statusKey("tag"))}</span>
              {t(statusKey("body"))}
            </p>
          </div>
        </div>
      </section>

      {/* ── 02 · Install ────────────────────────────────────────────────── */}
      <section className="styx-section">
        <div className="styx-container styx-section-grid">
          <ChapterHead n="02" label={t("sdkDemo.installTitle")} title={t("extensionPage.title")} />
          <div>
            {/* Step 1 says to download the build's .zip. No archive is offered
                while downloads are paused, so the notice repeats here: it is
                the honest label for a procedure nobody can run now. */}
            <p className="styx-overline" id="extension-steps-paused">
              {t("waitlist.extensionNoticeTitle")}
            </p>

            {/* The caveat is wired to the list so a screen reader hears it as
                the description of the procedure, not as a stray line. */}
            <ul className="styx-steps cx-extension-steps" aria-describedby="extension-steps-paused">
              {steps.map((step, i) => (
                <Reveal as="li" key={step.title} className="styx-step styx-reveal" delay={i * 60}>
                  {/* One cell across both columns: the frozen titles already
                      number themselves in every locale. */}
                  <div style={{ gridColumn: "1 / -1" }}>
                    <h3 className="styx-h3">{step.title}</h3>
                    <div className="styx-prose">
                      <p>{step.body}</p>
                    </div>
                  </div>
                </Reveal>
              ))}
            </ul>
          </div>
        </div>
      </section>

      {/* ── Close ──────────────────────────────────────────────────────── */}
      <section className="styx-section">
        <div className="styx-container">
          <div className="styx-btn-row">
            <Link href="/" className="styx-btn-ghost">
              {t("notFound.returnHome")}
            </Link>
          </div>
        </div>
      </section>
    </StyxShell>
  );
}
