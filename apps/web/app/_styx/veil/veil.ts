/**
 * The veil: a grid of cells laid over the scene. Covered cells hide it under the page's paper; open cells show it.
 * Ported from the front end Spizz made for Styx (styx-fe, commit 1369253); the cover is retoned from his cool grays
 * to our paper, and the frame shape and the edge's options are ours.
 *
 * A smooth shape (heavy at the top-left, a smaller patch at the bottom-right) plus noise, cut at a threshold and
 * quantised to cells, gives the blocky boundary. The text blocks are always covered; the ferryman's clearing is always
 * open; and any patch of cover that comes loose in the open, touching neither the screen's edge nor any text, is
 * dropped.
 */

export interface VeilAnchor {
  /** A box in fractions of the first screen: one to keep covered (text) or to keep open (the ferryman). */
  x: number
  y: number
  width: number
  height: number
}

export interface VeilCell {
  covered: boolean
  /** How far inside the cover the cell sits: 0 on the edge, 1 at FADE_CELLS from the nearest open cell. */
  depth: number
}

const THRESHOLD = 0.5
/** Two scales of noise: broad bays and headlands, and fine raggedness with stray cells. */
const NOISE_SCALE = 3.5
const NOISE_WEIGHT = 0.42
const GRAIN_SCALE = 1.6
const GRAIN_WEIGHT = 0.22
/** The cover is guaranteed this many cells beyond each text block, and falls off over this many more. */
const ANCHOR_MARGIN = 1
const ANCHOR_FALLOFF = 7
/** The cover recedes over this many cells around a clearing. */
const CLEARING_FALLOFF = 6
/** The gray fades from the edge to white over this many cells. */
const FADE_CELLS = 8
/**
 * The floor: below the first screen the cover is solid, fading from the scene's edge to white, the page's own colour,
 * so the page below carries on from the hero instead of cutting it off. FLOOR_HEIGHT is in CSS pixels: 6 rows of
 * 32 px cells or 8 of 24 px, a whole number either way.
 */
export const FLOOR_HEIGHT = 192

/**
 * Lays the grid up from the bottom of a first screen `height` pixels tall, so a cell edge falls exactly where the scene
 * ends and the floor starts there with no gap. The grid's top row starts `offset` pixels above the page (under the nav,
 * covered anyway); `toGrid` re-expresses a box given in fractions of the first screen in fractions of the grid's rows.
 */
export function gridFromFold(height: number, cell: number) {
  const rows = Math.ceil(height / cell)
  const offset = rows * cell - height
  const toGrid = (box: VeilAnchor): VeilAnchor => ({
    ...box,
    y: (box.y * height + offset) / (rows * cell),
    height: (box.height * height) / (rows * cell),
  })
  return { rows, offset, toGrid }
}

/** The size of the veil's cells in CSS pixels, on a page `width` wide: smaller on narrow screens. */
export function veilCell(width: number) {
  return width < 720 ? 24 : 32
}

/**
 * The cover's colours: a warm gray at its edge and, deep inside it, the page's own paper (--styx-paper, #eae7df), so
 * the floor fades into the page with no seam. The edge is the paper at the depth Spizz's gray sat at on his white.
 */
export const COVER_EDGE = [161, 159, 154] as const
export const COVER_DEEP = [234, 231, 223] as const

/** The colour of a covered cell at `depth`. */
export function coverColor(depth: number) {
  return `rgb(${COVER_EDGE.map((edge, i) => Math.round(edge + (COVER_DEEP[i] - edge) * depth)).join(',')})`
}

/**
 * Shades covered cells by distance to the nearest open cell, so the fade is the same wherever the edge falls. A cell
 * touching an open one, even diagonally (√2 away), is on the edge; the fade completes `fade` cells away.
 */
export function shadeCover(cells: VeilCell[][], fade = FADE_CELLS) {
  const edge = Math.SQRT2
  for (let row = 0; row < cells.length; row++) {
    for (let col = 0; col < cells[row].length; col++) {
      if (!cells[row][col].covered) continue
      let nearest = Infinity
      for (let dr = -fade; dr <= fade; dr++) {
        for (let dc = -fade; dc <= fade; dc++) {
          if (cells[row + dr]?.[col + dc]?.covered === false) nearest = Math.min(nearest, Math.hypot(dr, dc))
        }
      }
      cells[row][col].depth = Math.min(1, Math.max(0, (nearest - edge) / (fade - edge)))
    }
  }
}

