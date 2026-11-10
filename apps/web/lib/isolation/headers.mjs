/**
 * Cross-origin isolation of the pages that prove (founder decision D22, real wasm threads; run2 lane threads,
 * 2026-11-09). wasm threads need a SharedArrayBuffer memory, which a browser hands only to a cross-origin isolated
 * page and its workers. The prover worker (pool-core src/prover/runtime.ts) may prove with the threaded build only
 * when its page is isolated, and proves with the single-thread blob otherwise, so a page left out here proves exactly
 * as before. Isolation alone turns no thread on: the switch PROVER_THREADS_ENABLED in that file is off until the
 * founder decides on the timing signal, so today every page proves single-thread, isolated or not.
 *
 * WHICH PAGES. Those that mount the prover (lib/v2/live/PayV2Live.tsx): "/" (the landing mounts the pay app,
 * _home/HomeSimple.tsx) and "/app" with anything below it. Not /embed/<id> (a partner's frame) nor /embed/pair (a tab
 * that frame opens and talks to through window.opener): they keep the single-thread prover (lead brief, run2). /pay,
 * /claim and /r prove nothing: they hand the link to /app by a full navigation (location.replace, location.assign, a
 * plain <a>), so /app arrives with its own headers. /x/login and /x/callback (the X sign-in popup) prove nothing.
 * __tests__/lib/isolationHeaders.test.ts derives the proving pages from the import graph and holds this list to it.
 *
 * WHICH HEADER. Document-Isolation-Policy: isolate-and-credentialless, and NOT Cross-Origin-Opener-Policy with
 * Cross-Origin-Embedder-Policy. Measured in Chrome 156.0.8078.80 on 2026-11-09 (stub origins, logs/run2/threads/
 * stub-1.json): this header alone isolates the page, its workers and their nested workers, with no header on the
 * worker scripts; a popup the page opens on another site keeps window.opener; a cross-site iframe still loads; a
 * cross-site resource fetched without CORS loads, without cookies. COOP same-origin would cut window.opener for every
 * popup on another origin, and COEP (require-corp or credentialless) blocks every cross-site iframe that does not
 * answer with its own COEP and CORP: the Torus wallet of components/WalletProvider.tsx opens its sign-in popup from
 * the page and draws itself in an iframe of solana.tor.us, so both would break it on /app. The lead's rule is that no
 * wallet or popup flow breaks.
 *
 * WHAT IT COSTS. Only Chromium engines read this header (MDN browser-compat-data, read 2026-11-09: Chrome 137,
 * Chrome Android 146, Edge as Chrome; Firefox and Safari: no). Firefox, Safari and every iOS browser keep the
 * single-thread prover. Isolating them too needs COOP same-origin with COEP require-corp on these routes (Safari has
 * no credentialless), COEP on the worker scripts under /_next/static (a worker script without it is refused in an
 * isolated page, measured), and the Torus adapter removed first: a founder question in reports/run2-threads.md.
 *
 * WHAT IT DOES NOT GIVE, AND WHAT IT HANDS OUT (review of 2026-11-10).
 *  - It does not cut window.opener, which is why it was chosen: a page on another site that opened "/" or "/app", or
 *    that one of them opened, keeps its window handle. It can still count the page's frames (for instance whether the
 *    Torus iframe is there), read `closed`, navigate the tab and post messages to it. COOP same-origin would have cut
 *    that; nothing here is new, it is today's exposure, kept.
 *  - Every script that runs in an isolated page gets SharedArrayBuffer and finer timers: the bundled wallet adapters,
 *    the landing's scene, and the scripts a wallet extension injects into the page. That is the price of threads.
 *  - The header is marked experimental (MDN browser-compat-data) and was measured in one engine build only, Chrome
 *    156.0.8078.80 desktop headless on this PC. Chrome Android, WebView and a headed Chrome with a wallet extension
 *    are unmeasured. A browser that ignores or drops the header proves single-thread, as before.
 *  - A document with this header is isolated inside a cross-site frame too (stub i3): /embed stays unisolated only
 *    because it is not in the list below.
 *
 * NAVIGATION. A page reached by a client-side navigation (a Next <Link>, router.push) keeps the isolation of the
 * document it started in: an unisolated page that links to "/" or "/app" that way would open them unisolated (they
 * would prove single-thread, nothing breaks), and an isolated page that links out that way would carry its isolation
 * to a page that must not have it (/r: the X sign-in popup reads its opener synchronously). So every link to "/" or
 * "/app" is a plain <a> (a full navigation), and the isolated pages hold no next/link at all. Until 2026-11-10
 * thirteen next/link sites reached "/" or "/app" (the claim, pay and short-link landings, the 404 page, /extension,
 * /demo/auth, the waitlist results, the doors under the legal pages); they are plain anchors now, and
 * __tests__/lib/isolationHeaders.test.ts fails on a next/link or a router that targets an isolated route, or that an
 * isolated page can reach. Measured: /docs to /app arrives isolated, / to /docs arrives unisolated (Chrome 156,
 * 2026-11-09, logs/run2/threads/p1.json "nav"); the link cases of the repair are in reports/run2-threads.md.
 */

/** the routes isolated, as Next's headers() sources: "/" alone, "/app" and every path below it */
export const ISOLATED_SOURCES = Object.freeze(["/", "/app/:path*"]);

export const ISOLATION_HEADER = "Document-Isolation-Policy";
export const ISOLATION_VALUE = "isolate-and-credentialless";

/** The headers() rules of the isolated routes (next.config.mjs). */
export function isolationHeaderRules() {
  return ISOLATED_SOURCES.map((source) => ({ source, headers: [{ key: ISOLATION_HEADER, value: ISOLATION_VALUE }] }));
}
