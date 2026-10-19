/**
 * WHERE THE ANALYTICS BEACONS ARE MOUNTED — measured, not assumed.
 *
 * BE HONEST ABOUT WHAT THIS IS. It reads the root layout as text, it derives
 * the routes that mount the pay app from the import graph under `app/`, and it
 * renders the real guard on each of them with the two Vercel components
 * replaced by markers. It cannot prove no beacon fires in a browser; it proves
 * the guard mounts neither component on any route that renders `<PayApp/>`,
 * and that the filter it hands both components drops an event for such a route.
 *
 * 🚨 THE FACT IT PINS. `@vercel/analytics` and `@vercel/speed-insights` were
 * mounted in the ROOT layout, and `app/(pay)` is a route group with no layout of
 * its own, so both inherited straight onto `/app` — the screen where a deposit
 * and a withdrawal happen. The analytics endpoint therefore saw the IP and the
 * page path of both halves of every flow, in a dataset separate from the
 * function logs (commit 71f3aa15 carries the founder's intent; the ledger has
 * no row for it).
 *
 * 🚨 WHY THE ROUTES ARE DERIVED (sweep 2 round 1, network lens). This file used
 * to grep the guard for the literal `'/app'`. On 2026-09-12 the pay app moved
 * onto `/` (`app/page.tsx` → `_home/HomeSimple.tsx` → `<PayApp/>`), the guard
 * kept excluding `/app` only, and this file stayed green while the beacon
 * loaded on the page where deposits, subscriptions and withdrawals are made. A
 * literal cannot notice the app moving. The import graph can: whichever page
 * reaches `components/pay/PayApp.tsx` is a pay route, today and after the next
 * move.
 *
 * ⛔ A GREEN RUN IS NOT PRIVACY. Vercel hosts the page and sees the IP, path and
 * time of every request anyway (the privacy policy says so). What this holds is
 * narrower: no SECOND dataset of pay-page visits.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const WEB = join(__dirname, '../..');

function codeOf(rel: string): string {
  return readFileSync(join(WEB, rel), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

const ROOT_LAYOUT = 'app/layout.tsx';
const GUARD = 'components/AnalyticsExceptPrivateApp.tsx';
const PAY_APP = 'components/pay/PayApp.tsx';

// ── The guard, rendered for real, with the two beacons replaced by markers ───

const seen = vi.hoisted(() => ({
  pathname: '/' as string | null,
  analyticsProps: [] as Record<string, unknown>[],
  speedProps: [] as Record<string, unknown>[],
}));

vi.mock('next/navigation', () => ({ usePathname: () => seen.pathname }));
vi.mock('@vercel/analytics/next', async () => {
  const React = await import('react');
  return {
    Analytics: (props: Record<string, unknown>) => {
      seen.analyticsProps.push(props);
      return React.createElement('i', { 'data-beacon': 'analytics' });
    },
  };
});
vi.mock('@vercel/speed-insights/next', async () => {
  const React = await import('react');
  return {
    SpeedInsights: (props: Record<string, unknown>) => {
      seen.speedProps.push(props);
      return React.createElement('i', { 'data-beacon': 'speed-insights' });
    },
  };
});

const { default: Guard } = await import('@/components/AnalyticsExceptPrivateApp');

/** The beacons the guard mounts at `pathname`, by marker name. */
function beaconsAt(pathname: string | null): string[] {
  seen.pathname = pathname;
  const html = renderToStaticMarkup(createElement(Guard));
  return Array.from(html.matchAll(/data-beacon="([^"]+)"/g)).map((m) => m[1]!);
}

// ── Which routes mount the pay app: the import graph, not a list ────────────

const EXTENSIONS = ['', '.tsx', '.ts', '.jsx', '.js', '.mjs', '/index.tsx', '/index.ts', '/index.js'];