/** 1 at the centre, fading to 0 at the ellipse's edge. */
function blob(u: number, v: number, cx: number, cy: number, rx: number, ry: number) {
  return Math.max(0, 1 - ((u - cx) / rx) ** 2 - ((v - cy) / ry) ** 2)
}

function hash(x: number, y: number) {
  let h = (x * 374761393 + y * 668265263) | 0
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

/** Smooth value noise in [-1, 1]. */
function noise(x: number, y: number) {
  const x0 = Math.floor(x)
  const y0 = Math.floor(y)
  const fx = x - x0
  const fy = y - y0
  const sx = fx * fx * (3 - 2 * fx)
  const sy = fy * fy * (3 - 2 * fy)
  const top = hash(x0, y0) + (hash(x0 + 1, y0) - hash(x0, y0)) * sx
  const bottom = hash(x0, y0 + 1) + (hash(x0 + 1, y0 + 1) - hash(x0, y0 + 1)) * sx
  return (top + (bottom - top) * sy) * 2 - 1
}

/** How many cells (col, row) sits outside a box; 0 inside it. */
function cellsOutside(box: VeilAnchor, col: number, row: number, cols: number, rows: number, margin: number) {
  const left = Math.floor(box.x * cols) - margin
  const right = Math.ceil((box.x + box.width) * cols) - 1 + margin
  const top = Math.floor(box.y * rows) - margin
  const bottom = Math.ceil((box.y + box.height) * rows) - 1 + margin
  return Math.hypot(Math.max(left - col, 0, col - right), Math.max(top - row, 0, row - bottom))
}

/** Whether cell (col, row) lies wholly inside a box: a cell the box's edge cuts through is outside it. */
function wholeCellInside(box: VeilAnchor, col: number, row: number, cols: number, rows: number) {
  const eps = 1e-6
  return (
    col >= Math.ceil(box.x * cols - eps) &&
    col + 1 <= Math.floor((box.x + box.width) * cols + eps) &&
    row >= Math.ceil(box.y * rows - eps) &&
    row + 1 <= Math.floor((box.y + box.height) * rows + eps)
  )
}

/**
 * `cols` and `rows` are the first screen's size in cells and may be fractional; the grid spans them rounded up, and
 * boxes (fractions of the first screen) are placed with the exact values so they land on the cells they're drawn in.
 * `floorRows` more rows run on below the first screen as the floor.
 */
export interface VeilShape {
  /**
   * The landing's two fields of cover, heavy at the top-left and a patch at the bottom-right. Off, the cover is only
   * what the anchors hold up: a ragged frame around them, open everywhere else.
   */
  fields?: boolean
  /**
   * A level added to the shape everywhere on the first screen, 0 by default. At WHOLE_COVER the noise can no longer
   * open a cell on its own, so the screen is paper except where a clearing hollows it: a window with the clearing's
   * stepped edge and nothing loose anywhere else (the head of /app).
   */
  base?: number
  /**
   * A box (fractions of the first screen) the openings are held inside: every cell of the first screen outside it
   * is covered, whatever else. With `base` and a clearing inset from its edges, the box's edge breaks up in steps
   * inside it and never opens past it (the window at the head of /app, whose scene fills exactly that box). Several
   * boxes hold several windows (the waves of a content page's masthead, app/_content/wavesShape.ts): a cell opens
   * only inside one of them.
   */
  within?: VeilAnchor | readonly VeilAnchor[]
}

/** A `base` high enough that the cover is whole, open only around the clearings (the noise swings by 0.64 at most). */
export const WHOLE_COVER = THRESHOLD + NOISE_WEIGHT + GRAIN_WEIGHT + 0.06

export function buildVeil(
  cols: number,
  rows: number,
  anchors: readonly VeilAnchor[],
  clearings: readonly VeilAnchor[] = [],
  floorRows = 0,
  { fields = true, base = 0, within }: VeilShape = {},
): VeilCell[][] {
  // The floor is whole rows: a page whose floor is not a whole number of cells tall gets the last one cut by its box.
  floorRows = Math.max(0, Math.ceil(floorRows))
  const windows = within === undefined ? undefined : Array.isArray(within) ? within : [within as VeilAnchor]
  const cells: VeilCell[][] = []
  /** Cells that hold their patch of cover in place: the text and its margin. */
  const text: boolean[][] = []
  /** Cells inside a clearing, where the openings of a whole cover start from. */
  const clear: boolean[][] = []
  const screenRows = Math.ceil(rows)
  const lastRow = Math.ceil(rows + floorRows) - 1
  for (let row = 0; row <= lastRow; row++) {
    const line: VeilCell[] = []
    const textLine: boolean[] = []
    const clearLine: boolean[] = []
    text.push(textLine)
    clear.push(clearLine)
    for (let col = 0; col < Math.ceil(cols); col++) {
      textLine.push(false)
      clearLine.push(false)
      if (row >= screenRows) {
        line.push({ covered: true, depth: 1 }) // the floor
        continue
      }
      const u = (col + 0.5) / cols
      const v = (row + 0.5) / rows
      // The smooth shape: the top-left field, the bottom-right patch, a hill around each text block, and a
      // hollow around each clearing.
      let shape = base + (fields ? blob(u, v, 0.08, 0.2, 0.56, 0.62) + blob(u, v, 1.02, 1.02, 0.4, 0.5) : 0)
      let cleared = false
      for (const clearing of clearings) {
        const outside = cellsOutside(clearing, col, row, cols, rows, 0)
        if (outside === 0) cleared = true
        shape -= 0.9 * Math.max(0, 1 - outside / CLEARING_FALLOFF)
      }
      // The text itself is always covered; the margin around it is too, unless the ferryman needs the room.
      let guaranteed = false
      for (const anchor of anchors) {
        const outside = cellsOutside(anchor, col, row, cols, rows, ANCHOR_MARGIN)
        if (outside === 0 && (!cleared || cellsOutside(anchor, col, row, cols, rows, 0) === 0)) guaranteed = true
        shape += 0.9 * Math.max(0, 1 - outside / ANCHOR_FALLOFF)
      }
      const field =
        shape +
        NOISE_WEIGHT * noise(col / NOISE_SCALE, row / NOISE_SCALE) +
        GRAIN_WEIGHT * noise(col / GRAIN_SCALE + 40, row / GRAIN_SCALE + 40)
      const outsideBox =
        windows !== undefined && !windows.some((box) => wholeCellInside(box, col, row, cols, rows))
      const covered = guaranteed || outsideBox || (!cleared && field > THRESHOLD)
      textLine[col] = guaranteed
      clearLine[col] = cleared && !outsideBox
      line.push({ covered, depth: 1 })
    }
    cells.push(line)
  }
  dropLoosePatches(cells, text)
  if (base > 0) closeLooseOpenings(cells, clear)
  shadeCover(cells)
  // In the floor, the fade runs down each column to the page's white and never steps back toward gray.
  for (let row = Math.max(0, lastRow - floorRows + 1); row <= lastRow; row++) {
    const toPage = floorRows > 1 ? 1 - (lastRow - row) / (floorRows - 1) : 1
    for (let col = 0; col < cells[row].length; col++) {
      const cell = cells[row][col]
      if (!cell.covered) continue
      const above = cells[row - 1]?.[col]
      cell.depth = Math.max(cell.depth, toPage, above?.covered && row > lastRow - floorRows + 1 ? above.depth : 0)
    }
  }
  return cells
}

/**
 * Uncovers every patch of cover (cells touching, diagonals included) that touches neither the grid's edge nor any
 * text: loose squares floating in the open read as a glitch. Cover at an edge carries on off screen, and the floor
 * always reaches the edges, so neither is touched.
 */
function dropLoosePatches(cells: VeilCell[][], text: boolean[][]) {
  const seen = cells.map((line) => line.map(() => false))
  const onEdge = (row: number, col: number) =>
    row === 0 || col === 0 || row === cells.length - 1 || col === cells[row].length - 1
  for (let row = 0; row < cells.length; row++) {
    for (let col = 0; col < cells[row].length; col++) {
      if (seen[row][col] || !cells[row][col].covered) continue
      seen[row][col] = true
      const patch: [number, number][] = [[row, col]]
      let held = false
      for (let i = 0; i < patch.length; i++) {
        const [r, c] = patch[i]
        held ||= text[r][c] || onEdge(r, c)
        for (let dr = -1; dr <= 1; dr++) {
          for (let dc = -1; dc <= 1; dc++) {
            if (!cells[r + dr]?.[c + dc]?.covered || seen[r + dr][c + dc]) continue
            seen[r + dr][c + dc] = true
            patch.push([r + dr, c + dc])
          }
        }
      }
      if (!held) for (const [r, c] of patch) cells[r][c].covered = false
    }
  }
}

/**
 * Under a whole cover (`base`), covers every opening (cells touching, diagonals included) that no clearing reaches:
 * a lone open square in the paper reads as a glitch just as a loose square of cover does in the open.
 */
function closeLooseOpenings(cells: VeilCell[][], clear: boolean[][]) {
  const reached = cells.map((line) => line.map(() => false))
  const queue: [number, number][] = []
  for (let row = 0; row < cells.length; row++) {
    for (let col = 0; col < cells[row].length; col++) {
      if (clear[row]?.[col] && !cells[row][col].covered) {
        reached[row][col] = true
        queue.push([row, col])
      }
    }
  }
  for (let i = 0; i < queue.length; i++) {
    const [r, c] = queue[i]
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        const next = cells[r + dr]?.[c + dc]
        if (!next || next.covered || reached[r + dr][c + dc]) continue
        reached[r + dr][c + dc] = true
        queue.push([r + dr, c + dc])
      }
    }
  }
  for (let row = 0; row < cells.length; row++) {
    for (let col = 0; col < cells[row].length; col++) {
      if (!cells[row][col].covered && !reached[row][col]) cells[row][col].covered = true
    }
  }
}

