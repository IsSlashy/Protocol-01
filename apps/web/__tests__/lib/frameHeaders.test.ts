import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

/**
 * widget-2026-10-16, step 0: no other site may frame a page of ours. Before this, styx.cash sent neither
 * frame-ancestors nor X-Frame-Options, so any page could frame /app (a send from the private balance needs no wallet
 * signature) or a pre-filled /pay link and steer the clicks.
 *
 * The rules are read the way Next compiles them (buildCustomRoute, the same regex the routes manifest carries), and
 * when several rules match one path the last one wins, as Next documents for headers().
 */

const require = createRequire(import.meta.url);
const { buildCustomRoute } = require('next/dist/lib/build-custom-route') as {
  buildCustomRoute: (type: 'header', route: unknown) => { regex: string };
};

type Rule = { source: string; headers: { key: string; value: string }[] };

async function rules(): Promise<Rule[]> {
  const { default: config } = await import('../../next.config.mjs');
  return (await config.headers!()) as Rule[];
}

/** The headers a path ends up with: each matching rule in order, a later one overriding the same key. */
function effective(all: Rule[], pathname: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const rule of all) {
    if (!new RegExp(buildCustomRoute('header', rule).regex).test(pathname)) continue;
    for (const h of rule.headers) out.set(h.key.toLowerCase(), h.value);
  }
  return out;
}

/** Every page directory under app/, with route groups and private folders resolved the way the router does. */
function appRoutes(dir = path.resolve(__dirname, '../../app'), prefix = ''): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (!statSync(full).isDirectory() || name.startsWith('_')) continue;
    const segment = name.startsWith('(') ? '' : `/${name.replace(/^\[+\.{0,3}|\]+$/g, '') || 'x'}`;
    const here = `${prefix}${segment}`;
    if (here) out.push(here);
    out.push(...appRoutes(full, here));
  }
  return out;
}

const SAMPLE = [
  '/',
  '/app',
  '/pay',
  '/claim',
  '/explorer',
  '/whitepaper',
  '/api/v2/read',
  '/_next/static/chunks/main.js',
  '/favicon.ico',
  '/does-not-exist',
];

describe('anti-framing headers', () => {
  it('every page and API route forbids framing by any site', async () => {
    const all = await rules();
    const paths = [...new Set([...SAMPLE, ...appRoutes()])];
    expect(paths.length).toBeGreaterThan(40);
    for (const p of paths) {
      const h = effective(all, p);
      expect(h.get('content-security-policy'), p).toBe("frame-ancestors 'none'");
      expect(h.get('x-frame-options'), p).toBe('DENY');
    }
  });

  it('the header names are the ones browsers read', async () => {
    const keys = (await rules()).flatMap((r) => r.headers.map((h) => h.key));
    expect(keys).toContain('Content-Security-Policy');
    expect(keys).toContain('X-Frame-Options');
  });
});
