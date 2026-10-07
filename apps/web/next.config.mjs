/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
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
};

export default nextConfig;
