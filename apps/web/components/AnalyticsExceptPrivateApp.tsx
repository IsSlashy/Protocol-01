'use client';

import { Analytics } from '@vercel/analytics/next';
import { SpeedInsights } from '@vercel/speed-insights/next';
import { usePathname } from 'next/navigation';

/**
 * Vercel Analytics and Speed Insights, mounted on the marketing pages ONLY
 * (ipkeep-2026-10-19, founder pick A): an allow-list, so a page nobody listed
 * reports nothing.
 *
 * 🚨 WHY AN ALLOW-LIST NOW. Until 2026-10-19 this was a deny-list of the pay,
 * link and frame routes, and every other page reported. Measured on production
 * that day: a pageview went out from /sdk-demo (it connects a wallet),
 * /demo/auth (the sign-in mock), /admin, and from the 404 page at /x/login and
 * /x/callback, the X sign-in pages another branch is adding. Each new private
 * page had to remember to join the list; now a page has to be added on purpose
 * to report at all, and a 404 reports nothing.
 *
 * 🚨 WHY THIS EXISTS. Both were mounted in the root layout, and `app/(pay)` is a
 * route group with no layout of its own, so they inherited straight onto `/app`.
 * That is the screen where a deposit and a withdrawal are performed, so the
 * analytics endpoint saw the IP and the page path of both halves of every flow,
 * in a dataset of its own with its own access and retention. Commit 71f3aa15
 * took them off `/app`.
 *
 * 🚨 `/` IS A PAY ROUTE TOO, SINCE 2026-09-12. `app/page.tsx` renders
 * `_home/HomeSimple.tsx`, which mounts the same `<WalletProvider><PayApp/>` that
 * `/app` frames. This guard kept excluding `/app` alone for eight days, and its
 * test stayed green because it looked for the literal `'/app'` in this file
 * (sweep 2 round 1, network lens). The list below is held to the import graph
 * now: `__tests__/lib/analyticsScope.test.ts` walks every `page.tsx` under
 * `app/`, finds the ones that reach `components/pay/PayApp.tsx`, and renders
 * this guard on each ("no beacon mounts on any route that renders the pay
 * app"). A page that starts mounting the pay app without being listed here
 * turns that case red.
 *
 * ⚠️ WHAT THIS COSTS, SO NOBODY "FIXES" IT BACK. The landing page reports no
 * pageviews and no web vitals any more. That is the price of putting the
 * product on the landing page. The marketing pages below keep both ("every
 * marketing page mounts both beacons, every other page none").
 *
 * ⚠️ WHAT THIS DOES NOT CHANGE. Vercel hosts the site and receives the IP, path
 * and time of every page and `/api/*` request regardless; the privacy policy
 * says so. The guard removes a SECOND store of pay-page visits, not the host.
 *
 * ⛔ A CHILD LAYOUT CANNOT FIX THIS, which is why the guard is a component and
 * not a file move. Next.js layouts nest: `app/(pay)/layout.tsx` would render
 * INSIDE the root layout, so it can add to the tree but never remove what the
 * parent already mounted. The only place the decision can be taken is inside the
 * mount itself.
 */

/**
 * Every route that renders `<PayApp/>`.
 *
 * ⚠️ EACH ENTRY IS A PREFIX ON PURPOSE, except `/`. `/app`, `/app/`, and
 * anything below it are all the pay surface: matching on equality would leave a
 * future `/app/settings` reporting again, silently. `/` is matched whole,
 * because it is a prefix of every route on the site.
 */
const PAY_APP_ROUTES = ['/', '/app'] as const;

/**
 * The pages a payment link opens (founder 2026-10-07): /pay#request=..., /pay#address=... and /claim#styx-claim:....
 * They do not render `<PayApp/>`, but the payment sits in their URL's fragment, and what Vercel's remote scripts put
 * in an event's URL is not measured here, so neither beacon mounts on them at all. /r#<secret> too (founder
 * 2026-10-16, verify3 F2): a short link's secret sits in its fragment, and the page then shows /pay's or /claim's.
 * /x/login and /x/callback too (the X lock, founder 2026-10-17): a locked link's lock id and salt sit in the popup's
 * fragment, X's code in the callback's query.
 */
const PAYMENT_LINK_ROUTES = ['/pay', '/claim', '/r', '/x'] as const;

