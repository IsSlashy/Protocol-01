/**
 * Founder decision 2026-10-04 point 10 (e): the v2 relayer runs apart from the
 * site; if it goes down, styx.cash and the v1 flows keep working. Shown here two
 * ways: no v1 route or v1 library imports the v2 relayer or its service, and the
 * v2 routes answer 503 (never throw) when no relayer is configured.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const WEB = join(__dirname, '..', '..');
const V2_IMPORTS = [/@protocol-01\/pool-core\/relayer/, /@protocol-01\/pool-core\/server/, /lib\/v2\/service/];

/**
 * The module specifiers a source imports (`from '…'`, `import '…'`, `import('…')`, `require('…')`). fix-2026-10-11 (CI
 * red): the whole text was matched, so a comment of app/api/metrics/v2/route.ts that names lib/v2/service.ts (8ed836d4)
 * failed this check with no import of it.
 */
function importsOf(src: string): string[] {
  return [...src.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]);
}

function files(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    if (n === 'node_modules' || n === '.next') continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) files(p, out);
    else if (/\.(ts|tsx)$/.test(n) && !/\.test\.tsx?$/.test(n)) out.push(p);
  }
  return out;
}

describe('point 10 (e): the site and the v1 flows do not depend on the v2 relayer', () => {
  it('no route outside app/api/v2 and no v1 library imports the v2 relayer, its server or its service', () => {
    const scan = [...files(join(WEB, 'app')), ...files(join(WEB, 'lib', 'privacy'))].filter((p) => !relative(WEB, p).replace(/\\/g, '/').startsWith('app/api/v2/'));
    expect(scan.length).toBeGreaterThan(20);
    // the reader finds every import form, and only imports
    expect(importsOf(`import a from '@protocol-01/pool-core/relayer';\nimport '../lib/v2/service';\nconst b = await import("@protocol-01/pool-core/server");\nconst c = require('x/lib/v2/service');\n// lib/v2/service.ts, in a comment`)).toEqual(['@protocol-01/pool-core/relayer', '../lib/v2/service', '@protocol-01/pool-core/server', 'x/lib/v2/service']);
    const bad = scan.filter((p) => importsOf(readFileSync(p, 'utf8')).some((s) => V2_IMPORTS.some((re) => re.test(s))));
    expect(bad.map((p) => relative(WEB, p))).toEqual([]);
  });

  it('with no relayer configured the v2 service is null, so the v2 routes answer 503 and nothing else changes', async () => {
    const saved = { k: process.env.P01_V2_RELAYER_SECRET_KEY, u: process.env.P01_V2_RPC_URLS };
    delete process.env.P01_V2_RELAYER_SECRET_KEY; delete process.env.P01_V2_RPC_URLS;
    try {
      const { v2Service } = await import('./service');
      expect(v2Service()).toBeNull();
      const route = readFileSync(join(WEB, 'app', 'api', 'v2', 'relay', 'route.ts'), 'utf8');
      expect(route).toMatch(/if \(!s\) return NextResponse\.json\(\{ error: 'v2 relayer not configured' \}, \{ status: 503 \}\)/);
    } finally {
      if (saved.k !== undefined) process.env.P01_V2_RELAYER_SECRET_KEY = saved.k;
      if (saved.u !== undefined) process.env.P01_V2_RPC_URLS = saved.u;
    }
  });
});
