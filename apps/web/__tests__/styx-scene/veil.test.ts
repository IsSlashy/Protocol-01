// Ported from the front end Spizz made for Styx (styx-fe, commit 1369253, src/site/veil.test.ts).
// Only the import paths changed.
import { describe, expect, it } from 'vitest'
import { buildEdge, buildVeil, EDGE_ROWS, gridFromFold, type VeilAnchor } from '@/app/_styx/veil/veil'

const COLS = 48
const ROWS = 27
/** The floor at 32 px cells. */
const FLOOR_ROWS = 6
const ANCHORS: VeilAnchor[] = [
  { x: 0.02, y: 0.2, width: 0.3, height: 0.2 }, // the headline
  { x: 0.7, y: 0.8, width: 0.28, height: 0.16 }, // the description
]

function covered(cells: ReturnType<typeof buildVeil>) {
  let n = 0
  for (const row of cells) for (const cell of row) if (cell.covered) n++
  return n / (COLS * ROWS)
}

describe('buildVeil', () => {
  it('always covers the cells under the text', () => {
    const cells = buildVeil(COLS, ROWS, ANCHORS)
    for (const anchor of ANCHORS) {
      for (let row = Math.floor(anchor.y * ROWS); row < Math.ceil((anchor.y + anchor.height) * ROWS); row++) {
        for (let col = Math.floor(anchor.x * COLS); col < Math.ceil((anchor.x + anchor.width) * COLS); col++) {
          expect(cells[row][col].covered).toBe(true)
        }
      }
    }
  })

  it('leaves most of the scene showing while covering a good share of the top-left', () => {
    const cells = buildVeil(COLS, ROWS, ANCHORS)
    expect(covered(cells)).toBeGreaterThan(0.3)
    expect(covered(cells)).toBeLessThan(0.6)
    expect(cells[1][1].covered).toBe(true) // top-left corner
    expect(cells[Math.floor(ROWS * 0.6)][Math.floor(COLS / 2)].covered).toBe(false) // the middle, where the river is
  })

  it('keeps the clearing open so the ferryman stays visible', () => {
    const clearing: VeilAnchor = { x: 0.36, y: 0.42, width: 0.28, height: 0.37 }
    const cells = buildVeil(COLS, ROWS, ANCHORS, [clearing])
    for (let row = Math.floor(clearing.y * ROWS); row < Math.ceil((clearing.y + clearing.height) * ROWS); row++) {
      for (let col = Math.floor(clearing.x * COLS); col < Math.ceil((clearing.x + clearing.width) * COLS); col++) {
        expect(cells[row][col].covered).toBe(false)
      }
    }
  })

  it('lets the text win where it overlaps the clearing', () => {
    const clearing: VeilAnchor = { x: 0, y: 0, width: 1, height: 1 }
    const cells = buildVeil(COLS, ROWS, ANCHORS, [clearing])
    const anchor = ANCHORS[0]
    expect(cells[Math.floor((anchor.y + anchor.height / 2) * ROWS)][Math.floor((anchor.x + anchor.width / 2) * COLS)].covered).toBe(true)
  })

  it('yields the margin around text to a clearing, but never the text itself', () => {
    const text: VeilAnchor = { x: 0.1, y: 0.1, width: 0.2, height: 0.1 }
    const clearing: VeilAnchor = { x: 0.1, y: text.y + text.height, width: 0.2, height: 0.3 }
    const cells = buildVeil(COLS, ROWS, [text], [clearing])
    const lastTextRow = Math.ceil((text.y + text.height) * ROWS) - 1
    const col = Math.floor((text.x + text.width / 2) * COLS)
    expect(cells[lastTextRow][col].covered).toBe(true)
    expect(cells[lastTextRow + 1][col].covered).toBe(false) // the margin row, inside the clearing
  })

  it('maps text to the right cells when the viewport is not a whole number of cells', () => {
    // 900 × 506 px at 32 px cells: 28.125 columns. Rounding the count up would shift every box a cell right.
    const text: VeilAnchor = { x: 0.59, y: 0.63, width: 0.37, height: 0.27 }
    const everywhere: VeilAnchor = { x: 0, y: 0, width: 1, height: 1 }
    const cells = buildVeil(28.125, 15.8125, [text], [everywhere])
    const row = Math.floor((text.y + 0.02) * 15.8125)
    expect(cells[row][Math.floor(text.x * 28.125)].covered).toBe(true)
    expect(cells[row][Math.floor(text.x * 28.125) - 1].covered).toBe(false)
  })

  it('shades from dark at the edge to white a fixed distance in, wherever the edge is', () => {
    const cells = buildVeil(COLS, ROWS, ANCHORS)
    const isOpen = (row: number, col: number) => cells[row]?.[col]?.covered === false
    let edgeCells = 0
    for (let row = 0; row < ROWS; row++) {
      for (let col = 0; col < COLS; col++) {
        const cell = cells[row][col]
        if (!cell.covered) continue
        const touchesOpen = [-1, 0, 1].some((dr) => [-1, 0, 1].some((dc) => (dr || dc) && isOpen(row + dr, col + dc)))
        if (touchesOpen) {
          edgeCells++
          expect(cell.depth).toBe(0)
        }
      }
    }
    expect(edgeCells).toBeGreaterThan(20)
    expect(cells[1][1].depth).toBe(1) // deep in the top-left corner, far from any open cell
  })

  it('covers every row below the first screen, even under the ferryman, ending in white', () => {
    const clearing: VeilAnchor = { x: 0.33, y: 0.36, width: 0.35, height: 0.62 } // reaches right down
    const cells = buildVeil(COLS, ROWS, ANCHORS, [clearing], FLOOR_ROWS)
    expect(cells).toHaveLength(ROWS + FLOOR_ROWS)
    for (const line of cells.slice(ROWS)) for (const cell of line) expect(cell.covered).toBe(true)
    for (const cell of cells[ROWS + FLOOR_ROWS - 1]) expect(cell.depth).toBe(1)
  })

  it('leaves the first screen as it is: the floor starts on the first row wholly below it', () => {
    for (const rows of [ROWS, 26.4]) {
      const withFloor = buildVeil(COLS, rows, ANCHORS, [], FLOOR_ROWS)
      expect(withFloor.slice(0, Math.ceil(rows))).toEqual(buildVeil(COLS, rows, ANCHORS))
    }
    expect(buildVeil(COLS, ROWS, ANCHORS, [], FLOOR_ROWS)[ROWS - 1][Math.floor(COLS / 2)].covered).toBe(false)
  })

  it('fades the floor from the scene’s edge down to white, never back to gray', () => {
    const cells = buildVeil(COLS, ROWS, ANCHORS, [], FLOOR_ROWS)
    expect(cells[ROWS][Math.floor(COLS / 2)].depth).toBe(0) // right under the river: the edge gray
    for (let col = 0; col < COLS; col++) {
      for (let row = ROWS + 1; row < ROWS + FLOOR_ROWS; row++) {
        expect(cells[row][col].depth).toBeGreaterThanOrEqual(cells[row - 1][col].depth)
      }
    }
  })

  it('handles grids smaller than the floor, down to nothing (before the first measurement)', () => {
    for (const [cols, rows] of [[1, 1], [3, 2], [0, 0], [10, 0.5]]) {
      expect(() => buildVeil(cols, rows, [], [], FLOOR_ROWS)).not.toThrow()
    }
    expect(buildVeil(1, 0, [], [], 1)[0][0]).toMatchObject({ covered: true, depth: 1 })
  })

  it('leaves no loose squares: every patch of cover reaches the edge or some text', () => {
    // Text cells, with the one-cell margin the veil guarantees around them.
    const nearText = (row: number, col: number, cols: number, rows: number) =>
      ANCHORS.some(
        (a) =>
          row >= Math.floor(a.y * rows) - 1 &&
          row <= Math.ceil((a.y + a.height) * rows) &&
          col >= Math.floor(a.x * cols) - 1 &&
          col <= Math.ceil((a.x + a.width) * cols),
      )
    let patches = 0
    for (let cols = 20; cols <= 62; cols += 3) {
      for (let rows = 14; rows <= 40; rows += 3) {
        const cells = buildVeil(cols, rows, ANCHORS, [], FLOOR_ROWS)
        const seen = cells.map((line) => line.map(() => false))
        for (let row = 0; row < cells.length; row++) {
          for (let col = 0; col < cells[row].length; col++) {
            if (seen[row][col] || !cells[row][col].covered) continue
            seen[row][col] = true
            const patch: [number, number][] = [[row, col]]
            for (let i = 0; i < patch.length; i++) {
              const [r, c] = patch[i]
              for (const [dr, dc] of [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]]) {
                if (!cells[r + dr]?.[c + dc]?.covered || seen[r + dr][c + dc]) continue
                seen[r + dr][c + dc] = true
                patch.push([r + dr, c + dc])
              }
            }
            patches++
            const held = patch.some(
              ([r, c]) =>
                r === 0 || c === 0 || r === cells.length - 1 || c === cells[r].length - 1 || nearText(r, c, cols, rows),
            )
            expect(held, `a loose patch at row ${row}, col ${col} of a ${cols} × ${rows} grid`).toBe(true)
          }
        }
      }
    }
    expect(patches).toBeGreaterThan(0)
  })

  it('lays the grid up from the fold, so the floor starts exactly where the scene ends', () => {
    // 840 px at 32 px cells is 26.25 rows: laid from the top, the floor would start 24 px below the scene's bottom.
    for (const [height, cell] of [[840, 32], [900, 32], [863, 32], [700, 24], [812, 24]]) {
      const { rows, offset, toGrid } = gridFromFold(height, cell)
      expect(rows * cell - offset).toBe(height) // the last first-screen row ends on the fold
      expect(offset).toBeGreaterThanOrEqual(0)
      expect(offset).toBeLessThan(cell)
      // A box lands on the same pixels either way.
      const box: VeilAnchor = { x: 0.1, y: 0.4, width: 0.2, height: 0.25 }
      const mapped = toGrid(box)
      expect(mapped.y * rows * cell - offset).toBeCloseTo(box.y * height)
      expect(mapped.height * rows * cell).toBeCloseTo(box.height * height)
      expect(mapped.x).toBe(box.x)
    }
  })

  it('is the same every time for the same inputs', () => {
    expect(buildVeil(COLS, ROWS, ANCHORS)).toEqual(buildVeil(COLS, ROWS, ANCHORS))
  })
})

