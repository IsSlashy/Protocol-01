import { describe, expect, it } from 'vitest';
import {
  TEXT_HALO,
  UNDER_QUERY,
  UNDER_ROOM_CELLS,
  wavesVeil,
  wavesWindows,
  type Box,
  type WavesGeometry,
} from '@/app/_content/wavesShape';
import { COVER_DEEP, COVER_EDGE } from '@/app/_styx/veil/veil';

/**
 * The waves of the content pages' mastheads (founder, 2026-09-30, from the
 * mockups in Protocol-01-HQ/frontends/redesign/wave-variants): pattern 1
 * ("corner", the sky at the top right, the waves at the bottom left) and
 * pattern 3 ("sides", a narrow band down each margin), and on a phone one
 * short band under the title. What is pinned: where each window goes, that no
 * window ever opens under a word, and that the cover under the words is the
 * paper's own shade, so the body text keeps its contrast.
 */

const CELL = 32;

/** A roadmap-like masthead at 1440: overline and a two-line title, a rule, the line on the left, a panel on the right. */
function roadmap(overrides: Partial<WavesGeometry> = {}): WavesGeometry {
  const head: Box[] = [
    { left: 160, top: 55, right: 468, bottom: 71 },
    { left: 160, top: 85, right: 407, bottom: 150 },
    { left: 160, top: 155, right: 620, bottom: 225 },
  ];
  const body: Box[] = [
    { left: 160, top: 327, right: 663, bottom: 350 },
    { left: 160, top: 357, right: 451, bottom: 380 },
    { left: 788, top: 323, right: 1280, bottom: 458 },
  ];
  return {
    width: 1440,
    height: 602,
    cell: CELL,
    text: [...head, ...body],
    head,
    bodyTop: 277,
    headBottom: 229,
    ...overrides,
  };
}

const overlaps = (a: Box, b: Box) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

describe('the corner pattern (1)', () => {
  it('opens the sky at the top right beside the title, and the waves at the bottom left under the words', () => {
    const g = roadmap();
    const { windows, layout } = wavesWindows('corner', g, false);
    expect(layout).toBe('full');
    expect(windows).toHaveLength(2);
    const [sky, waves] = windows;
    // The sky: right of the title with two cells to spare, from a cell under the top, above the side panel.
    expect(sky.left).toBeGreaterThanOrEqual(620 + 2 * CELL);
    expect(sky.left).toBeGreaterThanOrEqual(0.5 * g.width);
    expect(sky.top).toBe(CELL);
    expect(sky.bottom).toBeLessThanOrEqual(323 - CELL);
    // The waves: the left of the masthead, below the lowest word there, down to its foot.
    expect(waves.right).toBeLessThanOrEqual(0.55 * g.width);
    expect(waves.top).toBeGreaterThan(380);
    expect(waves.bottom).toBeGreaterThanOrEqual(g.height);
    for (const window of windows) for (const box of g.text) expect(overlaps(window, box)).toBe(false);
  });

  it('drops the sky where the title leaves too little room beside it', () => {
    const wide = { left: 160, top: 85, right: 1300, bottom: 225 };
    const g = roadmap({ head: [wide], text: [wide] });
    const { windows } = wavesWindows('corner', g, false);
    expect(windows).toHaveLength(1);
    expect(windows[0].left).toBeLessThan(0);
  });
});

describe('the side pattern (3)', () => {
  it('lays a band two or three cells wide in each margin, a cell clear of the words', () => {
    const g = roadmap();
    const { windows } = wavesWindows('sides', g, false);
    expect(windows).toHaveLength(2);
    const [left, right] = windows;
    expect(left.right).toBeLessThanOrEqual(160 - CELL);
    expect(left.right / CELL).toBeGreaterThanOrEqual(2);
    expect(left.right / CELL).toBeLessThanOrEqual(3);
    expect(right.left).toBeGreaterThanOrEqual(1280 + CELL);
    expect(g.width - right.left).toBeLessThanOrEqual(3 * CELL);
    for (const window of windows) for (const box of g.text) expect(overlaps(window, box)).toBe(false);
  });

  it('lays no band where a margin is too narrow for one, at the widths the band under the title takes over', () => {
    // At 1024 the words start 48 px from the edge: no margin holds a band.
    const text = [{ left: 48, top: 60, right: 976, bottom: 200 }];
    const g = { ...roadmap(), width: 1024, text, head: text };
    expect(wavesWindows('sides', g, false).windows).toHaveLength(0);
    expect(UNDER_QUERY.sides).toBe('(max-width: 1311px)');
    expect(UNDER_QUERY.corner).toBe('(max-width: 899px)');
  });
});

