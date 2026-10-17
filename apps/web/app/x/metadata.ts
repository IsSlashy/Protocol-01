import type { Metadata } from "next";

/**
 * The X lock's sign-in popup (founder 2026-10-17): /x/login and /x/callback. Out of search; no referrer, so neither the
 * login's fragment nor the callback's code ever rides in a Referer header; framed by nobody (next.config.mjs, every
 * route outside /embed); no analytics beacon (components/AnalyticsExceptPrivateApp.tsx).
 */
export const xPopupMetadata: Metadata = {
  title: "Styx",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};
