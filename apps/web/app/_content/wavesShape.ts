import { buildVeil, WHOLE_COVER, type VeilAnchor, type VeilCell } from '../_styx/veil/veil'

/**
 * The waves of a content page's masthead (MastWaves.tsx): where the windows onto the river go, and the veil that
 * leaves them open. Pure, so the shapes are tested without a browser.
 *
 * The founder chose two patterns on 2026-09-30, from mockups on the roadmap page
 * (Protocol-01-HQ/frontends/redesign/wave-variants):
 *
 *  - "corner" (pattern 1, the look of the pages before the fix phase, compact): a stepped window of the calm river's
 *    sky at the top right, beside the title and above the rule, and a stepped band of waves at the bottom left, under
 *    the words, in the room the masthead reserves for it (content.css). The grey veil runs round both.
 *  - "sides" (pattern 3): two narrow stepped bands of the river along the left and right edges, 2 or 3 cells wide
 *    with a jagged inner edge, and the veil fading to paper toward the middle, where the words stay. A band is only
 *    ever laid in the margin the words leave: it keeps at least a cell clear of the nearest word.
 *
 * Where there is no room for that (a phone for either pattern, and for "sides" any screen whose margins are too
 * narrow for a band two cells wide), both become one short band of waves, three to four cells high, under the title
 * block, in the room content.css reserves below it at the same widths (UNDER_QUERY).
 *
 * The words always win: every text box is covered with a cell of margin (veil.ts), and the cover lightens to paper
 * around them (TEXT_HALO), so body text keeps its contrast whatever the grey around it.
 */

export type WavesPattern = 'corner' | 'sides'

/** A box in CSS pixels, relative to the masthead's top-left. */
export interface Box {
  left: number
  top: number
  right: number
  bottom: number
}

export interface WavesGeometry {
  /** The masthead's size, and the veil's cell there (veil.ts, veilCell). */
  width: number
  height: number
  cell: number
  /** Every box of words the veil must keep on paper: text lines, buttons, panels. */
  text: readonly Box[]
  /** The title block's text (overline, title, the lines under it), for the corner's sky window. */
  head: readonly Box[]
  /** Where the words under the title start (the rule), when there are any. */
  bodyTop: number | null
  /** The title block's bottom edge, for the band under it. */
  headBottom: number
}

/** The widths at which a pattern lays its one band under the title block instead (content.css reserves its room). */
export const UNDER_QUERY: Record<WavesPattern, string> = {
  corner: '(max-width: 899px)',
  sides: '(max-width: 1311px)',
}

/** The room content.css reserves under the title block for that band, in cells, and the band's own rows in it. */
export const UNDER_ROOM_CELLS = 6
const UNDER_BAND_CELLS = 4
/** The corner's sky window keeps two cells from the title, and starts no further left than half the width. */
const SKY_GAP_CELLS = 2
const SKY_MIN_LEFT = 0.5
/** The corner's waves span the left 55% of the masthead. */
const WAVES_RIGHT = 0.55
/** The widest a side band gets, in cells, and the fewest it may have. */
const SIDE_MAX_CELLS = 3
const SIDE_MIN_CELLS = 2
/** How far past the words the cover lightens to paper, in cells. */
export const TEXT_HALO = 3

export interface Windows {
  /** The boxes the openings are held inside (VeilShape.within). */
  windows: Box[]
  /** The part of each window always open (the clearings); the band between breaks up in steps. */
  cores: Box[]
  /** Which layout was used, for the river's framing: the whole masthead, or the one band under the title. */
  layout: 'full' | 'under'
}

