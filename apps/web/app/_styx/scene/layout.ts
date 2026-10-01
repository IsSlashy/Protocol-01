import { lookAt, multiply, perspective, projectToNdc, type Mat4, type Vec3 } from './math'

const FOV_Y = (40 * Math.PI) / 180

/** Where the horizon and the boat's waterline land, as fractions of viewport height from the top. */
export interface ScenePlacement {
  horizonFromTop: number
  waterlineFromTop: number
}

/** The landing's framing: the horizon 62% down the viewport, mean water level at the boat 76% down. */
export const HERO_PLACEMENT: ScenePlacement = { horizonFromTop: 0.62, waterlineFromTop: 0.76 }
/** World distance from the camera to the boat's plane; the rest of the scene scales from it. */
const BOAT_DISTANCE = 10
/** The square video frame's height as a fraction of viewport height. */
const BOAT_FRAME_HEIGHT = 0.7
/** Widest the visible boat may get, as a fraction of viewport width (binds on portrait screens). */
const MAX_BOAT_WIDTH = 0.85

/**
 * Measured from the clip: the boat spans 0.74 of the frame's width with its bow at 0.14 across, and its waterline
 * sits 0.68 down the frame.
 */
export const BOAT_WIDTH_IN_FRAME = 0.74
export const BOW_IN_FRAME = 0.14
export const WATERLINE_IN_FRAME = 0.68
/** Also measured: the figure's head at 0.19 down the frame, the hull's bottom at 0.73. */
const HEAD_IN_FRAME = 0.19
const HULL_BOTTOM_IN_FRAME = 0.73

/** Particle counts anchored to a phone and a laptop viewport, interpolated by area and clamped. */
const PHONE = { area: 375 * 812, points: 12_000 }
const DESKTOP = { area: 1440 * 900, points: 35_000 }
const MIN_POINTS = 8_000
const MAX_POINTS = 60_000

export interface SceneLayout {
  viewProj: Mat4
  eye: Vec3
  tanHalfFovY: number
  /** The visible half-width of the water at camera depth d is d * halfWidthSlope. */
  halfWidthSlope: number
  /** At distance d straight ahead, the top edge of the screen is at world height eye.y + d * topEdgeSlope. */
  topEdgeSlope: number
  /** The video quad: square, centered on x = 0, standing upright at world z. */
  boat: { z: number; size: number; bottomY: number }
}

export function sceneLayout(aspect: number, placement: ScenePlacement = HERO_PLACEMENT): SceneLayout {
  const tanHalfFovY = Math.tan(FOV_Y / 2)
  // A screen row sits atan(ndcY · tan(fov/2)) off the view axis. Pitch up until the horizon lands on its row,
  // then raise the camera until mean water level at the boat lands on the waterline row.
  const angleBelowAxis = (fromTop: number) => Math.atan((2 * fromTop - 1) * tanHalfFovY)
  const pitch = angleBelowAxis(placement.horizonFromTop)
  const eyeY = BOAT_DISTANCE * Math.tan(angleBelowAxis(placement.waterlineFromTop) - pitch)
  const eye: Vec3 = [0, eyeY, 0]
  const target: Vec3 = [0, eyeY + Math.sin(pitch), -Math.cos(pitch)]
  const viewProj = multiply(perspective(FOV_Y, aspect, 0.1, 200), lookAt(eye, target, [0, 1, 0]))

  // Camera-space depth of the boat's waterline sets how many world units a fraction of the screen spans there.
  const depth = BOAT_DISTANCE * Math.cos(pitch) - eyeY * Math.sin(pitch)
  const heightFraction = Math.min(BOAT_FRAME_HEIGHT, (MAX_BOAT_WIDTH * aspect) / BOAT_WIDTH_IN_FRAME)
  const size = 2 * heightFraction * depth * tanHalfFovY
  return {
    viewProj,
    eye,
    tanHalfFovY,
    halfWidthSlope: tanHalfFovY * aspect,
    topEdgeSlope: Math.tan(pitch + FOV_Y / 2),
    boat: { z: -BOAT_DISTANCE, size, bottomY: -(1 - WATERLINE_IN_FRAME) * size },
  }
}

/** Where the boat and ferryman land on screen: a box in fractions of the viewport, from its top-left. */
export function boatScreenBox(aspect: number, placement: ScenePlacement = HERO_PLACEMENT) {
  const { viewProj, boat } = sceneLayout(aspect, placement)
  const [left] = projectToNdc(viewProj, [(BOW_IN_FRAME - 0.5) * boat.size, 0, boat.z])
  const [right] = projectToNdc(viewProj, [(BOW_IN_FRAME + BOAT_WIDTH_IN_FRAME - 0.5) * boat.size, 0, boat.z])
  const [, top] = projectToNdc(viewProj, [0, boat.bottomY + (1 - HEAD_IN_FRAME) * boat.size, boat.z])
  const [, bottom] = projectToNdc(viewProj, [0, boat.bottomY + (1 - HULL_BOTTOM_IN_FRAME) * boat.size, boat.z])
  return { x: (left + 1) / 2, y: (1 - top) / 2, width: (right - left) / 2, height: (top - bottom) / 2 }
}

/**
 * The whole video frame (the square quad the clip is drawn on) as a box in fractions of the viewport. The page shows
 * the poster in this box before the scene has drawn anything, so the still sits exactly where the live figure will.
 */
export function frameScreenBox(aspect: number, placement: ScenePlacement = HERO_PLACEMENT) {
  const { viewProj, boat } = sceneLayout(aspect, placement)
  // Sides measured at mean water level and the top and bottom on the centre line, as boatScreenBox does.
  const [left] = projectToNdc(viewProj, [-0.5 * boat.size, 0, boat.z])
  const [right] = projectToNdc(viewProj, [0.5 * boat.size, 0, boat.z])
  const [, top] = projectToNdc(viewProj, [0, boat.bottomY + boat.size, boat.z])
  const [, bottom] = projectToNdc(viewProj, [0, boat.bottomY, boat.z])
  return { x: (left + 1) / 2, y: (1 - top) / 2, width: (right - left) / 2, height: (top - bottom) / 2 }
}

/** NTSC's 480 scanlines, or 360 on phone-sized screens so their slower CPUs keep up with the filter. */
const NTSC_LINES = 480
const PHONE_LINES = 360
const PHONE_SHORT_SIDE = 500

/** The resolution the scene is filmed at for the NTSC filter: its short side spans 480 (or 360) scanlines. */
export function ntscResolution(cssWidth: number, cssHeight: number) {
  const shortSide = Math.min(cssWidth, cssHeight)
  if (shortSide <= 0) return { width: 0, height: 0 }
  const scale = (shortSide < PHONE_SHORT_SIDE ? PHONE_LINES : NTSC_LINES) / shortSide
  return { width: Math.round(cssWidth * scale), height: Math.round(cssHeight * scale) }
}

export function pointBudget(cssWidth: number, cssHeight: number): number {
  const t = (cssWidth * cssHeight - PHONE.area) / (DESKTOP.area - PHONE.area)
  const points = PHONE.points + t * (DESKTOP.points - PHONE.points)
  return Math.round(Math.min(MAX_POINTS, Math.max(MIN_POINTS, points)))
}
