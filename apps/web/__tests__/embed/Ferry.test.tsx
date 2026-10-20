import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render } from '@testing-library/react';
import { Ferry } from '@/components/embed/Ferry';

/**
 * framedesign-2026-10-20 (founder): the ferryman of every wait. The figure and the boat one path, the oar its own
 * stroke from the hands, three ripples; a loop of 2 to 3 s that stands still with reduced motion; its glow an SVG
 * filter inside its own box (a CSS shadow would paint outside it, over the confirm the gate watches); tiny.
 */

const dir = join(__dirname, '../../components/embed');
const css = readFileSync(join(dir, 'ferry.css'), 'utf8');
const tsx = readFileSync(join(dir, 'Ferry.tsx'), 'utf8');

describe('the ferryman (components/embed/Ferry.tsx)', () => {
  it('one hidden drawing: the figure and boat, the oar apart from them, three ripples, at the height asked', () => {
    const { container } = render(<Ferry size="1.75rem" />);
    const svg = container.querySelector('svg')!;
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(svg.getAttribute('focusable')).toBe('false');
    expect(svg.style.height).toBe('1.75rem');
    expect(svg.querySelector('.ferry-boat > path')).not.toBeNull();
    // the oar is its own stroke inside the boat's group, so it pitches with the boat and rows on its own
    const oar = svg.querySelector('.ferry-boat > line.ferry-oar')!;
    expect(oar).not.toBeNull();
    expect([oar.getAttribute('x1'), oar.getAttribute('y1')]).toEqual(['48', '22.4']);
    expect(svg.querySelectorAll('.ferry-ripple')).toHaveLength(3);
    expect(container.textContent).toBe('');
  });

  it('each one glows through its own filter, inside its own box', () => {
    const { container } = render(
      <>
        <Ferry />
        <Ferry />
      </>,
    );
    const ids = [...container.querySelectorAll('filter')].map((f) => f.id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) {
      expect(id).toMatch(/^[\w-]+$/);
      expect(container.querySelectorAll(`[filter="url(#${id})"]`)).toHaveLength(1);
    }
  });

  it('the loop: boat, oar and ripples move in 2 to 3 s; reduced motion stops all three', () => {
    const loops = [...css.matchAll(/animation:\s*ferry-[\w-]+\s+([\d.]+)s/g)].map((m) => Number(m[1]));
    expect(loops).toHaveLength(3);
    for (const s of loops) expect(s >= 2 && s <= 3).toBe(true);
    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(reduced.length).toBeLessThan(css.length);
    for (const part of ['.ferry-boat', '.ferry-oar', '.ferry-ripple']) expect(reduced).toContain(part);
    expect(reduced).toMatch(/animation:\s*none/);
  });

  it('nothing painted outside its box: no CSS filter or shadow on it', () => {
    expect(css).not.toMatch(/(^|[;{\s])filter\s*:/);
    expect(css).not.toMatch(/drop-shadow|box-shadow/);
  });

  it('tiny: the drawing under 1.5 KB, the component under 4 KB', () => {
    const figure = /const FIGURE =\s*"([^"]+)"/.exec(tsx)![1];
    expect(figure.length).toBeLessThan(1536);
    expect(Buffer.byteLength(tsx)).toBeLessThan(4096);
  });
});
