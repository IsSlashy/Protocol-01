import { CELL, DISC, POOL, type Box } from "../veil/pool";
import { shadeCover, type VeilCell } from "../veil/veil";

/*
 * The shape of the v2 pool diagram (PoolDiagramV2.tsx), on the same cells and the same disc as the v1 one
 * (veil/pool.ts), with the story's own doors: three deposit boxes over the disc, each with its own channel into it
 * (the two side ones step down diagonally into the disc's shoulders), and one box below for the receiver, wide
 * enough for its note. Everything stays on the 30-unit cells so the cover's gradient wraps the whole shape.
 */

export type Point = readonly [number, number];

/** The deposit boxes' row: two cells high, two cells of channel above the disc. */
const ROW_TOP = DISC.top - 4 * CELL;
const ROW_BOTTOM = ROW_TOP + 2 * CELL;
/** Left to right; the side boxes three cells wide, the middle one four, one cell of cover between them. */
const SIDE_LEFT = DISC.left - 2 * CELL;
const mirror = (x: number) => 2 * POOL.cx - x;

export interface Door {
  box: Box;
  /** The channel's cells, as rectangles. */
  channel: Box[];
  /** The path a deposit takes: out of the box, to the disc's edge (the mouth), a cell inside. */
  path: readonly [Point, Point, Point];
}

/** The side channels: three steps two cells wide, down and in, ending at the disc's shoulder. */
function steps(side: 1 | -1): Box[] {
  return [0, 1, 2].map((i) => {
    const x = SIDE_LEFT + i * CELL;
    return { x: side === 1 ? x : mirror(x + 2 * CELL), y: ROW_BOTTOM + i * CELL, width: 2 * CELL, height: CELL };
  });
}

/** The diagonal down the middle of the left steps, from just under the box to a cell inside the disc. */
const LEFT_PATH: readonly [Point, Point, Point] = [
  [SIDE_LEFT + CELL, ROW_BOTTOM + CELL / 2],
  [SIDE_LEFT + CELL + 2.5 * CELL, DISC.top + CELL],
  [SIDE_LEFT + CELL + 3.2 * CELL, DISC.top + 1.7 * CELL],
];
const mirrored = (path: readonly [Point, Point, Point]) => path.map(([x, y]) => [mirror(x), y] as Point) as unknown as readonly [Point, Point, Point];

export const DOORS: readonly Door[] = [
  { box: { x: SIDE_LEFT, y: ROW_TOP, width: 3 * CELL, height: 2 * CELL }, channel: steps(1), path: LEFT_PATH },
  {
    box: { x: POOL.cx - 2 * CELL, y: ROW_TOP, width: 4 * CELL, height: 2 * CELL },
    channel: [{ x: POOL.cx - CELL, y: ROW_BOTTOM, width: 2 * CELL, height: 2 * CELL }],
    path: [
      [POOL.cx, ROW_BOTTOM + 14],
      [POOL.cx, DISC.top],
      [POOL.cx, DISC.top + CELL],
    ],
  },
  { box: { x: mirror(SIDE_LEFT + 3 * CELL), y: ROW_TOP, width: 3 * CELL, height: 2 * CELL }, channel: steps(-1), path: mirrored(LEFT_PATH) },
];

/** The receiver's channel and box, below the disc; the box eight cells wide, the disc's width. */
export const OUT_CHANNEL: Box = { x: POOL.cx - CELL, y: DISC.bottom, width: 2 * CELL, height: 2 * CELL };
export const RECEIVER: Box = { x: DISC.left, y: DISC.bottom + 2 * CELL, width: DISC.right - DISC.left, height: 2 * CELL };

/** Where the payment is born, a cell inside the bottom mouth; where it splits, in the channel; and the receiver's door. */
export const BIRTH: Point = [POOL.cx, DISC.bottom - CELL];
export const SPLIT: Point = [POOL.cx, DISC.bottom + 14];
export const PAY_IN: Point = [POOL.cx, RECEIVER.y - 8];
/** The change's curl: down beside the paid note, round, and back up through the mouth. */
export const CURL: readonly Point[] = [
  SPLIT,
  [POOL.cx + 8, DISC.bottom + 24],
  [POOL.cx + 18, DISC.bottom + 23],
  [POOL.cx + 23, DISC.bottom + 13],
  [POOL.cx + 21, DISC.bottom],
  [POOL.cx + 14, DISC.bottom - 14],
];

/** The cover's fade, as on the v1 diagram, and the grid: the whole shape and that many cells round it. */
const FADE = 3;
const BOUNDS = {
  left: SIDE_LEFT - FADE * CELL,
  right: mirror(SIDE_LEFT) + FADE * CELL,
  top: ROW_TOP - FADE * CELL,
  bottom: RECEIVER.y + RECEIVER.height + FADE * CELL,
};

/** The view: two cells of cover round the shape (one either side on a phone, to give the drawing room); 480 by 600 like the v1 view. */
export const VIEW = {
  left: SIDE_LEFT - 2 * CELL,
  top: ROW_TOP - 2 * CELL,
  width: mirror(SIDE_LEFT) - SIDE_LEFT + 4 * CELL,
  height: RECEIVER.y + RECEIVER.height + 2 * CELL - (ROW_TOP - 2 * CELL),
};
export const NARROW_VIEW = { ...VIEW, left: VIEW.left + CELL, width: VIEW.width - 2 * CELL };

/** Where the captions sit: the deposits' above their row, the two payment ones either side of the out channel. */
export const CAPTIONS = {
  deposits: [POOL.cx, ROW_TOP - 12] as Point,
  which: [OUT_CHANNEL.x - 10, DISC.bottom + 34] as Point,
  change: [OUT_CHANNEL.x + OUT_CHANNEL.width + 10, DISC.bottom + 34] as Point,
};

const within = (box: Box, x: number, y: number) => x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height;

export interface ShapeCell {
  x: number;
  y: number;
  open: boolean;
  depth: number;
}

/** The cells round the black: open on the disc, the channels and the boxes, the cover round them shaded as the veil is. */
export function shapeCells(): ShapeCell[] {
  const boxes = [...DOORS.flatMap((door) => [door.box, ...door.channel]), OUT_CHANNEL, RECEIVER];
  const cols = (BOUNDS.right - BOUNDS.left) / CELL;
  const rows = (BOUNDS.bottom - BOUNDS.top) / CELL;
  const grid: VeilCell[][] = [];
  for (let row = 0; row < rows; row++) {
    const line: VeilCell[] = [];
    for (let col = 0; col < cols; col++) {
      const x = BOUNDS.left + (col + 0.5) * CELL;
      const y = BOUNDS.top + (row + 0.5) * CELL;
      const open = Math.hypot(x - POOL.cx, y - POOL.cy) < POOL.r || boxes.some((box) => within(box, x, y));
      line.push({ covered: !open, depth: 1 });
    }
    grid.push(line);
  }
  shadeCover(grid, FADE);
  return grid.flatMap((line, row) =>
    line.map((cell, col) => ({ x: BOUNDS.left + col * CELL, y: BOUNDS.top + row * CELL, open: !cell.covered, depth: cell.depth })),
  );
}
