import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * /dev/panels (the design preview, with the hold's screens on a stand-in wallet) must not exist in a production
 * build: security review N1 of the hold lane, repair of 2026-11-19. No production build is made here; the guard is
 * held by reading the route's page and by running it under both values of NODE_ENV.
 */

const loaded = vi.hoisted(() => ({ preview: 0 }));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw Object.assign(new Error('NEXT_NOT_FOUND'), { digest: 'NEXT_NOT_FOUND' });
  },
}));
vi.mock('@/app/dev/panels/PanelsPreview', () => {
  loaded.preview += 1;
  return { default: () => null };
});

const DIR = join(__dirname, '..', '..', 'app', 'dev', 'panels');
const page = readFileSync(join(DIR, 'page.tsx'), 'utf8');
const code = page.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  loaded.preview = 0;
});

describe('/dev/panels is a development route only', () => {
  it('the page is a server component whose only way to the preview is a dynamic import inside the non-production branch', () => {
    expect(code).not.toMatch(/['"]use client['"]/);
    // one static import, and it is not the preview
    const statics = [...code.matchAll(/^\s*import\s+[^;]*?from\s*['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    expect(statics).toEqual(['next/navigation']);
    expect(code).not.toMatch(/\brequire\s*\(/);
    // the dynamic import, once, after the constant test and before the branch closes
    const dynamic = [...code.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
    expect(dynamic).toEqual(['./PanelsPreview']);
    const branch = code.match(/if \(process\.env\.NODE_ENV !== "production"\) \{([\s\S]*?)\n  \}/);
    expect(branch).not.toBeNull();
    expect(branch![1]).toContain('import("./PanelsPreview")');
    // outside that branch: the answer "not found", and nothing of the preview
    const outside = code.replace(branch![0], '');
    expect(outside).toMatch(/\bnotFound\(\);/);
    expect(outside).not.toMatch(/Preview\b.*import\(|import\([^)]*Preview/);
    expect(outside).not.toMatch(/HoldPreview/);
  });

  it('the preview files are client components: they guard nothing themselves, the page above does', () => {
    for (const f of ['PanelsPreview.tsx', 'HoldPreview.tsx']) expect(readFileSync(join(DIR, f), 'utf8')).toMatch(/^"use client";/);
  });

  it('in a production build the page answers "not found" and never loads the preview', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { default: PanelsPage } = await import('@/app/dev/panels/page');
    await expect(PanelsPage()).rejects.toMatchObject({ digest: 'NEXT_NOT_FOUND' });
    expect(loaded.preview).toBe(0);
  });

  it('in a development build it renders the preview', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const { default: PanelsPage } = await import('@/app/dev/panels/page');
    const el = (await PanelsPage()) as { type: unknown };
    expect(loaded.preview).toBe(1);
    expect(typeof el.type).toBe('function');
  });
});
