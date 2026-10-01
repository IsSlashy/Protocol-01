import { describe, expect, it } from 'vitest';
import {
  buildEdge,
  buildVeil,
  COVER_DEEP,
  coverColor,
  EDGE_ROWS,
  edgeRows,
  WHOLE_COVER,
  type VeilAnchor,
} from '@/app/_styx/veil/veil';
import {
  boatScreenBox,
  frameScreenBox,
  HERO_PLACEMENT,
  sceneLayout,
} from '@/app/_styx/scene/layout';
import { projectToNdc } from '@/app/_styx/scene/math';
import { CALM_PLACEMENT } from '@/app/_styx/scene/calm';

/**
 * What the port added to Spizz's veil and layout: the paper tone, the frame
 * shape for the ground behind the app, thinner edges between sections, a
 * floor that is not a whole number of rows, the framing of the calm river,
 * and the poster's box.
 */

const covered = (cells: ReturnType<typeof buildVeil>) =>
  cells.flat().filter((cell) => cell.covered).length / cells.flat().length;

describe('the veil, as ported', () => {
  it('is our paper deep inside the cover, so the floor fades into the page with no seam', () => {
    expect(coverColor(1)).toBe(`rgb(${COVER_DEEP.join(',')})`);
    expect(COVER_DEEP).toEqual([234, 231, 223]);
  });

  it('draws only a ragged frame around its anchors when the landing fields are off', () => {
    const panel: VeilAnchor = { x: 0.3, y: 0.3, width: 0.4, height: 0.4 };
    const frame = buildVeil(40, 25, [panel], [], 0, { fields: false });
    // The panel itself is covered.
    expect(frame[12][20].covered).toBe(true);
    // The corners, far from any anchor, are open: no field of cover there.
    expect(frame[1][1].covered).toBe(false);
    expect(frame[23][38].covered).toBe(false);
    // And it covers less than the landing's shape does over the same box.
    expect(covered(frame)).toBeLessThan(covered(buildVeil(40, 25, [panel])));
  });

  it('covers the whole screen but a stepped window when the cover is whole and held to a box (the head of /app)', () => {
    const cols = 45;
    const rows = 20;
    const within: VeilAnchor = { x: 0.6, y: 0.1, width: 0.38, height: 0.8 };
    const core: VeilAnchor = { x: 0.67, y: 0.25, width: 0.24, height: 0.5 };
    const cells = buildVeil(cols, rows, [], [core], 0, { fields: false, base: WHOLE_COVER, within });
    const inBox = (col: number, row: number) =>
      col >= Math.ceil(within.x * cols) &&
      col + 1 <= Math.floor((within.x + within.width) * cols) &&
      row >= Math.ceil(within.y * rows) &&
      row + 1 <= Math.floor((within.y + within.height) * rows);
    let open = 0;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        if (cells[row][col].covered) continue;
        open += 1;
        // Nothing opens outside the window's box, not even a cell its edge cuts through.
        expect(inBox(col, row), `open at ${col},${row}`).toBe(true);
      }
    }
    // The core is open, whole.
    for (let row = Math.ceil(core.y * rows); row < Math.floor((core.y + core.height) * rows); row++) {
      for (let col = Math.ceil(core.x * cols); col < Math.floor((core.x + core.width) * cols); col++) {
        expect(cells[row][col].covered).toBe(false);
      }
    }
    // And the band between the core and the box breaks up: some of it open, some of it covered.
    const coreCells = (Math.floor((core.x + core.width) * cols) - Math.ceil(core.x * cols)) *
      (Math.floor((core.y + core.height) * rows) - Math.ceil(core.y * rows));
    expect(open).toBeGreaterThan(coreCells);
    // Far from the window the cover is whole: the left half of the screen.
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < 20; col++) expect(cells[row][col].covered).toBe(true);
    }
  });

  it('leaves no lone opening in a whole cover: every open cell is reached from a clearing', () => {
    const core: VeilAnchor = { x: 0.4, y: 0.3, width: 0.2, height: 0.4 };
    const cells = buildVeil(60, 30, [], [core], 0, { fields: false, base: WHOLE_COVER });
    const seen = cells.map((line) => line.map(() => false));
    const queue: [number, number][] = [[Math.floor(15), Math.floor(30)]];
    seen[15][30] = true;
    for (let i = 0; i < queue.length; i++) {
      const [r, c] = queue[i];
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          const next = cells[r + dr]?.[c + dc];
          if (!next || next.covered || seen[r + dr][c + dc]) continue;
          seen[r + dr][c + dc] = true;
          queue.push([r + dr, c + dc]);
        }
      }
    }
    const open = cells.flat().filter((cell) => !cell.covered).length;
    expect(queue.length).toBe(open);
  });

  it('rounds a floor that is not a whole number of rows up, instead of failing on it', () => {
    const cells = buildVeil(20, 12, [], [], 3.4);
    expect(cells).toHaveLength(12 + 4);
    expect(cells.at(-1)!.every((cell) => cell.covered)).toBe(true);
  });
});

