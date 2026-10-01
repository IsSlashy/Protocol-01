// Ported from the front end Spizz made for Styx (styx-fe, commit 1369253, src/scene/ntsc/ntsc-wasm.test.ts).
// Only the import paths changed, and the wasm is read from public/styx.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

interface NtscExports {
  memory: WebAssembly.Memory
  alloc_frame(bytes: number): number
  process(pointer: number, width: number, height: number, frame: number, scale: number): void
}

const WIDTH = 640
const HEIGHT = 480
const STRIPE = 32

/** Runs the shipped ntsc.wasm on vertical stripes; returns the rows, top-down, as luminance. */
async function filteredStripes(frame: number) {
  // The module the site serves: apps/web/public/styx/ntsc.wasm.
  const bytes = readFileSync(path.join(__dirname, '../../public/styx/ntsc.wasm'))
  const { instance } = await WebAssembly.instantiate(bytes, {})
  const wasm = instance.exports as unknown as NtscExports
  const size = WIDTH * HEIGHT * 4
  const pointer = wasm.alloc_frame(size)
  const pixels = new Uint8Array(wasm.memory.buffer, pointer, size)
  for (let i = 0; i < WIDTH * HEIGHT; i++) {
    const value = Math.floor((i % WIDTH) / STRIPE) % 2 ? 220 : 30
    pixels.set([value, value, value, 255], i * 4)
  }
  wasm.process(pointer, WIDTH, HEIGHT, frame, 1)
  const out = new Uint8Array(wasm.memory.buffer, pointer, size)
  return Array.from({ length: HEIGHT }, (_, y) => Array.from({ length: WIDTH }, (_, x) => out[(y * WIDTH + x) * 4]))
}

/** How far a row strays from the picture's typical row: tears and noise bands shift or scramble whole rows. */
function rowDeviation(rows: number[][], y: number, reference: number[]) {
  return rows[y].reduce((sum, value, x) => sum + Math.abs(value - reference[x]), 0) / WIDTH
}

describe('ntsc.wasm', () => {
  it('has no VHS head-switching tear or tracking-noise band along the bottom of the frame', async () => {
    for (const frame of [0, 1, 7]) {
      const rows = await filteredStripes(frame)
      const middle = rows.slice(200, 280)
      const reference = middle[0].map((_, x) => middle.reduce((sum, row) => sum + row[x], 0) / middle.length)
      const typical = Math.max(...Array.from({ length: 80 }, (_, i) => rowDeviation(rows, 200 + i, reference)))
      const bottom = Math.max(...Array.from({ length: 40 }, (_, i) => rowDeviation(rows, HEIGHT - 40 + i, reference)))
      expect(bottom).toBeLessThan(typical * 2)
    }
  })
})