/**
 * The edge where the page gives way to the black footer, in the hero's style. The page's cover runs solid for
 * EDGE_SOLID rows, breaks up over the next EDGE_RAGGED into bays, headlands and stray cells, and the last row is open
 * black. Shaded like the veil, over EDGE_FADE cells, so the top row is the page's own white and meets it seamlessly.
 */
const EDGE_SOLID = 3
const EDGE_RAGGED = 4
export const EDGE_ROWS = EDGE_SOLID + EDGE_RAGGED + 1

export interface EdgeShape {
  /** Rows of solid cover above the ragged ones (the fade runs over them), rows that break up, and a pattern seed. */
  solid?: number
  ragged?: number
  seed?: number
}

/** How many rows an edge of this shape draws: its solid rows, its ragged rows and the open one. */
export function edgeRows({ solid = EDGE_SOLID, ragged = EDGE_RAGGED }: EdgeShape = {}) {
  return solid + ragged + 1
}

/**
 * The footer's edge, `cols` cells across (fractional is fine: the grid spans them rounded up). A shape other than the
 * default makes the thinner edges between the page's paper and ink sections, each with its own `seed` so no two
 * edges on a page break up alike.
 */
export function buildEdge(cols: number, { solid = EDGE_SOLID, ragged = EDGE_RAGGED, seed = 0 }: EdgeShape = {}) {
  const rows = solid + ragged + 1
  const offset = seed * 53
  const cells: VeilCell[][] = []
  for (let row = 0; row < rows; row++) {
    const line: VeilCell[] = []
    for (let col = 0; col < Math.ceil(cols); col++) {
      // Falls from nearly 1 under the solid rows to nearly 0 above the black; the noise cuts it into a ragged edge.
      const slope = 1 - (row - solid + 0.5) / ragged
      const field =
        slope +
        NOISE_WEIGHT * noise(col / NOISE_SCALE + 90 + offset, row / NOISE_SCALE + 90) +
        GRAIN_WEIGHT * noise(col / GRAIN_SCALE + 130 + offset, row / GRAIN_SCALE + 130)
      const covered = row < solid || (row < solid + ragged && field > THRESHOLD)
      line.push({ covered, depth: 1 })
    }
    cells.push(line)
  }
  dropLoosePatches(
    cells,
    cells.map((line) => line.map(() => false)),
  )
  shadeCover(cells, Math.max(2, solid))
  return cells
}
