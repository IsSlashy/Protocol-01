import { isSceneHeld, onSceneHold } from './busy'
import { webgl2 } from './gl'
import { pointBudget, sceneLayout, type ScenePlacement } from './layout'
import type { PointFrame } from './points'
import { createRisers } from './risers'
import { createRiver } from './river'
import { BASE_FLOW_SPEED, MAX_RIPPLES } from './stroke'
import type { WaterFrame } from './waves'

/*
 * The calm river: the ground behind the app at /app.
 *
 * The landing's water without the landing's weight: no ferryman, no video, no NTSC filter, a third of the particles,
 * a slower current and a few souls rising. It exists to sit behind a tool that runs a STARK prover, so every choice
 * below is about staying out of its way:
 *  - 'low-power' GPU, no antialiasing, no depth or stencil buffer;
 *  - device pixel ratio 1 on a phone (a coarse pointer) and 1.5 elsewhere;
 *  - at most 30 frames a second;
 *  - frozen on its last frame while the app is busy (busy.ts), while the tab is hidden, while the canvas is off screen,
 *    and for good under prefers-reduced-motion (a single still frame);
 *  - its clock only runs while it animates.
 */

/** A share of the landing's particle budget. */
const BUDGET_SHARE = 0.35
/** A slower current than the landing's gliding boat. */
const FLOW_SPEED = BASE_FLOW_SPEED * 0.55
/** Fewer spray drops (no boat stirs the water here) and a handful of ascenders. */
const RISERS = { spray: 320, ascenders: 70 }
/** A higher horizon than the landing's, so the margins around the app show water rather than sky. */
export const CALM_PLACEMENT: ScenePlacement = { horizonFromTop: 0.4, waterlineFromTop: 0.58 }
/** Largest particle, in CSS pixels: a little finer than the landing's, since this river sits behind a tool. */
const MAX_POINT_CSS_PX = 3
/** 30 frames a second at most. */
const FRAME_INTERVAL_MS = 1000 / 30
/** Longest step the clock takes, so a stalled tab doesn't lurch forward. */
const MAX_STEP = 0.1
/**
 * The still shown under reduced motion, and the moment public/styx/calm-river.jpg was rendered at (1920 x 1200, DPR
 * 1, from this module), so the live river starts on the frame the still shows.
 */
export const CALM_STILL_TIME = 21
const INK = [7 / 255, 7 / 255, 9 / 255] as const

export interface CalmOptions {
  /** Highest device pixel ratio the canvas renders at (1 on a phone, 1.5 elsewhere, chosen by the component). */
  maxPixelRatio?: number
  /** Scene time to start from; the still before any script runs was rendered at CALM_STILL_TIME. */
  startTime?: number
  /** Where the horizon and the waterline land in the canvas: CALM_PLACEMENT unless a page frames it otherwise. */
  placement?: ScenePlacement
  onReady?: () => void
  onFail?: (reason: string) => void
}

