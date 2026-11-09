/**
 * Cross-origin isolation of the pages that prove (founder decision D22, real wasm threads; run2 lane threads,
 * 2026-11-09). wasm threads need a SharedArrayBuffer memory, which a browser hands only to a cross-origin isolated
 * page and its workers. The prover worker (pool-core src/prover/runtime.ts) proves with the threaded build when its
 * page is isolated and with the single-thread blob otherwise, so a page left out here proves exactly as before.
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
 * A page reached by a client-side navigation (a Next <Link>) keeps the isolation of the document it started in. The
 * links between /, /docs and /app are plain anchors, so full navigations: /docs to /app arrives isolated, / to /docs
 * arrives unisolated (Chrome 156, 2026-11-09, logs/run2/threads/p1.json "nav"). Nothing else changes for the user.
 */

/** the routes isolated, as Next's headers() sources: "/" alone, "/app" and every path below it */
export const ISOLATED_SOURCES = Object.freeze(["/", "/app/:path*"]);

export const ISOLATION_HEADER = "Document-Isolation-Policy";
export const ISOLATION_VALUE = "isolate-and-credentialless";

/** The headers() rules of the isolated routes (next.config.mjs). */
export function isolationHeaderRules() {
  return ISOLATED_SOURCES.map((source) => ({ source, headers: [{ key: ISOLATION_HEADER, value: ISOLATION_VALUE }] }));
}
