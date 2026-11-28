"use client";

import Link from "next/link";
import { useT } from "@/i18n";
import ContentMast from "../../_content/ContentMast";
import "../waitlist.css";

/**
 * The body of /waitlist/invalid: a short content masthead (paper, the words
 * first, as the interior pages of Spizz's front end open) with the title, the
 * one hedged sentence and
 * the two ways out.
 *
 * Why this file exists at all: the copy has to come from useT(), which is a
 * hook, so the markup must live in a client component. page.tsx stays a server
 * component purely so it can export metadata.
 *
 * What is deliberately NOT here:
 *
 *  - No token, searchParams, cookie or record read. Two API routes 302 here
 *    (app/api/waitlist/confirm and .../unsubscribe) after they have already
 *    consumed the token, so this page receives nothing and must not pretend to.
 *  - No hardened copy. The 302 fires on five different branches, including the
 *    store being unavailable and a caught exception, so the page cannot know
 *    that the link expired or that it was already used. t("waitlist.invalidBody")
 *    hedges, and that hedge is the true sentence.
 *  - No claim of deletion. Nothing was written or deleted on this path; the
 *    record may still exist and still be confirmable with a fresh link.
 *
 * Every visible sentence is a t() call, so French keeps working.
 */
export default function InvalidResult() {
  const t = useT();

  return (
    <ContentMast
      size="short"
      overline={<>Styx Protocol &middot; {t("waitlist.navLabel")}</>}
      title={t("waitlist.invalidTitle")}
      lede={t("waitlist.invalidBody")}
      actions={
        <>
          {/* A plain anchor, href="/": primary, same key as before; a full navigation,
              because "/" is cross-origin isolated (lib/isolation/headers.mjs). */}
          <a href="/" className="styx-btn">
            {t("waitlist.backHome")}
          </a>
          {/* The one thing invalidBody asks the reader to do is join again, so
              the route that carries the form gets a quiet second button. */}
          <Link href="/waitlist" className="styx-btn-ghost">
            {t("waitlist.heroCta")}
          </Link>
        </>
      }
    />
  );
}