describe('the edge between paper and ink', () => {
  it('keeps the footer edge Spizz drew by default', () => {
    expect(edgeRows()).toBe(EDGE_ROWS);
    expect(buildEdge(30)).toHaveLength(EDGE_ROWS);
  });

  it('draws thinner edges, solid on top and open at the bottom, breaking up differently per seed', () => {
    const thin = buildEdge(60, { solid: 1, ragged: 2 });
    expect(thin).toHaveLength(edgeRows({ solid: 1, ragged: 2 }));
    expect(thin[0].every((cell) => cell.covered)).toBe(true);
    expect(thin.at(-1)!.every((cell) => !cell.covered)).toBe(true);
    const pattern = (seed: number) =>
      buildEdge(60, { seed })
        .map((line) => line.map((cell) => (cell.covered ? '#' : '.')).join(''))
        .join('/');
    expect(pattern(1)).not.toBe(pattern(2));
    expect(pattern(0)).toBe(pattern(0));
  });
});

describe('the scene’s framings', () => {
  it('puts the poster where the live clip will be: the box the page’s CSS gives it', () => {
    // styx-scene.css: size min(70cqh, 114.86cqw), centred, top 76cqh - 0.68 of the size. The CSS box is square
    // and flat; the clip seen through the camera's slight pitch is within 1% of the stage's height of it.
    for (const aspect of [16 / 9, 16 / 10, 4 / 3, 1, 375 / 812]) {
      const box = frameScreenBox(aspect);
      const size = Math.min(0.7, 1.1486 * aspect);
      expect(Math.abs(box.height - size)).toBeLessThan(0.01);
      expect(Math.abs(box.width * aspect - size)).toBeLessThan(0.01);
      expect(Math.abs(box.y - (0.76 - 0.68 * size))).toBeLessThan(0.01);
      expect(box.x + box.width / 2).toBeCloseTo(0.5, 5);
    }
  });

  it('keeps the landing’s framing by default, and the boat inside its clip', () => {
    const landing = sceneLayout(16 / 9);
    const explicit = sceneLayout(16 / 9, HERO_PLACEMENT);
    expect(Array.from(landing.viewProj)).toEqual(Array.from(explicit.viewProj));
    const boat = boatScreenBox(16 / 9);
    const clip = frameScreenBox(16 / 9);
    expect(boat.x).toBeGreaterThan(clip.x);
    expect(boat.x + boat.width).toBeLessThan(clip.x + clip.width);
  });

  it('raises the calm river’s horizon, so the margins around the app show water', () => {
    const { viewProj, eye } = sceneLayout(16 / 9, CALM_PLACEMENT);
    const [, y] = projectToNdc(viewProj, [0, eye[1], -1e4]);
    expect((1 - y) / 2).toBeCloseTo(CALM_PLACEMENT.horizonFromTop, 3);
    expect(CALM_PLACEMENT.horizonFromTop).toBeLessThan(HERO_PLACEMENT.horizonFromTop);
  });
});
