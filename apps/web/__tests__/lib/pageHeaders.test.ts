import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

/**
 * W-3 (audit 2026-12-04, plan C8): every page says no referrer, no type sniffing, and switches off the device
 * features it does not use; the script and connect policy is sent report-only (measured, not enforced yet). The
 * rules are read the way Next compiles them, a later rule overriding the same key, like frameHeaders.test.ts.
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
function effective(all: Rule[], pathname: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const rule of all) {
    if (!new RegExp(buildCustomRoute('header', rule).regex).test(pathname)) continue;
    for (const h of rule.headers) out.set(h.key.toLowerCase(), h.value);
  }
  return out;
}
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
const PATHS = ['/', '/app', '/pay', '/claim', '/enveloppes', '/r/abc', '/embed', '/embed/loofta', '/embed/v2/styx.js', '/api/v2/read', '/a/b/c/d'];

describe('page headers beyond anti-framing (W-3)', () => {
  it('every page and every sample path: no referrer, no sniffing, a permissions policy, a report-only policy', async () => {
    const all = await rules();
    const paths = [...new Set([...PATHS, ...appRoutes()])];
    expect(paths.length).toBeGreaterThan(20);
    for (const p of paths) {
      const h = effective(all, p);
      expect(h.get('referrer-policy'), p).toBe('no-referrer');
      expect(h.get('x-content-type-options'), p).toBe('nosniff');
      expect(h.get('permissions-policy'), p).toContain('geolocation=()');
      expect(h.get('content-security-policy-report-only'), p).toContain("script-src 'self' 'wasm-unsafe-eval'");
    }
  });

  it('the permissions policy switches off sensors, camera and microphone, and leaves hardware wallets their transports', async () => {
    const pp = effective(await rules(), '/app').get('permissions-policy')!;
    for (const f of ['camera', 'microphone', 'geolocation', 'display-capture', 'browsing-topics']) expect(pp).toContain(`${f}=()`);
    for (const f of ['usb', 'hid', 'bluetooth', 'serial', 'clipboard-write', 'publickey-credentials']) expect(pp).not.toContain(f);
    // every entry is "feature=()", nothing opened to another origin
    for (const part of pp.split(', ')) expect(part).toMatch(/^[a-z-]+=\(\)$/);
  });

  it('the measured policy opens nothing wide: no wildcard, no eval but the wasm one, no http, no inline script', async () => {
    const ro = effective(await rules(), '/enveloppes').get('content-security-policy-report-only')!;
    const d = new Map(ro.split('; ').map((x) => [x.split(' ')[0], x.split(' ').slice(1)] as const));
    expect(d.get('default-src')).toEqual(["'self'"]);
    expect(d.get('script-src')).toEqual(["'self'", "'wasm-unsafe-eval'"]);
    expect(d.get('connect-src')).toEqual(["'self'"]);
    expect(d.get('worker-src')).toEqual(["'self'", 'blob:']);
    expect(d.get('base-uri')).toEqual(["'none'"]);
    expect(d.get('form-action')).toEqual(["'none'"]);
    expect(d.get('object-src')).toEqual(["'none'"]);
    expect(ro).not.toMatch(/\*|'unsafe-eval'|http:|https:/);
    expect(d.get('script-src')).not.toContain("'unsafe-inline'");
  });

  it('the enforced policy key is still the anti-framing rule alone: this adds keys, it replaces none', async () => {
    const all = await rules();
    expect(effective(all, '/app').get('content-security-policy')).toBe("frame-ancestors 'none'");
    expect(effective(all, '/app').get('x-frame-options')).toBe('DENY');
    expect(effective(all, '/embed/loofta').get('content-security-policy')).toBe('frame-ancestors https://www.loofta.com');
    expect(effective(all, '/embed/v2/styx.js').get('access-control-allow-origin')).toBe('*');
    const mine = all.filter((r) => r.headers.some((h) => h.key === 'Referrer-Policy'));
    expect(mine).toHaveLength(1);
    expect(mine[0].headers.map((h) => h.key)).toEqual(['Referrer-Policy', 'X-Content-Type-Options', 'Permissions-Policy', 'Content-Security-Policy-Report-Only']);
  });
});
