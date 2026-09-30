/**
 * The ferryman's poling stroke, measured from the clip by scripts/fit-pole-stroke.py, and the water it drives:
 * rings where the shaft drags through the surface, and the boat surging forward on each push.
 */

/** The pose repeats every 3.5 s (the trimmed clip is 166 frames, just under two strokes). */
export const STROKE_SECONDS = 3.5
/** Fourier fits over one stroke, [a0, a1, b1, a2, b2, a3, b3], in fractions of the video frame. */
const CROSSING_X = [0.2538, -0.0406, -0.0275, 0.0006, 0.0067, -0.0007, -0.0012]
const TIP_DEPTH = [0.0726, -0.0459, 0.0048, 0.0004, -0.0032, -0.0002, 0.0001]

/** Fastest the shaft moves along the surface in the fitted stroke (frame widths per second). */
const PEAK_SHAFT_SPEED = 0.098
/** Scene seconds between rings, and the weakest ring worth drawing. */
const RING_INTERVAL = 0.15
const MIN_RING_STRENGTH = 0.15
export const MAX_RIPPLES = 16

/** River speed past the boat (world units per second) when it glides, and the extra a full push adds. */
export const BASE_FLOW_SPEED = 0.38
const SURGE = 0.6
/** Seconds for the boat's speed to catch up with the push. */
const INERTIA = 0.8

export interface PoleState {
  /** Where the shaft crosses mean water level, as a fraction of the frame's width. */
  crossingX: number
  /** How fast that crossing moves along the frame (frame widths per second); positive pushes toward the stern. */
  velocityX: number
  /** How far the hidden tip sits below the waterline, as a fraction of the frame's height. */
  tipDepth: number
}

export interface Ripple {
  frameX: number
  bornAt: number
  /** The river's travelled distance when the ring was born, so the ring can drift downstream with it. */
  flowAtBirth: number
  strength: number
}

export function poleAt(videoTime: number): PoleState {
  const phase = (videoTime / STROKE_SECONDS) % 1
  return {
    crossingX: fourier(CROSSING_X, phase),
    velocityX: fourierSlope(CROSSING_X, phase) / STROKE_SECONDS,
    tipDepth: fourier(TIP_DEPTH, phase),
  }
}

/** Drops rings where the shaft drags through the surface, stronger the faster it moves. */
export function createRippleEmitter() {
  const ripples: Ripple[] = []
  let lastRing = -Infinity

  return {
    ripples: ripples as readonly Ripple[],
    /** `videoTime` is null while the video isn't playing: the pole is still, so it makes no rings. */
    update(videoTime: number | null, sceneTime: number, flow: number) {
      if (videoTime === null || sceneTime - lastRing < RING_INTERVAL) return
      const pole = poleAt(videoTime)
      const strength = Math.min(1, Math.abs(pole.velocityX) / PEAK_SHAFT_SPEED)
      if (strength < MIN_RING_STRENGTH) return
      lastRing = sceneTime
      ripples.push({ frameX: pole.crossingX, bornAt: sceneTime, flowAtBirth: flow, strength })
      if (ripples.length > MAX_RIPPLES) ripples.shift()
    },
  }
}

/**
 * The boat's speed through the water, which the scene shows as the river's speed past a boat held in frame.
 * Pushing the pole toward the stern drives it forward; between pushes it glides.
 */
export function createBoatMotion() {
  let speed = BASE_FLOW_SPEED
  let flow = 0

  return {
    get speed() {
      return speed
    },
    /** Total distance the river has carried past the boat, in world units. */
    get flow() {
      return flow
    },
    /** `videoTime` is null while the video isn't playing: no stroke, so the boat glides. */
    step(dt: number, videoTime: number | null) {
      const push = videoTime === null ? 0 : Math.max(0, poleAt(videoTime).velocityX / PEAK_SHAFT_SPEED)
      const target = BASE_FLOW_SPEED * (1 + SURGE * Math.min(1, push))
      speed += (target - speed) * (1 - Math.exp(-dt / INERTIA))
      flow += speed * dt
    },
  }
}

function fourier(c: readonly number[], phase: number) {
  let sum = c[0]
  for (let n = 1; n <= 3; n++) {
    const angle = 2 * Math.PI * n * phase
    sum += c[2 * n - 1] * Math.cos(angle) + c[2 * n] * Math.sin(angle)
  }
  return sum
}

/** d/dphase of `fourier`. */
function fourierSlope(c: readonly number[], phase: number) {
  let sum = 0
  for (let n = 1; n <= 3; n++) {
    const angle = 2 * Math.PI * n * phase
    sum += 2 * Math.PI * n * (c[2 * n] * Math.cos(angle) - c[2 * n - 1] * Math.sin(angle))
  }
  return sum
}
