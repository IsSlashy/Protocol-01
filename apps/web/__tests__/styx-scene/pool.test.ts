// Ported from the front end Spizz made for Styx (styx-fe, commit 1369253, src/landing/pool.test.ts).
// Only the import paths changed; two case names now tell the honest story (a new note in, an older one out).
import { describe, expect, it } from 'vitest'
import { mulberry32 } from '@/app/_styx/scene/points'
import {
  CELL,
  CHANNELS,
  createParticles,
  CYCLE,
  DISC,
  inside,
  LEAVES,
  particleAt,
  POOL,
  poolCells,
  poolMoment,
} from '@/app/_styx/veil/pool'

const cells = poolCells()
const open = cells.filter((cell) => cell.open)
/** The open cells of the disc itself, between the channels. */
const disc = open.filter((cell) => cell.y >= DISC.top && cell.y < DISC.bottom)

describe('poolCells', () => {
  it('cuts a stepped disc out of the cover, the same on every side', () => {
    const widths = new Map<number, number>()
    for (const cell of disc) widths.set(cell.y, (widths.get(cell.y) ?? 0) + 1)
    const rows = [...widths.entries()].sort(([a], [b]) => a - b).map(([, width]) => width)
    expect(rows).toEqual([4, 6, 8, 8, 8, 8, 6, 4])
    for (const cell of open) {
      const mirror = (at: number, centre: number) => 2 * centre - at - CELL
      expect(open.some((other) => other.x === mirror(cell.x, POOL.cx) && other.y === cell.y)).toBe(true)
      expect(open.some((other) => other.x === cell.x && other.y === mirror(cell.y, POOL.cy))).toBe(true)
    }
  })

  it('opens the channels and leaves too, whole cells, so the cover wraps all the black', () => {
    const openAt = (x: number, y: number) => open.some((cell) => cell.x === x && cell.y === y)
    for (const box of [...CHANNELS, LEAVES.top, LEAVES.bottom]) {
      expect(box.x % CELL).toBe(0)
      expect(box.y % CELL).toBe(0)
      for (let y = box.y; y < box.y + box.height; y += CELL) {
        for (let x = box.x; x < box.x + box.width; x += CELL) expect(openAt(x, y)).toBe(true)
      }
    }
    // The leaf's side is edge gray, just as the disc's is.
    const beside = cells.find((cell) => cell.x === LEAVES.top.x - CELL && cell.y === LEAVES.top.y)
    expect(beside).toMatchObject({ open: false, depth: 0 })
    // And no gray is lost off the top: the cells above the leaf fade all the way out within the grid.
    const topRow = Math.min(...cells.map((cell) => cell.y))
    for (const cell of cells.filter((cell) => cell.y === topRow)) expect(cell.depth).toBe(1)
  })

  it('shades the cover like the hero: edge gray against the disc, fading outward into the page', () => {
    const at = (x: number, y: number) => cells.find((cell) => cell.x === x && cell.y === y)
    const leftmost = Math.min(...open.map((cell) => cell.x))
    const row = open.find((cell) => cell.x === leftmost)!.y
    const outward = [1, 2, 3].map((step) => at(leftmost - step * CELL, row)!)
    expect(outward.map((cell) => cell.open)).toEqual([false, false, false])
    expect(outward[0].depth).toBe(0)
    expect(outward[1].depth).toBeGreaterThan(outward[0].depth)
    expect(outward[2].depth).toBe(1)
  })
})

describe('the eddy', () => {
  const notes = createParticles(16, 100, 10, mulberry32(7))
  const inOpenCell = (x: number, y: number) =>
    disc.some((cell) => x >= cell.x && x <= cell.x + CELL && y >= cell.y && y <= cell.y + CELL)

  it('keeps every note, corners and all, inside the disc as the water carries it', () => {
    for (let time = 0; time < 120; time += 0.37) {
      for (const note of notes) {
        const { x, y } = particleAt(note, time)
        for (const [dx, dy] of [[-2.5, -2.5], [2.5, -2.5], [-2.5, 2.5], [2.5, 2.5]]) {
          expect(inOpenCell(x + dx, y + dy)).toBe(true)
        }
      }
    }
  })

  it('turns the inner water faster than the outer, so neighbours keep changing', () => {
    const turned = (radius: number) => {
      const particle = { radius, angle: 0, pace: 1, wander: 0, wanderRate: 0, phase: 0, size: 3 }
      const { x, y } = particleAt(particle, 1)
      return Math.abs(Math.atan2(y - POOL.cy, x - POOL.cx))
    }
    expect(turned(10)).toBeGreaterThan(turned(120))
    const nearest = (time: number) => {
      const at = notes.map((note) => particleAt(note, time))
      let best = -1
      let bestDistance = Infinity
      at.forEach(({ x, y }, i) => {
        const distance = Math.hypot(x - at[0].x, y - at[0].y)
        if (i > 0 && distance < bestDistance) {
          best = i
          bestDistance = distance
        }
      })
      return best
    }
    const neighbours = new Set([0, 5, 10, 15, 20, 25, 30].map(nearest))
    expect(neighbours.size).toBeGreaterThan(2)
  })
})

describe('inside', () => {
  it('fades a note into the pool over its first cell, and out again over its last', () => {
    const [top, bottom] = [150, 390]
    expect(inside(top - 10, top, bottom)).toBe(0) // still in the channel
    expect(inside(top, top, bottom)).toBe(0)
    expect(inside(top + CELL / 2, top, bottom)).toBe(0.5)
    expect(inside(top + CELL, top, bottom)).toBe(1)
    expect(inside(POOL.cy, top, bottom)).toBe(1)
    expect(inside(bottom - CELL / 2, top, bottom)).toBe(0.5)
    expect(inside(bottom + 10, top, bottom)).toBe(0)
    const way = Array.from({ length: 50 }, (_, i) => inside(top - 20 + i, top, bottom))
    way.slice(1).forEach((value, i) => expect(value).toBeGreaterThanOrEqual(way[i]))
  })
})

describe('poolMoment', () => {
  it('brings the new note in through the top box, then lets the eddy carry it among the others', () => {
    expect(poolMoment(0.3).enter).toBe(0)
    expect(poolMoment(0.3).enterVisible).toBeGreaterThan(0)
    expect(poolMoment(2.3).enter).toBe(1)
    expect(poolMoment(2.3).marked).toBe(1)
    expect(poolMoment(4.7).marked).toBe(0)
  })

  it('then sends an older note out through the bottom box', () => {
    expect(poolMoment(4.7).selected).toBe(0)
    expect(poolMoment(5.3).selected).toBe(1)
    expect(poolMoment(5.2).exit).toBe(0)
    expect(poolMoment(7.3).exit).toBe(1)
    expect(poolMoment(8).valid).toBe(1)
  })

  it('repeats every cycle', () => {
    for (const t of [0.4, 3.1, 6.2, 8.8]) expect(poolMoment(t + CYCLE)).toEqual(poolMoment(t))
  })
})
