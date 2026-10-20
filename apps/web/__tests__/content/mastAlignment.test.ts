import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Every content masthead reads as Spizz's cleaned ones (2026-10-19: the explorer, roadmap and SDK pages lost the
 * river's windows and the rule under the title; the founder asked on 2026-10-20 for every page to read the same).
 * ContentMast keeps its `waves` option, tested in ContentMast.test.tsx, but no page passes it, and the legal hero
 * draws neither the windows nor the rule. /card and /parcours keep their river: they are not mastheads.
 */
const APP = join(__dirname, '../../app');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.tsx$/.test(name) ? [p] : [];
  });
}

describe('the content mastheads, aligned', () => {
  const files = sources(APP).filter((f) => !f.includes(`${join('app', '_content')}`));

  // A `waves` prop anywhere in a file that renders a ContentMast (MastWaves takes `pattern`, and the /card and
  // /parcours sections carry `data-waves`, which the leading space or line start rules out).
  const passesWaves = (src: string) => src.includes('<ContentMast') && /(^|\s)waves=["{]/m.test(src);

  it('the check sees a `waves` prop, wherever it sits among the props (positive control)', () => {
    expect(passesWaves('<ContentMast\n  overline={<X />}\n  waves="corner"\n  title="T"\n/>')).toBe(true);
    expect(passesWaves('<ContentMast title="T" />\n<section data-waves="sides">')).toBe(false);
  });

  it('no page passes `waves` to a ContentMast', () => {
    const offenders = files.filter((f) => passesWaves(readFileSync(f, 'utf8')));
    expect(offenders.map((f) => relative(APP, f))).toEqual([]);
  });

  it('the masthead class has one look, so no page needs the old norule class', () => {
    expect(files.filter((f) => readFileSync(f, 'utf8').includes('cx-mast-norule')).map((f) => relative(APP, f))).toEqual([]);
  });

  it('the legal hero draws no river and no rule', () => {
    const src = readFileSync(join(APP, '_legal/LegalHero.tsx'), 'utf8');
    expect(src).not.toMatch(/import MastWaves|<MastWaves|data-waves=|className="[^"]*styx-hero-rule/);
  });

  it('a masthead without waves has no rule in the sheet; only the waves masthead keeps one', () => {
    const css = readFileSync(join(APP, '_content/content.css'), 'utf8');
    const base = css.match(/\n\.cx-mast-body \{([^}]*)\}/)?.[1] ?? '';
    expect(base).not.toMatch(/border-top/);
    expect(css).toMatch(/\.cx-mast\[data-waves\] \.cx-mast-body \{[^}]*border-top/);
  });
});