/**
 * The SDK v2's frames (sdkv2-2026-10-17): /embed/<id> runs a partner's private balance, its link payments and its
 * claims (a claim link's secret passes through it), so it reports nothing either. The loader under /embed/v2/ is a
 * static file and mounts nothing.
 */
const EMBED_ROUTES = ['/embed'] as const;

/**
 * The X sign-in pages (/x/login, /x/callback, from the x-lock branch), the SDK demo (it connects a wallet), the
 * sign-in mock, the admin console and the dev panels (a wallet provider, a 404 in production). Not marketing, so they
 * fall outside MARKETING_ROUTES anyway; named so the reason survives (ipkeep-2026-10-19).
 */
const SIGN_IN_AND_TOOL_ROUTES = ['/x', '/sdk-demo', '/demo/auth', '/admin', '/dev'] as const;

/**
 * The only pages that report (founder 2026-10-19: analytics where already accepted, the marketing pages). None of them
 * holds a wallet, a payment link, a claim or a sign-in: `__tests__/lib/analyticsScope.test.ts` walks each one's import
 * graph to the wallet provider and the wallet adapters. Each entry is a prefix: /whitepaper covers /whitepaper/v1,
 * /waitlist its confirmed, invalid and removed pages.
 */
const MARKETING_ROUTES = [
  '/docs', '/privacy', '/terms', '/security', '/licenses', '/careers', '/changelog', '/roadmap', '/updates',
  '/whitepaper', '/founder', '/parcours', '/card', '/extension', '/explorer', '/waitlist', '/demo/pitch',
] as const;

function under(path: string, route: string): boolean {
  return path === route || path.startsWith(`${route}/`);
}

/**
 * True unless `pathname` is a marketing page: the pay app, a payment link's page, a frame, a sign-in page, a tool, a
 * 404, and a pathname that cannot be read. `usePathname()` is null outside the App Router; a guard that does not know
 * where it is answers the private way ("an unknown pathname mounts nothing").
 */
function isPayAppRoute(pathname: string | null | undefined): boolean {
  if (typeof pathname !== 'string' || pathname.length === 0) return true;
  const path = pathname.replace(/\/+$/, '') || '/';
  const named = [...PAY_APP_ROUTES, ...PAYMENT_LINK_ROUTES, ...EMBED_ROUTES, ...SIGN_IN_AND_TOOL_ROUTES];
  if (named.some((route) => (route === '/' ? path === '/' : under(path, route)))) return true;
  return !MARKETING_ROUTES.some((route) => under(path, route));
}

/**
 * The filter both beacons are mounted with: an event whose URL is a pay route
 * is dropped, and so is one whose URL cannot be read.
 *
 * 🚨 WHY A FILTER AS WELL AS THE UNMOUNT. Each component injects a script once
 * and the script STAYS in the page. A visitor who lands on `/docs` and follows
 * the header to `/` by client-side navigation reaches the pay app with both
 * scripts loaded; unmounting a React component does not unload them. Speed
 * Insights in particular reports when the page is hidden or left, which is the
 * end of a pay session.
 *
 * ⚠️ NOT MEASURED: what Vercel's remote scripts do with the filter. They are
 * not in this repository. What is tested is that the filter is handed over and
 * answers correctly ("hands both beacons a filter that drops an event for a pay
 * route"). Both packages type `beforeSend` as allowed to return null
 * (`@vercel/analytics` 1.6.1 and `@vercel/speed-insights` 2.0.0,
 * `dist/next/index.d.mts`); that null means "do not send" is their contract, not
 * something this repository can observe.
 */
function dropPayAppEvents<E extends { url: string }>(event: E): E | null {
  if (typeof event?.url !== 'string') return null;
  try {
    // The base only makes a relative URL parseable; it is never requested.
    if (isPayAppRoute(new URL(event.url, 'https://base.invalid').pathname)) return null;
    // A fragment is never reported, wherever it came from (a payment link carries its payment there).
    const at = event.url.indexOf('#');
    return at < 0 ? event : { ...event, url: event.url.slice(0, at) };
  } catch {
    return null;
  }
}

export default function AnalyticsExceptPrivateApp() {
  const pathname = usePathname();
  if (isPayAppRoute(pathname)) return null;
  return (
    <>
      <Analytics beforeSend={dropPayAppEvents} />
      <SpeedInsights beforeSend={dropPayAppEvents} />
    </>
  );
}
