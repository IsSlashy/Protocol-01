// Ported from the front end Spizz made for Styx (styx-fe, commit 1369253, src/scene/stroke.test.ts).
// Only the import paths changed.
import { describe, expect, it } from 'vitest'
import {
  BASE_FLOW_SPEED,
  createBoatMotion,
  createRippleEmitter,
  MAX_RIPPLES,
  poleAt,
  STROKE_SECONDS,
  type Ripple,
} from '@/app/_styx/scene/stroke'

const FRAME = 1 / 60

/** Steps an emitter and a boat through `seconds` of playback, as the engine's frame loop does. */
function play(seconds: number, playing = true) {
  const emitter = createRippleEmitter()
  const boat = createBoatMotion()
  const speeds: { time: number; speed: number }[] = []
  for (let time = 0; time < seconds; time += FRAME) {
    const videoTime = playing ? time : null
    boat.step(FRAME, videoTime)
    emitter.update(videoTime, time, boat.flow)
    speeds.push({ time, speed: boat.speed })
  }
  return { emitter, boat, speeds }
}

const speedNear = (speeds: { time: number; speed: number }[], time: number) =>
  speeds.reduce((best, s) => (Math.abs(s.time - time) < Math.abs(best.time - time) ? s : best)).speed
const strongest = (ripples: readonly Ripple[], from: number, to: number) =>
  Math.max(0, ...ripples.filter((r) => r.bornAt >= from && r.bornAt <= to).map((r) => r.strength))

describe('poleAt', () => {
  it('repeats every stroke', () => {
    const a = poleAt(0.7)
    const b = poleAt(0.7 + STROKE_SECONDS)
    expect(b.crossingX).toBeCloseTo(a.crossingX, 6)
    expect(b.velocityX).toBeCloseTo(a.velocityX, 6)
    expect(b.tipDepth).toBeCloseTo(a.tipDepth, 6)
  })

  it('crosses the surface where the clip shows the shaft', () => {
    expect(poleAt(0.5).crossingX).toBeCloseTo(0.212, 1)
    expect(poleAt(2.0).crossingX).toBeCloseTo(0.306, 1)
  })

  it('pushes toward the stern mid-stroke and swings back after', () => {
    expect(poleAt(1.5).velocityX).toBeGreaterThan(0.05)
    expect(poleAt(3.0).velocityX).toBeLessThan(-0.05)
  })

  it('sinks the tip deepest during the push', () => {
    expect(poleAt(2.0).tipDepth).toBeGreaterThan(poleAt(0.25).tipDepth + 0.05)
  })
})

describe('createRippleEmitter', () => {
  it('drops rings where the shaft drags through the water', () => {
    const { emitter } = play(STROKE_SECONDS)
    expect(emitter.ripples.length).toBeGreaterThan(0)
    for (const ripple of emitter.ripples) {
      expect(ripple.strength).toBeGreaterThan(0)
      expect(ripple.strength).toBeLessThanOrEqual(1)
      expect(ripple.frameX).toBeGreaterThan(0.18)
      expect(ripple.frameX).toBeLessThan(0.34)
    }
  })

  it('makes stronger rings mid-push than at the turn of the stroke', () => {
    const { emitter } = play(2)
    expect(strongest(emitter.ripples, 1.3, 1.7)).toBeGreaterThan(strongest(emitter.ripples, 0.3, 0.7))
  })

  it('makes no rings while the video is not playing', () => {
    expect(play(STROKE_SECONDS, false).emitter.ripples).toHaveLength(0)
  })

  it(`keeps only the newest ${MAX_RIPPLES} rings`, () => {
    const { emitter } = play(10)
    expect(emitter.ripples).toHaveLength(MAX_RIPPLES)
    const births = emitter.ripples.map((r) => r.bornAt)
    expect(births).toEqual([...births].sort((a, b) => a - b))
    expect(births.at(-1)).toBeGreaterThan(9)
  })
})

describe('createBoatMotion', () => {
  it('surges during the push and eases off during the recovery', () => {
    const { speeds } = play(2 * STROKE_SECONDS)
    // Second stroke, so the boat's inertia has settled.
    const pushEnd = speedNear(speeds, STROKE_SECONDS + 2.1)
    const recoveryEnd = speedNear(speeds, STROKE_SECONDS + 3.4)
    expect(pushEnd).toBeGreaterThan(recoveryEnd * 1.15)
    expect(recoveryEnd).toBeGreaterThanOrEqual(BASE_FLOW_SPEED)
  })

  it('glides at the base speed without a stroke', () => {
    const { boat } = play(10, false)
    expect(boat.speed).toBeCloseTo(BASE_FLOW_SPEED, 6)
    expect(boat.flow).toBeCloseTo(BASE_FLOW_SPEED * 10, 1)
  })
})