describe('buildEdge', () => {
  const widths = [12, 31.5, 45, 60]

  it('starts as the page itself, so it meets it seamlessly, and ends in the black', () => {
    for (const cols of widths) {
      const cells = buildEdge(cols)
      expect(cells).toHaveLength(EDGE_ROWS)
      for (const cell of cells[0]) expect(cell).toMatchObject({ covered: true, depth: 1 })
      for (const cell of cells[EDGE_ROWS - 1]) expect(cell.covered).toBe(false)
    }
  })

  it('breaks up raggedly, not along one straight line', () => {
    const cells = buildEdge(45)
    const firstOpen = cells[0].map((_, col) => cells.findIndex((line) => !line[col].covered))
    expect(new Set(firstOpen).size).toBeGreaterThan(2)
  })

  it('shades like the veil: edge gray against the black, fading to white', () => {
    const cells = buildEdge(45)
    const isOpen = (row: number, col: number) => cells[row]?.[col]?.covered === false
    cells.forEach((line, row) =>
      line.forEach((cell, col) => {
        if (!cell.covered) return
        const touchesOpen = [-1, 0, 1].some((dr) => [-1, 0, 1].some((dc) => (dr || dc) && isOpen(row + dr, col + dc)))
        if (touchesOpen) expect(cell.depth).toBe(0)
      }),
    )
  })

  it('leaves no loose squares floating in the black', () => {
    for (const cols of widths) {
      const cells = buildEdge(cols)
      const seen = cells.map((line) => line.map(() => false))
      cells.forEach((line, row) =>
        line.forEach((cell, col) => {
          if (seen[row][col] || !cell.covered) return
          seen[row][col] = true
          const patch: [number, number][] = [[row, col]]
          for (let i = 0; i < patch.length; i++) {
            const [r, c] = patch[i]
            for (const [dr, dc] of [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]]) {
              if (!cells[r + dr]?.[c + dc]?.covered || seen[r + dr][c + dc]) continue
              seen[r + dr][c + dc] = true
              patch.push([r + dr, c + dc])
            }
          }
          const held = patch.some(([r, c]) => r === 0 || c === 0 || c === cells[r].length - 1)
          expect(held).toBe(true)
        }),
      )
    }
  })
})
