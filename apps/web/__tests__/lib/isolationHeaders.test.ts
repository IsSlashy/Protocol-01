import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

/**
 * D22 (run2 lane threads, 2026-11-09): the pages that prove are cross-origin isolated with Document-Isolation-Policy
 * (lib/isolation/headers.mjs), so the prover worker may use wasm threads; every other page, the partner's frame and
 * its pairing tab among them, keeps its headers and the single-thread prover. No page sends COOP or COEP: either would
 * break the Torus wallet's popup and iframe on /app (the reasons are in headers.mjs).
 *
 * The proving pages are derived from the import graph (the pages whose entries reach lib/v2/live/PayV2Live.tsx), so a
 * page that starts proving turns this red until it is isolated or named here as left out. The rules are read the way
 * Next compiles them (buildCustomRoute), as in frameHeaders.test.ts.
 */

const require = createRequire(import.meta.url);
const { buildCustomRoute } = require('next/dist/lib/build-custom-route') as {
  buildCustomRoute: (type: 'header', route: unknown) => { regex: string };
};

type Rule = { source: string; headers: { key: string; value: string }[] };

const WEB = path.resolve(__dirname, '../..');

async function rules(): Promise<Rule[]> {
  const { default: config } = await import('../../next.config.mjs');
  return (await config.headers!()) as Rule[];
}

function effective(all: Rule[], pathname: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const rule of all) {
    if (!new RegExp(buildCustomRoute('header', rule).regex).test(pathname)) continue;
    for (const h of rule.headers) out.set(h.key.toLowerCase(), h.value);
  }
  return out;
}

// ── the pages that prove: the import graph (the walker of analyticsScope.test.ts, reduced) ──────────────────────

const EXTENSIONS = ['', '.tsx', '.ts', '.jsx', '.js', '.mjs', '/index.tsx', '/index.ts', '/index.js'];

function resolveImport(from: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith('@/')) base = path.join(WEB, spec.slice(2));
  else if (spec.startsWith('.')) base = path.resolve(path.dirname(from), spec);
  else return null;
  for (const ext of EXTENSIONS) {
    const candidate = base + ext;
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

const importCache = new Map<string, string[]>();
function importsOf(file: string): string[] {
  const cached = importCache.get(file);
  if (cached) return cached;
  const code = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const specs = new Set<string>();
  for (const re of [
    /\bimport\s+(?!type\b)[^'"();]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /\bexport\s+(?!type\b)[^'"();]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]) for (const m of code.matchAll(re)) specs.add(m[1]!);
  const out = [...specs].map((s) => resolveImport(file, s)).filter((x): x is string => x !== null);
  importCache.set(file, out);
  return out;
}

function reaches(entry: string, target: string): boolean {
  const stack = [entry];
  const seen = new Set<string>();
  while (stack.length > 0) {
    const f = stack.pop()!;
    if (f === target) return true;
    if (seen.has(f) || !/\.(tsx?|jsx?|mjs)$/.test(f)) continue;
    seen.add(f);
    stack.push(...importsOf(f));
  }
  return false;
}

function pagesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name.startsWith('_') || name === 'api') continue;
      out.push(...pagesUnder(full));
    } else if (/^page\.(tsx|ts|jsx|js)$/.test(name)) out.push(full);
  }
  return out;
}

/** `app/(pay)/app/page.tsx` -> `/app`; `[integrator]` -> `sample-integrator` */
function routeOf(page: string): string {
  const segs = path.relative(path.join(WEB, 'app'), path.dirname(page)).split(path.sep)
    .filter((s) => s.length > 0 && !/^\(.*\)$/.test(s))
    .map((s) => s.replace(/^\[+\.{0,3}(.+?)\]+$/, 'sample-$1'));
  return '/' + segs.join('/');
}

function entriesFor(page: string): string[] {
  const entries = [page];
  const appRoot = path.join(WEB, 'app');
  for (let dir = path.dirname(page); dir.startsWith(appRoot); dir = path.dirname(dir)) {
    for (const name of ['layout.tsx', 'layout.ts', 'template.tsx', 'template.ts']) {
      const f = path.join(dir, name);
      if (existsSync(f)) entries.push(f);
    }
    if (dir === appRoot) break;
  }
  return entries;
}

