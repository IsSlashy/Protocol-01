import { shadeCover, type VeilCell } from './veil'

/**
 * The pool diagram's model, in the diagram's own units (its SVG viewBox), ported from the front end Spizz made for
 * Styx (styx-fe, commit 1369253). The pool is a stepped disc cut out of the veil's cover, with water inside that
 * turns as an eddy, the notes carried in it with the drops. One cycle: the new note your payment funds comes in
 * through the top box, the eddy carries it among the unspent notes, and an older note, the one you spend, goes out
 * through the bottom box. What the drawing cannot show is said beside it in words (app/_styx/PoolDiagram.tsx): the
 * older note is handed out by this deployment, which knows which one it handed out.
 */

/** The cells, the size of the hero's veil cells, and the disc: cells whose centres lie within `r` are open. */
export const CELL = 30
export const POOL = { cx: 150, cy: 270, r: 128 } as const
/** The cover around the black fades from the veil's edge gray to the page over this many cells. */
const POOL_FADE = 3

/** A box in the diagram's units. */
export interface Box {
  x: number
  y: number
  width: number
  height: number
}

/** The disc's bounds: the whole cells, either side of its centre, whose centres fall within `r`. */
const HALF = Math.ceil(POOL.r / CELL - 0.5) * CELL
export const DISC = { left: POOL.cx - HALF, right: POOL.cx + HALF, top: POOL.cy - HALF, bottom: POOL.cy + HALF }

/**
 * The rest of the black, all on the cells so the cover's gradient wraps the whole shape: a channel two cells wide
 * and two long above and below the disc, and at their ends the leaves, six cells by two.
 */
const CHANNEL = 2 * CELL
const LEAF = { width: 6 * CELL, height: 2 * CELL }
export const CHANNELS: Box[] = [
  { x: POOL.cx - CHANNEL / 2, y: DISC.top - CHANNEL, width: CHANNEL, height: CHANNEL },
  { x: POOL.cx - CHANNEL / 2, y: DISC.bottom, width: CHANNEL, height: CHANNEL },
]
export const LEAVES = {
  top: { x: POOL.cx - LEAF.width / 2, y: DISC.top - CHANNEL - LEAF.height, ...LEAF },
  bottom: { x: POOL.cx - LEAF.width / 2, y: DISC.bottom + CHANNEL, ...LEAF },
} satisfies Record<string, Box>

export interface PoolCell {
  /** Top-left corner. */
  x: number
  y: number
  open: boolean
  /** How far into the cover a closed cell sits: 0 at the black's edge, 1 where it has faded into the page. */
  depth: number
}

const within = (box: Box, x: number, y: number) =>
  x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height

/**
 * The cells around the diagram's black: open where the disc, the channels and the leaves are, and the cover around
 * them all shaded as the hero's veil is.
 */
export function poolCells(): PoolCell[] {
  const boxes = [...CHANNELS, LEAVES.top, LEAVES.bottom]
  const left = DISC.left - POOL_FADE * CELL
  const top = LEAVES.top.y - POOL_FADE * CELL
  const cols = (DISC.right - DISC.left) / CELL + 2 * POOL_FADE
  const rows = (LEAVES.bottom.y + LEAF.height - LEAVES.top.y) / CELL + 2 * POOL_FADE
  const grid: VeilCell[][] = []
  for (let row = 0; row < rows; row++) {
    const line: VeilCell[] = []
    for (let col = 0; col < cols; col++) {
      const x = left + (col + 0.5) * CELL
      const y = top + (row + 0.5) * CELL
      const open = Math.hypot(x - POOL.cx, y - POOL.cy) < POOL.r || boxes.some((box) => within(box, x, y))
      line.push({ covered: !open, depth: 1 })
    }
    grid.push(line)
  }
  shadeCover(grid, POOL_FADE)
  return grid.flatMap((line, row) =>
    line.map((cell, col) => ({
      x: left + col * CELL,
      y: top + row * CELL,
      open: !cell.covered,
      depth: cell.depth,
    })),
  )
}

