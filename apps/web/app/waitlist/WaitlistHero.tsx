"use client";

import { useT } from "@/i18n";
import ContentMast from "../_content/ContentMast";
import WaitlistJoin from "./WaitlistJoin";

/**
 * The masthead of /waitlist: paper, the words first, with no scene,
 * the title and the one checkable sentence (waitlist.consent) in the head, and
 * the form panel (#join) framed by the veil's cells in the lower field.
 *
 * A client component for one reason: t() is a context hook, and page.tsx stays
 * a server component so it can export metadata.
 *
 * THE HEADING IS NOT THE BUTTON. waitlist.heroCta ("Join the waitlist") is the
 * submit label; the h1 is waitlist.heroTitle, the sentence the page is for, and
 * it is checkable: the unsubscribe link in every mail deletes the record.
 */
export default function WaitlistHero() {
  const t = useT();
  return (
    <ContentMast
      waves="sides"
      overline={<>Styx Protocol &middot; {t("waitlist.navLabel")}</>}
      title={t("waitlist.heroTitle")}
      titleClassName="cx-waitlist-title"
      lede={t("waitlist.consent")}
      aside={<WaitlistJoin />}
      wideAside
    />
  );
}