/** Runs the calm river on `canvas` until the returned cleanup is called. Throws if WebGL2 is unavailable. */
export function startCalmRiver(canvas: HTMLCanvasElement, options: CalmOptions = {}): () => void {
  const maxPixelRatio = options.maxPixelRatio ?? 1.5
  const placement = options.placement ?? CALM_PLACEMENT
  const gl = webgl2(canvas, 'low-power')
  gl.clearColor(INK[0], INK[1], INK[2], 1)
  gl.enable(gl.BLEND)

  let layout = sceneLayout(aspectOf(canvas), placement)
  const budget = (width: number, height: number) => Math.round(pointBudget(width, height) * BUDGET_SHARE)
  const river = createRiver(gl, budget(canvas.clientWidth || 1440, canvas.clientHeight || 900), layout.boat.z)
  const risers = createRisers(gl, layout.boat.z, RISERS)
  const ripples = new Float32Array(MAX_RIPPLES * 4)

  const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
  let clock = options.startTime ?? CALM_STILL_TIME
  let lastTick = performance.now()
  let lastFrame = -Infinity
  let frameId = 0
  let onScreen = true
  let held = isSceneHeld()
  let disposed = false
  let announced = false

  function resize() {
    const { clientWidth: width, clientHeight: height } = canvas
    if (width === 0 || height === 0) return
    const ratio = Math.min(window.devicePixelRatio || 1, maxPixelRatio)
    canvas.width = Math.round(width * ratio)
    canvas.height = Math.round(height * ratio)
    layout = sceneLayout(width / height, placement)
    const next = budget(width, height)
    if (Math.abs(next - river.count) / river.count > 0.25) river.rebuild(next)
  }

  function draw(time: number) {
    // No boat: no wake and no rings, only the swells carried downstream.
    const water: WaterFrame = { flow: time * FLOW_SPEED, ripples, wake: [0, layout.boat.z, 0] }
    const frame: PointFrame = {
      viewProj: layout.viewProj,
      time,
      halfWidthSlope: layout.halfWidthSlope,
      pixelsPerUnit: canvas.height / (2 * layout.tanHalfFovY),
      maxPointSize: (MAX_POINT_CSS_PX * canvas.height) / Math.max(1, canvas.clientHeight),
      eyeY: layout.eye[1],
      topEdgeSlope: layout.topEdgeSlope,
      water,
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, canvas.width, canvas.height)
    gl.clear(gl.COLOR_BUFFER_BIT)
    river.drawFar(frame)
    risers.drawFar(frame)
    river.drawNear(frame)
    risers.drawNear(frame)
    if (!announced) {
      announced = true
      options.onReady?.()
    }
  }

  function tick(now: number) {
    frameId = requestAnimationFrame(tick)
    // 30 frames a second at most: a 60 or 120 Hz display skips every other tick or more.
    if (now - lastFrame < FRAME_INTERVAL_MS - 2) return
    lastFrame = now
    clock += Math.min((now - lastTick) / 1000, MAX_STEP)
    lastTick = now
    draw(clock)
  }

  function running() {
    return !motion.matches && onScreen && !held && document.visibilityState !== 'hidden'
  }

  function update() {
    cancelAnimationFrame(frameId)
    if (disposed) return
    if (motion.matches) {
      draw(CALM_STILL_TIME)
    } else if (running()) {
      lastTick = performance.now()
      lastFrame = -Infinity
      frameId = requestAnimationFrame(tick)
    }
  }

  const visibility = new IntersectionObserver(
    ([entry]) => {
      const visible = entry.intersectionRatio > 0
      if (visible === onScreen) return
      onScreen = visible
      update()
    },
    { threshold: [0, 0.01] },
  )
  visibility.observe(canvas)

  let resizeFrame = 0
  function onResize() {
    cancelAnimationFrame(resizeFrame)
    resizeFrame = requestAnimationFrame(() => {
      resize()
      // Resizing clears the canvas; a paused river puts its last moment back.
      if (!running()) draw(motion.matches ? CALM_STILL_TIME : clock)
    })
  }

  function onContextLost(event: Event) {
    event.preventDefault()
    stop()
    options.onFail?.('WebGL context lost')
  }

  const releaseHold = onSceneHold((next) => {
    held = next
    update()
  })
  window.addEventListener('resize', onResize)
  // The canvas can change size with no window resize (a masthead laid out again when its words reflow).
  const sizeWatch = typeof ResizeObserver === 'function' ? new ResizeObserver(onResize) : null
  sizeWatch?.observe(canvas)
  motion.addEventListener('change', update)
  document.addEventListener('visibilitychange', update)
  canvas.addEventListener('webglcontextlost', onContextLost)
  resize()
  // One frame straight away, whatever the state, so the canvas never comes up empty over the still.
  draw(motion.matches ? CALM_STILL_TIME : clock)
  update()

  function stop() {
    if (disposed) return
    disposed = true
    cancelAnimationFrame(frameId)
    cancelAnimationFrame(resizeFrame)
    releaseHold()
    window.removeEventListener('resize', onResize)
    sizeWatch?.disconnect()
    motion.removeEventListener('change', update)
    document.removeEventListener('visibilitychange', update)
    canvas.removeEventListener('webglcontextlost', onContextLost)
    visibility.disconnect()
    if (!gl.isContextLost()) {
      river.dispose()
      risers.dispose()
    }
  }

  return stop
}

function aspectOf(canvas: HTMLCanvasElement) {
  const { clientWidth: width, clientHeight: height } = canvas
  return width > 0 && height > 0 ? width / height : 16 / 9
}