/**
 * How far a point has crossed into the pool through a channel, given the disc's top and bottom edges: 0 at either
 * edge, 1 a cell inside. Notes crossfade over that cell between the crisp channel and the filtered pool.
 */
export function inside(y: number, top: number, bottom: number) {
  return Math.min(1, Math.max(0, Math.min(y - top, bottom - y) / CELL))
}

/** One cycle of the story, in seconds. */
export const CYCLE = 10

export interface PoolMoment {
  /** Your note: fading in at the top box, its path (0 at the box, 1 settled in the pool), and how much it stands out. */
  enterVisible: number
  enter: number
  marked: number
  /** The spent note: picked out in the pool, its path out (0 in the pool, 1 at the bottom box), and fading away there. */
  selected: number
  exit: number
  exitVisible: number
  /** Emphasis on the bottom box once the spent note has arrived there. */
  valid: number
}

const ramp = (t: number, from: number, to: number) => Math.min(1, Math.max(0, (t - from) / (to - from)))
const ease = (p: number) => p * p * (3 - 2 * p)

export function poolMoment(time: number): PoolMoment {
  const t = ((time % CYCLE) + CYCLE) % CYCLE
  return {
    enterVisible: ramp(t, 0, 0.6),
    enter: ease(ramp(t, 0.6, 2.2)),
    // Faded while the eddy carries it, so by the time a note is picked there's nothing left to follow it by.
    marked: 1 - ramp(t, 2.6, 4.6),
    selected: ramp(t, 4.8, 5.3),
    exit: ease(ramp(t, 5.3, 7.2)),
    exitVisible: 1 - ramp(t, 9.0, 9.5),
    valid: ramp(t, 7.0, 7.6) * (1 - ramp(t, 9.0, 9.5)),
  }
}

/**
 * The eddy: every particle, drop or note, circles the centre (inner ones faster, and each at its own pace within
 * that) while drifting in and out, so neighbours part within seconds and nothing keeps its place. Radians per second
 * at the centre, the share of that left at the rim, and how far a particle's own pace strays either way.
 */
const SPIN = 0.45
const SPIN_AT_RIM = 0.45
const PACE_SPREAD = 0.4

export interface Particle {
  radius: number
  angle: number
  /** Its own pace, a multiple of the eddy's at its radius. */
  pace: number
  /** How far it drifts in and out, how fast, and where in that drift it starts (0..1). */
  wander: number
  wanderRate: number
  phase: number
  size: number
}

/** `count` particles spread evenly over a disc of radius `reach` (drift included), a quarter of them big. */
export function createParticles(count: number, reach: number, wander: number, random: () => number): Particle[] {
  return Array.from({ length: count }, () => {
    const drift = wander * random()
    return {
      radius: Math.sqrt(random()) * (reach - drift),
      angle: random() * 2 * Math.PI,
      pace: 1 + PACE_SPREAD * (2 * random() - 1),
      wander: drift,
      wanderRate: 0.25 + 0.35 * random(),
      phase: random(),
      size: random() < 0.25 ? 5 : 3,
    }
  })
}

/** Where a particle is at `time`, and how brightly it catches the light (0 dim to 2 bright) as spiral bands turn. */
export function particleAt(particle: Particle, time: number) {
  const r = Math.max(0, particle.radius + particle.wander * Math.sin(time * particle.wanderRate + particle.phase * 6.3))
  // The pace goes by the particle's own ring, not where its drift has taken it, so it turns smoothly.
  const spin = particle.pace * SPIN * (1 - (1 - SPIN_AT_RIM) * Math.min(1, particle.radius / POOL.r))
  const angle = particle.angle - time * spin
  const band = 0.6 * Math.sin(3 * angle + 0.06 * r - 1.4 * time) + 0.8 * (particle.phase - 0.5)
  const level: 0 | 1 | 2 = band > 0.35 ? 2 : band > -0.2 ? 1 : 0
  return { x: POOL.cx + r * Math.cos(angle), y: POOL.cy + r * Math.sin(angle), level }
}
