import { isSceneHeld, onSceneHold } from './busy'
import { createFerryman, type FerrymanFrame } from './ferryman'
import { webgl2 } from './gl'
import { BOAT_WIDTH_IN_FRAME, BOW_IN_FRAME, ntscResolution, pointBudget, sceneLayout } from './layout'
import type { NtscRequest } from './ntsc/pipe'
import { createScreen } from './ntsc/screen'
import { startNtsc, type Ntsc } from './ntsc/start'
import type { PointFrame } from './points'
import { createRisers } from './risers'
import { createRiver } from './river'
import { BASE_FLOW_SPEED, createBoatMotion, createRippleEmitter, MAX_RIPPLES } from './stroke'
import { hullHeave, type WaterFrame } from './waves'

/*
 * The landing's scene: the ferryman on the river of light, ported from the front end Spizz made for Styx
 * (styx-fe, commit 1369253). What changed in the port, and why:
 *  - the assets live under /styx/;
 *  - the NTSC worker is shared with the pool diagram (ntsc/start.ts) instead of one per picture;
 *  - the scene holds still, on its last frame, whenever the app is busy (busy.ts), the tab is hidden, the canvas is
 *    off screen, or the visitor prefers reduced motion (a still at STILL_TIME);
 *  - its clock only runs while it animates, so it resumes where it stopped instead of jumping ahead;
 *  - a lost WebGL context hands the page back to the poster (onFail).
 */

export const VIDEO_SRC = '/styx/ferryman.mp4'
export const POSTER_SRC = '/styx/ferryman-poster.jpg'
/** Largest particle, in CSS pixels. */
const MAX_POINT_CSS_PX = 4
/** Rebuild particle buffers only when the viewport's budget moves by more than this fraction. */
const REBUILD_RATIO = 0.25
/** Scene time (seconds) shown as a still when the viewer prefers reduced motion. */
export const STILL_TIME = 14
/** Longest step the simulation takes, so a stalled or backgrounded tab doesn't lurch forward. */
const MAX_STEP = 0.1
/** How much of the NTSC filter shows on the ferryman: the clean figure goes back over the filtered one at the rest. */
const FERRYMAN_FILTER_SHARE = 0.2
/** The page's ink, so the scene's empty sky is the same black as the stage around it. */
const INK = [7 / 255, 7 / 255, 9 / 255] as const

export interface SceneOptions {
  /** Highest device pixel ratio the canvas renders at: 2 on a desktop, less on a phone. */
  maxPixelRatio?: number
  /** Whether the view goes out through the NTSC filter, and at most how many filtered frames a second. */
  ntsc?: boolean
  ntscFps?: number
  /**
   * Most frames a second drawn while the view is NOT filtered (the filter paces itself at ntscFps). Unset or 0, every
   * display frame is drawn, which on a 120 or 240 Hz screen is two to four times what the eye needs.
   */
  maxFps?: number
  /** The first frame with the ferryman in it is on the canvas: the page can take the poster down. */
  onReady?: () => void
  /** The scene cannot carry on (the WebGL context was lost): the page shows the poster instead. */
  onFail?: (reason: string) => void
}

