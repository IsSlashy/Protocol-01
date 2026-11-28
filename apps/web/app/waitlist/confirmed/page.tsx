"use client";

import { useT } from "@/i18n";
import StyxShell from "../../_styx/StyxShell";
import ContentMast from "../../_content/ContentMast";
import { ChapterHead } from "../../_content/Chapter";
import "../waitlist.css";

/*
 * /waitlist/confirmed, the post-confirmation landing, in the veil's language
 * (2026-09-30): a short content masthead (paper, the words first, as the
 * interior pages of Spizz's front end open), then what the address is for, with
 * the evidence on ink.
 *
 * ROUTE IS AN UPSTREAM CONTRACT. app/api/waitlist/confirm/route.ts issues
 * `NextResponse.redirect(new URL("/waitlist/confirmed", req.url), 302)` twice:
 * once after the record flips to status "confirmed", and again idempotently when
 * the same link is clicked a second time. Every confirmation email already sent
 * points at this literal path, and apps/web/WAITLIST.md documents it. Do not
 * rename this directory or this file.
 *
 * The redirect carries no token and no query string, so this page reads no
 * searchParams, no cookie and no record. It fetches nothing, guards nothing and
 * calls nothing third-party.
 *
 * It stays "use client" for exactly one reason: useT() is useContext. The tab
 * title comes from ./layout.tsx, which is metadata and nothing else.
 *
 * Copy discipline: every sentence on the page is a t() call, so French keeps
 * working. Nothing new is asserted: no "your data is safe", no "spot reserved
 * forever", no wave date and no count of people ahead, none of which is
 * knowable from here. waitlist.confirmedBody names Styx Protocol in both
 * dictionaries since 2026-09-30, so the render-time rebrand is gone.
 */
export default function WaitlistConfirmedPage() {
  const t = useT();

  return (
    <StyxShell>
      <ContentMast
        size="short"
        overline="Styx Protocol"
        before={
          <p className="cx-mast-sub">
            {/* The seal, and the whole of it: a cyan tick in a hairline chip. */}
            <span className="styx-chip">
              <span className="styx-check" aria-hidden="true" style={{ marginRight: 0 }}>
                &#10003;
              </span>
              {t("waitlist.badge")}
            </span>
          </p>
        }
        title={t("waitlist.confirmedTitle")}
        lede={t("waitlist.confirmedBody")}
        actions={
          /* a plain anchor, href="/" (a full navigation: "/" is cross-origin isolated,
             lib/isolation/headers.mjs): the emails' readers have always landed on the
             home page, and sending a visitor who just confirmed back to the
             signup form is the wrong exit. */
          <a href="/" className="styx-btn">
            {t("waitlist.backHome")}
          </a>
        }
      />

      {/* ── What the address is for ───────────────────────────────────── */}
      <section className="styx-section cx-open">
        <div className="styx-container styx-section-grid">
          <ChapterHead n="01" label={t("waitlist.navLabel")} title={t("waitlist.emailLabel")} />
          <div className="styx-stack-lg">
            {/* waitlist.consent, the one sentence here a reader can check: the
                unsubscribe link in every email resolves to
                /api/waitlist/unsubscribe, which hard-deletes the record. */}
            <p className="styx-lede">{t("waitlist.consent")}</p>
            {/* Evidence, in the mono voice. The confirm route redirects here only
                after the record flips to "confirmed"; the programs are deployed
                to Solana devnet and nowhere else; the only audit is internal
                (README.md, Security status). */}
            <div className="styx-code-panel cx-waitlist-proof">
              <div className="styx-code-head">
                <span>WaitlistRecord</span>
                <span>lib/waitlist/store.ts</span>
              </div>
              <div className="cx-waitlist-proof-body">
                <div className="styx-row">
                  <span className="styx-row-key">status</span>
                  <span className="styx-row-leader" />
                  <span className="styx-row-value">
                    <span className="styx-check" aria-hidden="true">
                      &#10003;
                    </span>
                    confirmed
                  </span>
                </div>
                <div className="styx-row">
                  <span className="styx-row-key">network</span>
                  <span className="styx-row-leader" />
                  <span className="styx-row-value">solana devnet</span>
                </div>
                <div className="styx-row">
                  <span className="styx-row-key">audit</span>
                  <span className="styx-row-leader" />
                  <span className="styx-row-value">internal only · no external audit</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
    </StyxShell>
  );
}
