import type { Metadata } from "next";
import type { ReactNode } from "react";

/**
 * page.tsx is a client component, so it cannot export metadata. This layout
 * exists only to carry the title, which otherwise falls through to the root
 * layout and shows the reader the old brand in the browser tab.
 *
 * It does not retitle app/admin/waitlist: Next resolves metadata from the
 * deepest matching segment, and app/admin/waitlist/layout.tsx exports its own
 * title, so that one still wins for /admin/waitlist.
 *
 * No chrome here on purpose: page.tsx supplies its own frame through StyxShell
 * chrome={false}.
 *
 * Discreet: an internal tool asks search engines not to index it or follow
 * its links. This is a request to well-behaved crawlers, not access control;
 * the password check in app/api/whitelist/route.ts is the access control.
 * Next merges a child segment's metadata over this one key by key, so
 * /admin/waitlist inherits it; its layout states the same line anyway, so the
 * two cannot drift apart if this file changes.
 */
export const metadata: Metadata = {
  title: "Whitelist admin · Styx Protocol",
  description: "Internal whitelist dashboard.",
  robots: { index: false, follow: false },
};

export default function WhitelistAdminLayout({
  children,
}: {
  children: ReactNode;
}) {
  return children;
}