const PROVER = path.join(WEB, 'lib/v2/live/PayV2Live.tsx');
const ALL_PAGES = pagesUnder(path.join(WEB, 'app'));
const ALL_ROUTES = ALL_PAGES.map(routeOf);
const PROVING = ALL_PAGES.filter((p) => entriesFor(p).some((e) => reaches(e, PROVER))).map(routeOf).sort();
const isEmbed = (p: string) => p === '/embed' || p.startsWith('/embed/');

describe('cross-origin isolation of the pages that prove (D22)', () => {
  it('the import graph finds the pages that mount the prover', () => {
    expect(ALL_ROUTES.length).toBeGreaterThan(30);
    expect(PROVING).toEqual(['/', '/app', '/embed/pair', '/embed/sample-integrator']);
  });

  it('every proving page outside /embed is isolated, /app with every path below it', async () => {
    const all = await rules();
    for (const p of [...PROVING.filter((r) => !isEmbed(r)), '/app/', '/app/settings', '/app/a/b']) {
      expect(effective(all, p).get('document-isolation-policy'), p).toBe('isolate-and-credentialless');
    }
  });

  it('no other page is isolated: the partner frame, its pairing tab, the link pages, the X popup, the rest', async () => {
    const all = await rules();
    const others = [
      ...ALL_ROUTES.filter((r) => r !== '/' && r !== '/app'),
      '/embed/loofta', '/embed/loofta-concept', '/embed/test', '/embed/v2/styx.js', '/x/login', '/x/callback',
      '/pay', '/claim', '/r', '/apps', '/app-x', '/appx', '/api/v2/read', '/api/v2/relay', '/_next/static/chunks/a.js',
      '/favicon.ico', '/does-not-exist', '/docs', '/whitepaper',
    ];
    expect(others).toEqual(expect.arrayContaining(['/embed/pair', '/embed/sample-integrator']));
    for (const p of others) {
      expect(effective(all, p).has('document-isolation-policy'), p).toBe(false);
    }
  });

  it('no page sends COOP or COEP: the Torus wallet popup and iframe on /app must keep working', async () => {
    const keys = (await rules()).flatMap((r) => r.headers.map((h) => h.key.toLowerCase()));
    expect(keys).not.toContain('cross-origin-opener-policy');
    expect(keys).not.toContain('cross-origin-embedder-policy');
    expect(keys).not.toContain('cross-origin-opener-policy-report-only');
    expect(keys).not.toContain('cross-origin-embedder-policy-report-only');
    // the reason stands while the Torus adapter is listed
    expect(readFileSync(path.join(WEB, 'components/WalletProvider.tsx'), 'utf8')).toMatch(/new TorusWalletAdapter\(\)/);
  });

  it('no isolated page mounts the locked-link claim: its X sign-in popup reads its opener synchronously', async () => {
    // components/xlock/XPopup.tsx sameOriginOpener() reads opener.location.origin; an isolated opener sits in another
    // agent cluster than the popup, so that read throws and /x/login refuses to start (Chrome 156, 2026-11-09,
    // logs/run2/threads/p3.out: w2-iso xlockOpenerCheck "threw SecurityError", w2-noiso true). /r and the partner
    // frame mount it today, neither isolated. An import is caught here; a client-side link from / or /app to /r is not.
    const all = await rules();
    const claim = path.join(WEB, 'components/xlock/LockedLinkClaim.tsx');
    const isolated = ALL_PAGES.filter((p) => effective(all, routeOf(p)).has('document-isolation-policy'));
    expect(isolated.map(routeOf).sort()).toEqual(['/', '/app']);
    for (const page of isolated) expect(entriesFor(page).some((e) => reaches(e, claim)), routeOf(page)).toBe(false);
    // the walker does see it where it is mounted
    const mounting = ALL_PAGES.filter((p) => entriesFor(p).some((e) => reaches(e, claim))).map(routeOf).sort();
    expect(mounting).toEqual(['/embed/sample-integrator', '/r']);
  });

  it('the header and its value are the ones the browser reads, and the frame rules stay as they were', async () => {
    const all = await rules();
    const iso = all.filter((r) => r.headers.some((h) => h.key === 'Document-Isolation-Policy'));
    expect(iso.map((r) => r.source)).toEqual(['/', '/app/:path*']);
    for (const r of iso) expect(r.headers).toEqual([{ key: 'Document-Isolation-Policy', value: 'isolate-and-credentialless' }]);
    expect(effective(all, '/app').get('x-frame-options')).toBe('DENY');
    expect(effective(all, '/').get('content-security-policy')).toBe("frame-ancestors 'none'");
  });
});
