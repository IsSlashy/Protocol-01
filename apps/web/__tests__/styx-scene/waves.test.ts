// Ported from the front end Spizz made for Styx (styx-fe, commit 1369253, src/scene/waves.test.ts).
// Only the import paths changed.
import { describe, expect, it } from 'vitest'
import { hullHeave, swellHeight } from '@/app/_styx/scene/waves'

const BOAT_Z = -10
const BOW_X = -1.8
const STERN_X = 1.9
const FLOW_SPEED = 0.38

/** Ten seconds of samples, with the river flowing as it does past the gliding boat. */
const over10s = (fn: (t: number) => number) => Array.from({ length: 400 }, (_, i) => fn(i * 0.025))
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length
const spread = (xs: number[]) => Math.sqrt(mean(xs.map((x) => (x - mean(xs)) ** 2)))
function correlation(a: number[], b: number[]) {
  const [ma, mb] = [mean(a), mean(b)]
  const cov = mean(a.map((x, i) => (x - ma) * (b[i] - mb)))
  return cov / (spread(a) * spread(b))
}

describe('hullHeave', () => {
  const heave = over10s((t) => hullHeave(BOW_X, STERN_X, BOAT_Z, t, FLOW_SPEED * t))
  const surfaceMidships = over10s((t) => swellHeight(0, BOAT_Z, t, FLOW_SPEED * t))

  it('rises and falls with the water under the boat', () => {
    expect(correlation(heave, surfaceMidships)).toBeGreaterThan(0.8)
  })

  it('smooths out chop shorter than the hull', () => {
    expect(spread(heave)).toBeLessThan(spread(surfaceMidships))
  })

  it('floats around mean water level', () => {
    expect(Math.abs(mean(heave))).toBeLessThan(0.02)
  })
})