/** The windows for `pattern` on a masthead of `geometry`; `under` says the band-under-the-title widths apply. */
export function wavesWindows(pattern: WavesPattern, g: WavesGeometry, under: boolean): Windows {
  const { width: W, height: H, cell: c } = g
  const windows: Box[] = []
  const cores: Box[] = []
  const add = (window: Box, core: Box) => {
    if (window.right - window.left < 2 * c || window.bottom - window.top < 2 * c) return
    windows.push(window)
    cores.push(core)
  }

  if (under) {
    // One band under the title block, on the grid's rows: its lower rows always open, its top row broken up in steps.
    // Across the whole width, or, where words stand beside it (the docs' contents column), across the widest stretch
    // they leave free, a cell clear of them.
    const top = Math.ceil((g.headBottom + c / 2) / c) * c
    const bottom = top + UNDER_BAND_CELLS * c
    const beside = g.text.filter((box) => box.bottom > top && box.top < bottom)
    const [left, right] = widestGap(beside, -c, W + c, c)
    const window = { left, top, right, bottom }
    add(window, { ...window, top: top + c })
    return { windows, cores, layout: 'under' }
  }

  if (pattern === 'corner') {
    const headRight = Math.max(0, ...g.head.map((box) => box.right))
    const skyLeft = Math.ceil(Math.max(headRight + SKY_GAP_CELLS * c, SKY_MIN_LEFT * W) / c) * c
    // Down to the first words under it (the side panel), and at most four cells past the rule: the rule is a line
    // in ink, and over the water it simply goes on in the dark. It never reaches the waves' rows.
    const below = g.text.filter((box) => box.right > skyLeft && box.top >= g.headBottom).map((box) => box.top)
    const ruleLimit = g.bodyTop === null ? H : g.bodyTop + 4 * c
    // A narrow sky (a long title) stays a window, never a pillar: no taller than it is wide.
    const skyWidth = W - c - skyLeft
    const skyBottom = Math.min(H - 5 * c, ruleLimit, c + Math.max(4 * c, skyWidth), ...below) - c
    const sky = { left: skyLeft, top: c, right: W - c, bottom: skyBottom }
    if (sky.right - sky.left >= 5 * c && sky.bottom - sky.top >= 4 * c) {
      // Broken up along its left and lower edges, where it meets the words; square to the page along the others.
      add(sky, { left: sky.left + 2 * c, top: sky.top + c, right: sky.right - c, bottom: sky.bottom - 2 * c })
    }
    const wavesRight = Math.floor((WAVES_RIGHT * W) / c) * c
    const above = g.text.filter((box) => box.left < wavesRight)
    const wordsBottom = Math.max(g.headBottom, ...above.map((box) => box.bottom))
    // On the grid's rows, and on past the masthead's last partial row, so the water meets the paper below.
    const wavesTop = Math.ceil((wordsBottom + c / 4) / c) * c
    const waves = { left: -c, top: wavesTop, right: wavesRight, bottom: H + c }
    if (H - waves.top >= 3 * c) {
      add(waves, { left: -c, top: waves.top + c, right: waves.right - 2 * c, bottom: H + c })
    }
    return { windows, cores, layout: 'full' }
  }

  // Sides: a band in each margin, as wide as the margin allows, up to three cells, a cell clear of the words.
  const textLeft = Math.min(W, ...g.text.map((box) => box.left))
  const textRight = Math.max(0, ...g.text.map((box) => box.right))
  const leftCells = Math.min(SIDE_MAX_CELLS, Math.floor(textLeft / c) - 1)
  const rightCells = Math.min(SIDE_MAX_CELLS, Math.floor((W - textRight) / c) - 1)
  if (leftCells >= SIDE_MIN_CELLS) {
    const band = { left: -c, top: 0, right: leftCells * c, bottom: H }
    add(band, { left: -c, top: c, right: (leftCells - 1) * c, bottom: H - c })
  }
  if (rightCells >= SIDE_MIN_CELLS) {
    // Laid on the grid from the left edge, so the band's inner edge falls on a cell edge.
    const edge = Math.ceil((W - rightCells * c) / c) * c
    const band = { left: edge, top: 0, right: W + c, bottom: H }
    add(band, { left: edge + c, top: c, right: W + c, bottom: H - c })
  }
  return { windows, cores, layout: 'full' }
}

/** The widest stretch of [from, to] that no box covers, a cell clear of each, on the grid's columns. */
function widestGap(boxes: readonly Box[], from: number, to: number, c: number): [number, number] {
  const taken = boxes
    .map((box) => [Math.floor(box.left / c) * c - c, Math.ceil(box.right / c) * c + c] as const)
    .sort((a, b) => a[0] - b[0])
  let best: [number, number] = [from, from]
  let cursor = from
  for (const [start, end] of taken) {
    if (start - cursor > best[1] - best[0]) best = [cursor, start]
    cursor = Math.max(cursor, end)
  }
  if (to - cursor > best[1] - best[0]) best = [cursor, to]
  return best
}

/** A box in fractions of the masthead, as the veil lays its shapes out. */
function toVeil(box: Box, width: number, height: number): VeilAnchor {
  return { x: box.left / width, y: box.top / height, width: (box.right - box.left) / width, height: (box.bottom - box.top) / height }
}

/**
 * The masthead's cells: covered everywhere (WHOLE_COVER) but in the windows, whose cores are always open, with the
 * words covered and the cover lightening to paper within TEXT_HALO cells of them.
 */
export function wavesVeil(g: WavesGeometry, w: Windows): VeilCell[][] {
  const cols = g.width / g.cell
  const rows = g.height / g.cell
  const text = g.text.map((box) => toVeil(box, g.width, g.height))
  const cells = buildVeil(
    cols,
    rows,
    text,
    w.cores.map((box) => toVeil(box, g.width, g.height)),
    0,
    { fields: false, base: WHOLE_COVER, within: w.windows.map((box) => toVeil(box, g.width, g.height)) },
  )
  lightenAroundText(cells, g)
  return cells
}

/** How many cells (col, row) lies outside `box`, 0 inside it. */
function cellsAway(box: Box, col: number, row: number, cell: number) {
  const left = Math.floor(box.left / cell)
  const right = Math.ceil(box.right / cell) - 1
  const top = Math.floor(box.top / cell)
  const bottom = Math.ceil(box.bottom / cell) - 1
  return Math.hypot(Math.max(left - col, 0, col - right), Math.max(top - row, 0, row - bottom))
}

/**
 * The cover under and around the words goes to the paper's own shade, fading back to the veil's grey over TEXT_HALO
 * cells: the faint labels and the amber tags are set for the paper (4.5:1 there), not for the grey at a window's edge.
 */
export function lightenAroundText(cells: VeilCell[][], g: Pick<WavesGeometry, 'text' | 'cell'>) {
  for (let row = 0; row < cells.length; row++) {
    for (let col = 0; col < cells[row].length; col++) {
      const cell = cells[row][col]
      if (!cell.covered) continue
      let nearest = Infinity
      for (const box of g.text) nearest = Math.min(nearest, cellsAway(box, col, row, g.cell))
      if (nearest === Infinity) continue
      const lift = 1 - Math.max(0, nearest - 1) / TEXT_HALO
      if (lift > cell.depth) cell.depth = Math.min(1, lift)
    }
  }
}