/** Runs the ferryman scene on `canvas` until the returned cleanup is called. Throws if WebGL2 is unavailable. */
export function startScene(canvas: HTMLCanvasElement, options: SceneOptions = {}): () => void {
  const maxPixelRatio = options.maxPixelRatio ?? 2
  const gl = webgl2(canvas)
  gl.clearColor(INK[0], INK[1], INK[2], 1)
  gl.enable(gl.BLEND)

  let layout = sceneLayout(aspectOf(canvas))
  const river = createRiver(gl, pointBudget(canvas.clientWidth, canvas.clientHeight), layout.boat.z)
  const risers = createRisers(gl, layout.boat.z)
  const ferryman = createFerryman(gl)

  // Detached from the DOM, so no browser pauses it for being "offscreen"; the scene pauses it itself. Muted inline
  // playback is allowed wherever autoplay is.
  const video = document.createElement('video')
  video.src = VIDEO_SRC
  video.muted = true
  video.loop = true
  video.playsInline = true
  video.preload = 'auto'
  let lastVideoTime = -1

  // The poster covers the moment before the first decoded frame, blocked autoplay, and reduced motion.
  const poster = new Image()
  poster.src = POSTER_SRC
  function showPoster() {
    if (!poster.complete || poster.naturalWidth === 0) return
    ferryman.setFrame(poster)
    lastVideoTime = -1
  }

  // The water follows the ferryman: his pole drags rings through the surface and each push surges the boat.
  const boat = createBoatMotion()
  const emitter = createRippleEmitter()
  const rippleData = new Float32Array(MAX_RIPPLES * 4)
  /** The video's clock while it's actually playing; null means the ferryman is a still and the pole isn't moving. */
  const playingVideoTime = () =>
    !video.paused && video.readyState >= video.HAVE_CURRENT_DATA ? video.currentTime : null

  // The whole view goes out through ntsc-rs: filmed at broadcast resolution, filtered in a worker, and shown stretched
  // to the canvas. The clean ferryman then goes back over it, mostly opaque, so he carries only a trace of the effect.
  // If the filter can't run here, the scene is drawn straight to the canvas instead.
  const screen = createScreen(gl)
  let ntsc: Ntsc | null = null
  if (options.ntsc !== false) ntsc = startNtsc(showFiltered, stopFiltering, options.ntscFps)
  let stillPending = false
  /** The ferryman as he was when the frame in flight was filmed, drawn back over it once it comes back filtered. */
  let filmedFerryman: FerrymanFrame | null = null
  let disposed = false
  let announced = false

  /** Tells the page, once, that a frame with the figure in it is up. */
  function announce(withFerryman: boolean) {
    if (announced || !withFerryman) return
    announced = true
    options.onReady?.()
  }

  function showFiltered({ pixels, width, height }: NtscRequest) {
    if (disposed) return
    screen.show(pixels, width, height, canvas.width, canvas.height)
    if (filmedFerryman) ferryman.draw(filmedFerryman, 1 - FERRYMAN_FILTER_SHARE)
    announce(filmedFerryman !== null && ferryman.ready)
    // A still that waited for this frame goes out now: the moment the scene is paused at, or the reduced-motion still.
    if (stillPending) redrawPaused()
  }

  function stopFiltering(message: string) {
    console.warn('NTSC filter unavailable, showing the scene unfiltered:', message)
    ntsc?.close()
    if (!disposed && motion.matches) renderStill()
  }

  const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
  let lastTick = performance.now()
  /** The unfiltered frame rate cap, as a minimum interval between drawn frames (0: none). */
  const frameInterval = options.maxFps && options.maxFps > 0 ? 1000 / options.maxFps : 0
  /** Scene time in seconds. It runs only while the scene animates, so a pause resumes where it stopped. */
  let clock = 0
  let frameId = 0
  /** Whether any of the scene is on screen; scrolled away, it stops rendering and filtering. */
  let onScreen = true
  let held = isSceneHeld()

  function resize() {
    const { clientWidth: width, clientHeight: height } = canvas
    if (width === 0 || height === 0) return
    const pixelRatio = Math.min(window.devicePixelRatio || 1, maxPixelRatio)
    canvas.width = Math.round(width * pixelRatio)
    canvas.height = Math.round(height * pixelRatio)
    layout = sceneLayout(width / height)
    const filmed = ntscResolution(width, height)
    screen.resize(filmed.width, filmed.height)
    const budget = pointBudget(width, height)
    if (Math.abs(budget - river.count) / river.count > REBUILD_RATIO) river.rebuild(budget)
  }

  function waterFrame(still: boolean): WaterFrame {
    rippleData.fill(0)
    if (!still) {
      emitter.ripples.forEach((ring, i) => {
        const worldX = (ring.frameX - 0.5) * layout.boat.size
        rippleData.set([worldX - ring.flowAtBirth, layout.boat.z, ring.bornAt, ring.strength], i * 4)
      })
    }
    const bowX = (BOW_IN_FRAME - 0.5) * layout.boat.size
    return {
      flow: still ? BASE_FLOW_SPEED * STILL_TIME : boat.flow,
      ripples: rippleData,
      wake: [bowX, layout.boat.z, still ? 1 : boat.speed / BASE_FLOW_SPEED],
    }
  }

  /**
   * Films a frame: straight to the canvas, or (when the NTSC filter is running) into the offscreen picture, which is
   * captured and sent to the filter. `still` sends the frame even if the pacing would skip it.
   */
  function render(time: number, water: WaterFrame, now: number, still = false) {
    if (!ntsc || ntsc.pipe.failed) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      gl.viewport(0, 0, canvas.width, canvas.height)
      drawScene(time, water, canvas.height)
      announce(ferryman.ready)
      return
    }
    const { pipe } = ntsc
    // Nothing to film until the page has a size (a tab opened in the background starts at 0 × 0).
    if (screen.width === 0 || screen.height === 0) {
      stillPending ||= still
      return
    }
    if (!pipe.wants(now, still)) {
      // A still that has to wait for the frame in flight goes out as soon as that frame comes back.
      stillPending ||= still
      return
    }
    stillPending = false
    screen.film()
    drawScene(time, water, screen.height)
    // Kept for when the filtered frame comes back; the ripples buffer is reused every frame, so it gets a copy.
    filmedFerryman = ferrymanFrame(time, { ...water, ripples: water.ripples.slice() })
    const pixels = pipe.buffer(screen.width * screen.height * 4)
    screen.capture(pixels)
    pipe.send(pixels, screen.width, screen.height, now)
  }

  /** The boat floats: it rides the swell under its keel instead of letting the waterline climb its hull. */
  function ferrymanFrame(time: number, water: WaterFrame): FerrymanFrame {
    const bowX = (BOW_IN_FRAME - 0.5) * layout.boat.size
    const sternX = bowX + BOAT_WIDTH_IN_FRAME * layout.boat.size
    const heave = hullHeave(bowX, sternX, layout.boat.z, time, water.flow)
    return { viewProj: layout.viewProj, time, boat: { ...layout.boat, bottomY: layout.boat.bottomY + heave }, water }
  }

  /** Draws the scene into the bound target, `targetHeight` device pixels tall. */
  function drawScene(time: number, water: WaterFrame, targetHeight: number) {
    // Upload only when the video has advanced: 24 fps of 1440² uploads, not one per display frame.
    if (!motion.matches && video.readyState >= video.HAVE_CURRENT_DATA && video.currentTime !== lastVideoTime) {
      ferryman.setFrame(video)
      lastVideoTime = video.currentTime
    }
    const frame: PointFrame = {
      viewProj: layout.viewProj,
      time,
      halfWidthSlope: layout.halfWidthSlope,
      pixelsPerUnit: targetHeight / (2 * layout.tanHalfFovY),
      maxPointSize: (MAX_POINT_CSS_PX * targetHeight) / Math.max(1, canvas.clientHeight),
      eyeY: layout.eye[1],
      topEdgeSlope: layout.topEdgeSlope,
      water,
    }
    gl.clear(gl.COLOR_BUFFER_BIT)
    river.drawFar(frame)
    risers.drawFar(frame)
    ferryman.draw(ferrymanFrame(time, water))
    river.drawNear(frame)
    risers.drawNear(frame)
  }

  function tick(now: number) {
    // Unfiltered, a frame is drawn at most every frameInterval; the skipped ticks cost one comparison, and the clock
    // simply takes the longer step on the next drawn frame. (Filtered, the pipe paces the frames itself.)
    if (frameInterval > 0 && (!ntsc || ntsc.pipe.failed) && now - lastTick < frameInterval - 2) {
      frameId = requestAnimationFrame(tick)
      return
    }
    const dt = Math.min((now - lastTick) / 1000, MAX_STEP)
    lastTick = now
    clock += dt
    const videoTime = playingVideoTime()
    boat.step(dt, videoTime)
    emitter.update(videoTime, clock, boat.flow)
    render(clock, waterFrame(false), now)
    frameId = requestAnimationFrame(tick)
  }

  function renderStill() {
    render(STILL_TIME, waterFrame(true), performance.now(), true)
  }

  /** One frame while paused (after a resize cleared the canvas, or once the poster arrives): the moment it stopped at. */
  function redrawPaused() {
    if (motion.matches) renderStill()
    else render(clock, waterFrame(false), performance.now(), true)
  }

  /** Whether the scene should be animating right now. */
  function running() {
    return !motion.matches && onScreen && !held && document.visibilityState !== 'hidden'
  }

  function update() {
    cancelAnimationFrame(frameId)
    if (disposed) return
    if (motion.matches) {
      video.pause()
      showPoster()
      renderStill()
    } else if (!running()) {
      // Held: the canvas keeps its last frame and nothing more is drawn, uploaded or filtered.
      video.pause()
    } else {
      // If autoplay is blocked (e.g. iOS Low Power Mode) the poster simply stays up.
      video.play().catch(() => {})
      lastTick = performance.now()
      frameId = requestAnimationFrame(tick)
    }
  }

  // Visible means some area on screen: an edge merely touching the viewport counts as "intersecting".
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
      if (!running()) redrawPaused()
    })
  }

  function onPosterLoad() {
    if (lastVideoTime < 0) showPoster()
    if (!running()) redrawPaused()
  }

  function onVisibility() {
    update()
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

  poster.addEventListener('load', onPosterLoad)
  window.addEventListener('resize', onResize)
  // The canvas can change size with no window resize (a box in a page, laid out again when its words reflow).
  const sizeWatch = typeof ResizeObserver === 'function' ? new ResizeObserver(onResize) : null
  sizeWatch?.observe(canvas)
  motion.addEventListener('change', update)
  document.addEventListener('visibilitychange', onVisibility)
  canvas.addEventListener('webglcontextlost', onContextLost)
  resize()
  update()

  function stop() {
    if (disposed) return
    disposed = true
    cancelAnimationFrame(frameId)
    cancelAnimationFrame(resizeFrame)
    ntsc?.close()
    releaseHold()
    poster.removeEventListener('load', onPosterLoad)
    window.removeEventListener('resize', onResize)
    sizeWatch?.disconnect()
    motion.removeEventListener('change', update)
    document.removeEventListener('visibilitychange', onVisibility)
    canvas.removeEventListener('webglcontextlost', onContextLost)
    visibility.disconnect()
    video.pause()
    video.removeAttribute('src')
    video.load()
    if (!gl.isContextLost()) {
      river.dispose()
      risers.dispose()
      ferryman.dispose()
      screen.dispose()
    }
  }

  return stop
}

function aspectOf(canvas: HTMLCanvasElement) {
  const { clientWidth: width, clientHeight: height } = canvas
  return width > 0 && height > 0 ? width / height : 16 / 9
}