describe('the band under the title (phones)', () => {
  it('is three to four cells high, on the grid, inside the room reserved under the title', () => {
    // A phone: the title block, then the six cells of room content.css keeps under it, then the line and the panel.
    const head = [{ left: 20, top: 40, right: 330, bottom: 219 }];
    const body = [{ left: 20, top: 219 + UNDER_ROOM_CELLS * 24 + 40, right: 370, bottom: 600 }];
    const g: WavesGeometry = { width: 390, height: 640, cell: 24, text: [...head, ...body], head, bodyTop: 400, headBottom: 219 };
    const { windows, cores, layout } = wavesWindows('corner', g, true);
    expect(layout).toBe('under');
    expect(windows).toHaveLength(1);
    const [band] = windows;
    expect(band.top % 24).toBe(0);
    expect(band.top).toBeGreaterThan(219);
    expect(band.bottom - band.top).toBe(4 * 24);
    expect(band.bottom).toBeLessThanOrEqual(219 + UNDER_ROOM_CELLS * 24);
    expect(cores[0].bottom - cores[0].top).toBe(3 * 24);
    expect(band.left).toBeLessThan(0);
    expect(band.right).toBeGreaterThan(390);
  });

  it('leaves the words beside it alone (the docs contents column)', () => {
    const rail = { left: 48, top: 100, right: 304, bottom: 900 };
    const title = { left: 400, top: 120, right: 900, bottom: 200 };
    const g: WavesGeometry = { width: 1100, height: 700, cell: CELL, text: [rail, title], head: [title], bodyTop: null, headBottom: 204 };
    const { windows } = wavesWindows('sides', g, true);
    expect(windows).toHaveLength(1);
    expect(windows[0].left).toBeGreaterThanOrEqual(304 + CELL);
    expect(overlaps(windows[0], rail)).toBe(false);
  });
});

describe('the veil over the waves', () => {
  for (const pattern of ['corner', 'sides'] as const) {
    it(`${pattern}: opens only inside the windows, always their cores, never a cell of words`, () => {
      const g = roadmap();
      const w = wavesWindows(pattern, g, false);
      const cells = wavesVeil(g, w);
      const cellBox = (row: number, col: number): Box => ({
        left: col * CELL,
        top: row * CELL,
        right: (col + 1) * CELL,
        bottom: (row + 1) * CELL,
      });
      const inside = (outer: Box, box: Box) =>
        box.left >= outer.left && box.right <= outer.right && box.top >= outer.top && box.bottom <= outer.bottom;
      let open = 0;
      cells.forEach((line, row) =>
        line.forEach((cell, col) => {
          const box = cellBox(row, col);
          if (!cell.covered) {
            open++;
            expect(w.windows.some((window) => inside(window, box))).toBe(true);
            for (const text of g.text) expect(overlaps(box, text)).toBe(false);
          }
          if (w.cores.some((core) => inside(core, box)) && !g.text.some((text) => overlaps(box, text))) {
            expect(cell.covered).toBe(false);
          }
        }),
      );
      expect(open).toBeGreaterThan(10);
    });
  }

  it('keeps the cover under and next to the words at the paper, so faint and amber text keep 4.5:1', () => {
    const g = roadmap();
    const cells = wavesVeil(g, wavesWindows('corner', g, false));
    // The quietest text on these mastheads: the faint labels (ink at 60%) and the amber tag (#8a5a14).
    const lum = (rgb: readonly number[]) => {
      const [r, gg, b] = rgb.map((v) => {
        const c = v / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * gg + 0.0722 * b;
    };
    const contrast = (a: readonly number[], b: readonly number[]) => {
      const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m);
      return (x + 0.05) / (y + 0.05);
    };
    let checked = 0;
    cells.forEach((line, row) =>
      line.forEach((cell, col) => {
        const box = { left: col * CELL, top: row * CELL, right: (col + 1) * CELL, bottom: (row + 1) * CELL };
        if (!g.text.some((text) => overlaps(box, text))) return;
        checked++;
        expect(cell.covered).toBe(true);
        const ground = COVER_EDGE.map((edge, i) => edge + (COVER_DEEP[i] - edge) * cell.depth);
        const faint = ground.map((v) => 0.6 * 10 + 0.4 * v);
        expect(contrast(faint, ground)).toBeGreaterThanOrEqual(4.5);
        expect(contrast([138, 90, 20], ground)).toBeGreaterThanOrEqual(4.5);
      }),
    );
    expect(checked).toBeGreaterThan(20);
    expect(TEXT_HALO).toBeGreaterThanOrEqual(2);
  });
});