function resolveImport(from: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith('@/')) base = join(WEB, spec.slice(2));
  else if (spec.startsWith('.')) base = resolve(dirname(from), spec);
  else return null; // a package: it cannot mount our component
  for (const ext of EXTENSIONS) {
    const candidate = base + ext;
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

const importCache = new Map<string, string[]>();
const specCache = new Map<string, string[]>();

/** Every module specifier a file pulls in at runtime, local or a package. `import type` mounts nothing. */
function specsOf(file: string): string[] {
  const cached = specCache.get(file);
  if (cached) return cached;
  const code = readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const specs = new Set<string>();
  const patterns = [
    /\bimport\s+(?!type\b)[^'"();]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /\bexport\s+(?!type\b)[^'"();]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) for (const m of code.matchAll(re)) specs.add(m[1]!);
  specCache.set(file, [...specs]);
  return [...specs];
}

/** Every local module a file pulls in at runtime. */
function importsOf(file: string): string[] {
  const cached = importCache.get(file);
  if (cached) return cached;
  const out: string[] = [];
  for (const spec of specsOf(file)) {
    const hit = resolveImport(file, spec);
    if (hit) out.push(hit);
  }
  importCache.set(file, out);
  return out;
}

function reaches(entry: string, target: string | ((file: string) => boolean)): boolean {
  const hit = typeof target === 'string' ? (file: string) => file === target : target;
  const stack = [entry];
  const visited = new Set<string>();
  while (stack.length > 0) {
    const file = stack.pop()!;
    if (hit(file)) return true;
    if (visited.has(file)) continue;
    visited.add(file);
    if (!/\.(tsx?|jsx?|mjs)$/.test(file)) continue;
    stack.push(...importsOf(file));
  }
  return false;
}

function pagesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      // `_private` folders are not routable; `api` holds no pages.
      if (name.startsWith('_') || name === 'api') continue;
      out.push(...pagesUnder(full));
    } else if (/^page\.(tsx|ts|jsx|js)$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

/** `app/(pay)/app/page.tsx` → `/app`; `[slug]` becomes a sample segment. */
function routeOf(page: string): string {
  const segments = relative(join(WEB, 'app'), dirname(page))
    .split(sep)
    .filter((s) => s.length > 0 && !/^\(.*\)$/.test(s))
    .map((s) => s.replace(/^\[+\.{0,3}(.+?)\]+$/, 'sample-$1'));
  return '/' + segments.join('/');
}

/** A page mounts what it imports AND what every layout above it imports. */
function entriesFor(page: string): string[] {
  const entries = [page];
  const appRoot = join(WEB, 'app');
  for (let dir = dirname(page); dir.startsWith(appRoot); dir = dirname(dir)) {
    // The ROOT layout is every route's ancestor; it is checked on its own below.
    if (dir === appRoot) break;
    for (const name of ['layout.tsx', 'layout.ts', 'template.tsx', 'template.ts']) {
      const f = join(dir, name);
      if (existsSync(f)) entries.push(f);
    }
  }
  return entries;
}

const TARGET = join(WEB, PAY_APP);
const ALL_PAGES = pagesUnder(join(WEB, 'app'));
const PAY_ROUTES = ALL_PAGES.filter((p) => entriesFor(p).some((e) => reaches(e, TARGET))).map(routeOf);
/**
 * The pages a payment link opens (founder 2026-10-07): the payment sits in their fragment, so they report nothing
 * either, though they do not render the pay app. Named here, not derived: a fragment is not in the import graph.
 */
const LINK_ROUTES = ['/pay', '/claim', '/r', '/x/login', '/x/callback'];
/** The SDK v2's frames (sdkv2-2026-10-17): a partner's private balance and its claim links, named too. */
const EMBED_ROUTES = ['/embed/sample-integrator', '/embed/pair'];
const OTHER_ROUTES = ALL_PAGES.map(routeOf).filter((r) => !PAY_ROUTES.includes(r) && !LINK_ROUTES.includes(r) && !EMBED_ROUTES.includes(r));

/**
 * ipkeep-2026-10-19: the pages that handle a wallet, derived like the pay routes. A page reaches the site's wallet
 * provider, or a module that imports a wallet adapter or the extension's React bindings. Measured on production that
 * day: /sdk-demo (a wallet connect) sent a pageview.
 */
const WALLET_PROVIDER = join(WEB, 'components/WalletProvider.tsx');
const WALLET_PACKAGES = /^(@solana\/wallet-adapter-react(-ui)?|@protocol-01\/p01-js\/react)$/;
const handlesWallet = (file: string) =>
  file === WALLET_PROVIDER || (/\.(tsx?|jsx?|mjs)$/.test(file) && specsOf(file).some((s) => WALLET_PACKAGES.test(s)));
const WALLET_ROUTES = ALL_PAGES.filter((p) => entriesFor(p).some((e) => reaches(e, handlesWallet))).map(routeOf);
/**
 * The marketing pages, the only ones that keep their analytics (founder 2026-10-19: where it was already accepted).
 * Written here on purpose, not imported from the guard: a page joins this list by a decision, and the cases below hold
 * the guard to it.
 */
const MARKETING = [
  '/docs', '/privacy', '/terms', '/security', '/licenses', '/careers', '/changelog', '/roadmap', '/updates',
  '/whitepaper', '/whitepaper/v1', '/founder', '/parcours', '/card', '/extension', '/explorer',
  '/waitlist', '/waitlist/confirmed', '/waitlist/invalid', '/waitlist/removed', '/demo/pitch',
];
/** Measured on production 2026-10-19, each sent a pageview: sign-in pages (a 404 today), a wallet demo, tools. */
const SIGN_IN_AND_TOOLS = ['/x/login', '/x/callback', '/sdk-demo', '/demo/auth', '/admin', '/admin/waitlist', '/dev/panels'];

beforeEach(() => {
  seen.analyticsProps.length = 0;
  seen.speedProps.length = 0;
});

describe('analytics never mount on the privacy app', () => {
  it('the root layout does not mount either beacon directly', () => {
    const code = codeOf(ROOT_LAYOUT);
    expect(code, 'the root layout imports @vercel/analytics again').not.toMatch(
      /from\s+['"]@vercel\/analytics/,
    );
    expect(code, 'the root layout imports @vercel/speed-insights again').not.toMatch(
      /from\s+['"]@vercel\/speed-insights/,
    );
    expect(code, 'the root layout renders <Analytics /> again').not.toMatch(/<\s*Analytics\b/);
    expect(code, 'the root layout renders <SpeedInsights /> again').not.toMatch(
      /<\s*SpeedInsights\b/,
    );
  });

  it('the root layout delegates to the guard', () => {
    expect(codeOf(ROOT_LAYOUT)).toMatch(/<\s*AnalyticsExceptPrivateApp\s*\/>/);
  });

  it('the root layout itself does not reach the pay app', () => {
    // If it did, EVERY route would be a pay route and the derivation below
    // would have to say so instead of listing two.
    expect(reaches(join(WEB, ROOT_LAYOUT), TARGET)).toBe(false);
  });

  it('the derivation finds the routes known to mount the pay app, and routes that do not', () => {
    // Anti-vacuity for everything below: an import walker that resolved nothing
    // would derive an empty list, and "no beacon on any of zero routes" is green.
    expect(PAY_ROUTES, 'the landing page mounts <PayApp/> since 2026-09-12').toContain('/');
    expect(PAY_ROUTES, 'the framed app mounts <PayApp/>').toContain('/app');
    expect(OTHER_ROUTES).toContain('/docs');
    expect(OTHER_ROUTES).toContain('/privacy');
    expect(OTHER_ROUTES.length).toBeGreaterThan(PAY_ROUTES.length);
  });

  it('no beacon mounts on any route that renders the pay app', () => {
    const mounted = PAY_ROUTES.map((route) => ({ route, beacons: beaconsAt(route) })).filter(
      (r) => r.beacons.length > 0,
    );
    expect(mounted, 'a beacon is mounted on a route that renders <PayApp/>').toEqual([]);
  });

  it('the guard excludes the privacy surface by prefix, not by equality', () => {
    // Equality alone would leave a future `/app/settings` reporting again,
    // silently, and nothing else in the tree would notice. Rendered, not
    // grepped: the literal this case used to look for is how the move onto `/`
    // went unseen.
    for (const path of ['/app', '/app/', '/app/settings', '/app/a/b']) {
      expect(beaconsAt(path), `a beacon mounts at ${path}`).toEqual([]);
    }
    // `/` is a prefix of every route, so it is matched whole. A marketing
    // prefix is matched by segment too: /docs/x reports, /docsx does not.
    expect(beaconsAt('/')).toEqual([]);
    expect(beaconsAt('/docs/anything')).toEqual(['analytics', 'speed-insights']);
    expect(beaconsAt('/docsx')).toEqual([]);
  });

  it('every marketing page mounts both beacons, every other page none, so the guard is a scope and not an off switch', () => {
    // Anti-vacuity: every marketing entry is a real page, so the allow-list names no ghost.
    for (const route of MARKETING) expect(ALL_PAGES.map(routeOf), route).toContain(route);
    const silent = MARKETING.filter((route) => beaconsAt(route).length !== 2);
    expect(silent, 'a marketing page lost its analytics').toEqual([]);
    const loud = ALL_PAGES.map(routeOf).filter((route) => !MARKETING.includes(route) && beaconsAt(route).length > 0);
    expect(loud, 'a page outside the marketing list reports').toEqual([]);
  });

  it('no beacon on the X sign-in pages, the wallet demo, the sign-in mock, the tools or a 404, and no event of theirs is reported', () => {
    for (const path of [...SIGN_IN_AND_TOOLS, '/x', '/x/', '/x/login/', '/sdk-demo/', '/admin/', '/no-such-page', '/r2']) {
      expect(beaconsAt(path), `a beacon mounts at ${path}`).toEqual([]);
    }
    beaconsAt('/docs');
    for (const filter of [seen.analyticsProps.at(-1)?.beforeSend, seen.speedProps.at(-1)?.beforeSend] as ((e: { type: string; url: string }) => { url: string } | null)[]) {
      for (const path of [...SIGN_IN_AND_TOOLS, '/no-such-page']) {
        expect(filter({ type: 'pageview', url: `https://styx.cash${path}?code=AAAA&state=BBBB` }), `an event for ${path} was let through`).toBeNull();
      }
    }
  });

  it('no page that handles a wallet is a marketing page', () => {
    // Anti-vacuity: the walker finds the wallet pages known today.
    for (const route of ['/', '/app', '/claim', '/r', '/sdk-demo', '/dev/panels', '/embed/sample-integrator']) {
      expect(WALLET_ROUTES, route).toContain(route);
    }
    expect(WALLET_ROUTES).not.toContain('/docs');
    expect(WALLET_ROUTES.filter((route) => MARKETING.includes(route)), 'a marketing page handles a wallet').toEqual([]);
    expect(WALLET_ROUTES.filter((route) => beaconsAt(route).length > 0), 'a wallet page reports').toEqual([]);
  });

  it('an unknown pathname mounts nothing', () => {
    // `usePathname()` is null outside the App Router. A guard that cannot tell
    // where it is has to assume the private answer.
    expect(beaconsAt(null)).toEqual([]);
  });

  it('no beacon mounts on an SDK frame, and no event of one is reported', () => {
    for (const route of EMBED_ROUTES) expect(ALL_PAGES.map(routeOf), route).toContain(route);
    for (const path of ['/embed', '/embed/', '/embed/loofta', '/embed/test/', '/embed/pair', '/embed/x/y']) expect(beaconsAt(path), `a beacon mounts at ${path}`).toEqual([]);
    // /embedded is no marketing page either: silent since the allow-list (ipkeep-2026-10-19).
    expect(beaconsAt('/embedded')).toEqual([]);
    beaconsAt('/docs');
    for (const filter of [seen.analyticsProps.at(-1)?.beforeSend, seen.speedProps.at(-1)?.beforeSend] as ((e: { type: string; url: string }) => { url: string } | null)[]) {
      expect(filter({ type: 'pageview', url: 'https://styx.cash/embed/loofta' })).toBeNull();
    }
  });

  it('no beacon mounts on a page a payment link opens, and no event reports a fragment', () => {
    // Anti-vacuity: both pages exist, so the exclusion is about real routes.
    for (const route of LINK_ROUTES) expect(ALL_PAGES.map(routeOf), route).toContain(route);
    // the X lock's popup (founder 2026-10-17): a locked link's lock id and salt in /x/login's fragment, X's code in
    // /x/callback's query
    for (const path of ['/pay', '/pay/', '/claim', '/claim/', '/r', '/r/', '/x/login', '/x/callback', '/x/callback/']) {
      expect(beaconsAt(path), `a beacon mounts at ${path}`).toEqual([]);
    }
    beaconsAt('/docs');
    for (const filter of [seen.analyticsProps.at(-1)?.beforeSend, seen.speedProps.at(-1)?.beforeSend] as ((e: {
      type: string;
      url: string;
    }) => { url: string } | null)[]) {
      expect(filter({ type: 'pageview', url: 'https://styx.cash/pay#request=AAAA' })).toBeNull();
      expect(filter({ type: 'pageview', url: 'https://styx.cash/claim#styx-claim:AAAA' })).toBeNull();
      expect(filter({ type: 'pageview', url: 'https://styx.cash/r#AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' })).toBeNull();
      expect(filter({ type: 'pageview', url: 'https://styx.cash/x/login#i=loofta&l=AAAA&t=AAAA&p=AAAA' })).toBeNull();
      expect(filter({ type: 'pageview', url: 'https://styx.cash/x/callback?state=s&code=c' })).toBeNull();
      // a script that kept a fragment past a client-side navigation still reports none
      expect(filter({ type: 'pageview', url: 'https://styx.cash/docs#request=AAAA' })?.url).toBe('https://styx.cash/docs');
    }
  });

  /**
   * The mount is not the whole story. Both scripts are injected once and STAY
   * in the page: a visitor who lands on `/docs` and follows the header link to
   * `/` by client-side navigation arrives on the pay app with both scripts
   * already loaded, and unmounting a React component does not unload a script.
   * Both packages take a `beforeSend` filter, and the guard hands them one that
   * drops any event whose URL is a pay route. What the remote script does with
   * it is Vercel's code and is NOT measured here; what is measured is that the
   * filter exists and answers correctly.
   */
  it('hands both beacons a filter that drops an event for a pay route', () => {
    beaconsAt('/docs');
    const filters = [seen.analyticsProps.at(-1)?.beforeSend, seen.speedProps.at(-1)?.beforeSend];
    expect(filters.map((f) => typeof f), 'a beacon is mounted with no beforeSend filter').toEqual([
      'function',
      'function',
    ]);
    for (const filter of filters as ((e: { type: string; url: string }) => unknown)[]) {
      for (const route of PAY_ROUTES) {
        const event = { type: 'pageview', url: `https://styx.cash${route}?treasury=1#app` };
        expect(filter(event), `an event for ${route} was let through`).toBeNull();
      }
      expect(filter({ type: 'pageview', url: 'https://styx.cash/app/settings' })).toBeNull();
      expect(filter({ type: 'pageview', url: '/app' }), 'a relative pay URL was let through').toBeNull();
      expect(filter({ type: 'pageview', url: 'http://' }), 'an unreadable URL was let through').toBeNull();
      expect(filter({ type: 'pageview' } as never), 'an event with no URL was let through').toBeNull();
      const docs = { type: 'pageview', url: 'https://styx.cash/docs' };
      expect(filter(docs), 'the filter drops everything, so it proves nothing').toBe(docs);
    }
  });

  it('the guard is the only file that mounts the beacons', () => {
    // Anti-vacuity: if the guard did not import them, every assertion above
    // would pass while no analytics existed anywhere and the test measured
    // nothing about scoping.
    const code = codeOf(GUARD);
    expect(code).toMatch(/from\s+['"]@vercel\/analytics/);
    expect(code).toMatch(/from\s+['"]@vercel\/speed-insights/);
  });
});
