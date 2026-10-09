"use client";

import type { ReactNode } from "react";
import { useT } from "@/i18n";
import StyxShell from "../_styx/StyxShell";
import LegalHero from "../_legal/LegalHero";
import LegalContents, { type LegalContentsItem } from "../_legal/LegalContents";
import LegalPart from "../_legal/LegalPart";
import LegalDoors from "../_legal/LegalDoors";
import { SECURITY_CONTACT } from "./contact";

/**
 * /security, who leads security at Styx and how to report a vulnerability (founder 2026-10-09).
 *
 * Laid out as /privacy: the legal hero, the contents on the left, four numbered parts. Every visible string comes
 * from i18n/security.ts through useT(), which is why the file is a client component. The one exception is the
 * contact address, a frozen literal in ./contact.ts.
 */

const PARTS = ["s1", "s2", "s3", "s4"] as const;

export default function SecurityPage() {
  const t = useT();

  const heads = Object.fromEntries(
    PARTS.map((part) => {
      const heading = t(`securityPage.${part}.heading`);
      const m = /^(\d+)\.\s+(.*)$/.exec(heading);
      return [part, { heading, n: m ? m[1].padStart(2, "0") : null, words: m ? m[2] : heading }];
    }),
  ) as Record<(typeof PARTS)[number], { heading: string; n: string | null; words: string }>;

  const contents: LegalContentsItem[] = PARTS.map((part, i) => ({
    id: part,
    n: heads[part].n ?? String(i + 1).padStart(2, "0"),
    title: heads[part].words,
  }));

  const part = (id: (typeof PARTS)[number], children: ReactNode) => (
    <LegalPart id={id} n={heads[id].n} heading={heads[id].heading}>
      {children}
    </LegalPart>
  );

  return (
    <StyxShell>
      <LegalHero
        overline={<>Styx Protocol &middot; {t("securityPage.badge")}</>}
        title={t("securityPage.title")}
        meta={
          <p className="styx-legal-date">
            <span>{t("securityPage.lastUpdatedLabel")}</span>
            {t("securityPage.lastUpdatedDate")}
          </p>
        }
      />

      <div className="styx-container styx-legal-body">
        <aside className="styx-legal-aside">
          <LegalContents label={t("securityPage.contents")} items={contents} />
        </aside>

        <article className="styx-legal-doc">
          {part(
            "s1",
            <div className="styx-prose">
              <p data-testid="security-lead">{t("securityPage.s1.p1")}</p>
              <p>{t("securityPage.s1.p2")}</p>
            </div>,
          )}

          {part(
            "s2",
            <div className="styx-prose">
              <p>{t("securityPage.s2.p1")}</p>
              <p>
                {t("securityPage.s2.contactLabel")}{" "}
                <a className="styx-link" href={`mailto:${SECURITY_CONTACT}`} data-testid="security-contact">
                  {SECURITY_CONTACT}
                </a>
              </p>
              <p>{t("securityPage.s2.p2")}</p>
              <p>{t("securityPage.s2.p3")}</p>
            </div>,
          )}

          {part(
            "s3",
            <div className="styx-prose">
              <p>{t("securityPage.s3.p1")}</p>
              <p>{t("securityPage.s3.p2")}</p>
            </div>,
          )}

          {part(
            "s4",
            <div className="styx-prose">
              <p>{t("securityPage.s4.p1")}</p>
              <p>{t("securityPage.s4.p2")}</p>
            </div>,
          )}
        </article>
      </div>

      <LegalDoors
        doors={[
          { href: "/privacy", title: t("securityPage.doors.privacy") },
          { href: "/terms", title: t("securityPage.doors.terms") },
          { href: "/", title: t("securityPage.doors.home") },
        ]}
      />
    </StyxShell>
  );
}
