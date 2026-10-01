"use client";

import Link from "next/link";
import { useT } from "@/i18n";
import StyxShell from "../../_styx/StyxShell";
import ContentMast from "../../_content/ContentMast";
import "../waitlist.css";

/**
 * /waitlist/removed: the unsubscribe landing, a short content masthead (paper,
 * the words first, as the interior pages of Spizz's front end open) with one
 * sentence and a way back.
 *
 * Reached ONLY by a 302 from GET /api/waitlist/unsubscribe?token=… after the
 * record, its token index and the mailing set have already been deleted server
 * side. So this page takes no params, reads no cookies, guards nothing and
 * fetches nothing. Do not add a searchParams read or a "confirm" fetch here,
 * and do not rename the route: the redirect target is a literal in
 * app/api/waitlist/unsubscribe/route.ts.
 *
 * It stays a client component for exactly one reason: useT() is a context hook.
 *
 * Copy discipline: the two sentences of meaning are t() calls, unchanged keys,
 * so French still works. Nothing is added around them: the signup-time
 * aggregate counters (wl:cnt:total, wl:day:*, wl:loc:*, …) are never
 * decremented, and there is no suppression list, so the same address can be
 * added again later; band 01 of /waitlist says so.
 */
export default function WaitlistRemovedPage() {
  const t = useT();

  return (
    <StyxShell>
      <ContentMast
        waves="sides"
        size="short"
        overline={<>Styx Protocol &middot; {t("waitlist.navLabel")}</>}
        title={t("waitlist.removedTitle")}
        lede={t("waitlist.removedBody")}
        actions={
          /* "/" verbatim: the label is waitlist.backHome, so the link goes home.
             Re-joining happens at /waitlist. */
          <Link href="/" className="styx-btn">
            {t("waitlist.backHome")}
          </Link>
        }
      />
    </StyxShell>
  );
}
