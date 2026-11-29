import { frameHeaderRules } from "./lib/embed/integratorList.mjs";
import { isolationHeaderRules } from "./lib/isolation/headers.mjs";

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  webpack(config, { isServer, webpack }) {
    // The browser STARK worker supplies WASM bytes. Only the Node loader reads files.
    if (!isServer) config.plugins.push(new webpack.IgnorePlugin({
      resourceRegExp: /^node:(?:fs\/promises|path)$/,
      contextRegExp: /stark-prover[\\/]dist$/,
    }));
    return config;
  },
  // get-starknet-core ships a pre-minified ESM dist; re-minifying it into the
  // scope-hoisted SSR chunk collides identifiers ("Identifier 'x' has already
  // been declared") and kills the app prerender. Loading it as a runtime
  // external keeps it out of the server bundle entirely.
  serverExternalPackages: ["get-starknet-core"],
  images: {
    domains: [],
  },
  // /whitepaper renders docs/WHITEPAPER.md, which lives outside apps/web. The
  // route is force-static, so the file is read during `next build` (where the
  // whole monorepo is checked out); this include also puts it in the server
  // bundle in case the route is ever rendered on demand (its share images are
  // static too). A missing file throws and fails the build: see
  // lib/whitepaper/source.ts.
  outputFileTracingIncludes: {
    // With the v2 switch on it renders docs/WHITEPAPER-v2.md, and /whitepaper/v1 keeps v1 (2026-10-07).
    "/whitepaper": ["../../docs/WHITEPAPER.md", "../../docs/WHITEPAPER-v2.md"],
    "/whitepaper/v1": ["../../docs/WHITEPAPER.md"],
    // /changelog renders docs/CHANGELOG-v2.md the same way (lib/changelog/source.ts).
    "/changelog": ["../../docs/CHANGELOG-v2.md"],
  },
  // The app moved from /pay to /app. The old path has been the live demo link
  // since launch — it is in the handoff docs, in chat history, and in whatever
  // bookmarks visitors kept — so it redirects permanently instead of 404ing.
  // With the v2 switch on, /pay is the page a clickable payment link opens
  // (app/pay, founder 2026-10-07): the redirect is dropped and that page sends a
  // plain /pay on to /app itself. A browser that cached the old 308 still lands
  // on /app with the link's fragment, and /app reads it there too.
  async redirects() {
    if (process.env.NEXT_PUBLIC_STYX_V2 === "1") return [];
    return [{ source: "/pay", destination: "/app", permanent: true }];
  },
  // No other site may frame any page of ours (widget-2026-10-16, step 0). A send from the private balance needs no
  // wallet signature and a /pay link arrives pre-filled, so a page that framed /app could dress it up and steer the
  // clicks (clickjacking). frame-ancestors is the current control; X-Frame-Options covers browsers that predate it.
  // Nothing of ours frames the app: the explorer, the white paper and the onion gateway fetch, they do not frame.
  // sdkv2-2026-10-17: each integrator's own frame, /embed/<id>, may be framed by that integrator's origins alone
  // (lib/embed/integratorList.mjs); every other page by nobody.
  async headers() {
    return [
      ...frameHeaderRules(),
      // The SDK's public loader (packages/styx-sdk): partners pin it with an integrity hash, which a browser checks on a
      // cross-origin script only when it may read it (crossorigin="anonymous").
      {
        source: "/embed/v2/styx.js",
        headers: [{ key: "Access-Control-Allow-Origin", value: "*" }],
      },
      // D22 (run2 threads, 2026-11-09): the pages that prove are cross-origin isolated, so the prover worker may use
      // wasm threads; Document-Isolation-Policy, not COOP and COEP, so no wallet popup or iframe breaks (the reasons,
      // the cost and the routes left out are in lib/isolation/headers.mjs).
      ...isolationHeaderRules(),
    ];
  },
};

export default nextConfig;
