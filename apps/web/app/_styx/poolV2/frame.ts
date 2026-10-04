import { mulberry32 } from "../scene/points";
import { CELL, createParticles, DISC, inside, particleAt, POOL } from "../veil/pool";
import { BIRTH, CURL, DOORS, PAY_IN, SPLIT, type Point } from "./shape";

/*
 * The moving parts of the v2 pool diagram (PoolDiagramV2.tsx), pure so they can be tested without a canvas. Same
 * eddy, drops and notes as the v1 diagram (PoolDiagram.tsx); the story is "the crowd and the split" (founder
 * 2026-10-04):
 *
 *  - three deposits come down three channels, one after the other, and join the crowd (their boxes say their amounts;
 *    the deposits are public);
 *  - every note in the pool is the same gray square with no number: notes of different hidden amounts look alike;
 *  - the payment: several notes light up at once, the crowd it may have come from. None of them leaves or fades: the
 *    lit set is the message. A sealed note is born at the bottom mouth, goes down to the receiver, and its change
 *    splits off in the channel and curls back into the pool, where it fades to the same gray as the rest.
 *
 * The crowd keeps a constant size: at the start of each cycle the four oldest notes fade where they are and come back
 * as that cycle's three deposits and its change. They are never notes that were lit in the cycle before.
 */

export type { Point };
type Rgb = readonly [number, number, number];

export const DROP_COUNT = 380;
const DROP_REACH = POOL.r + 22;
const DROP_WANDER = 14;
export const DROP_LIGHT = [0.3, 0.6, 1];
export const DROP_RGB = "209, 230, 255";
/** The crowd, and one more square for the sealed note on its way to the receiver. */
export const NOTE_COUNT = 16;
export const SQUARE_COUNT = NOTE_COUNT + 1;
export const NOTE_SIZE = 5;
const NOTE_REACH = 100;
const NOTE_WANDER = 10;
/** How many notes light up at the payment. */
export const LIT_COUNT = 6;
/** No lit note within this distance of the mouth when the payment is born there. */
const CLEAR_OF_BIRTH = 45;

/** One cycle of the story, in seconds. */
export const CYCLE = 11;
const FADE_OUT: Point = [0, 1];
/** Each deposit: fading in at its box, then down its channel into the pool. */
const DEPOSIT_AT = [1.0, 1.5, 2.0];
const DEPOSIT_SHOW = 0.4;
const DEPOSIT_TRAVEL = 1.4;
/** A deposit stays white this long after it arrives, then fades to gray over the next. */
const SETTLE = [0.2, 1.4];
const LIT_ON: Point = [5.4, 5.8];
const LIT_OFF: Point = [7.8, 8.6];
const BORN: Point = [6.0, 6.4];
const TO_SPLIT: Point = [6.4, 7.0];
const TO_RECEIVER: Point = [7.0, 8.2];
const CHANGE_BACK: Point = [7.0, 8.6];
const CHANGE_SETTLE: Point = [8.6, 9.8];
const RECEIVED: Point = [8.0, 8.6];
const GONE: Point = [10.2, 10.7];
/**
 * The moment shown under reduced motion: the crowd lit, the sealed note on its way down to the receiver, and the
 * change on its curl back.
 */
export const V2_STILL = 7.7;

const NOTE: Rgb = [185, 185, 185];
const WHITE: Rgb = [255, 255, 255];

export interface V2Frame {
  drops: { x: number; y: number; size: number; level: 0 | 1 | 2 }[];
  /** Each square (the crowd, then the sealed note), how far it is into the pool (the canvas paints that share, the crisp layer the rest), and its marking. */
  notes: { x: number; y: number; fill: string; opacity: number; inside: number; marked: number }[];
  /** The frames round the lit notes. */
  lit: { point: Point; opacity: number }[];
  paid: { point: Point; opacity: number };
  change: { point: Point; opacity: number };
  /** The deposit boxes' and the receiver box's stroke widths. */
  depositBoxes: number[];
  payBox: number;
}

export function mix(from: Rgb, to: Rgb, amount: number) {
  return `rgb(${from.map((value, i) => Math.round(value + (to[i] - value) * amount)).join(",")})`;
}

const length = (points: readonly Point[]) =>
  points.slice(1).reduce((sum, point, i) => sum + Math.hypot(point[0] - points[i][0], point[1] - points[i][1]), 0);

/** The point `progress` (0..1) of the way along a path of straight segments. */
export function alongPath(points: readonly Point[], progress: number): Point {
  const lengths = points.slice(1).map((point, i) => Math.hypot(point[0] - points[i][0], point[1] - points[i][1]));
  let remaining = progress * lengths.reduce((a, b) => a + b, 0);
  for (let i = 0; i < lengths.length; i++) {
    if (remaining <= lengths[i] || i === lengths.length - 1) {
      const k = lengths[i] ? Math.min(1, remaining / lengths[i]) : 1;
      return [points[i][0] + (points[i + 1][0] - points[i][0]) * k, points[i][1] + (points[i + 1][1] - points[i][1]) * k];
    }
    remaining -= lengths[i];
  }
  return points[points.length - 1];
}

const ramp = (t: number, [from, to]: Point) => Math.min(1, Math.max(0, (t - from) / (to - from)));
const ease = (p: number) => p * p * (3 - 2 * p);

/** Who does what in one cycle: the three deposits, the change, and the lit crowd. */
interface Roles {
  deposits: number[];
  change: number;
  lit: number[];
}

/** The diagram's motion: the eddy, and the roles each cycle hands out. */
export function createV2Motion() {
  const random = mulberry32(7);
  const drops = createParticles(DROP_COUNT, DROP_REACH, DROP_WANDER, random);
  const notes = createParticles(NOTE_COUNT, NOTE_REACH, NOTE_WANDER, random);
  /** The crowd, oldest first. */
  let queue = notes.map((_, i) => i);
  let count = 0;
  let roles = nextRoles();
  let time = 0;

  /**
   * The four oldest come back as this cycle's deposits and change; the lit crowd is drawn from the rest, never from
   * the next cycle's four oldest (so a lit note never fades soon after) nor the change (still to be born). It is
   * spread over the disc, each lit note as far from the others as the eddy allows when the payment is born, and none
   * near the mouth it is born at, so no lit note reads as the one it came from.
   */
  function nextRoles(): Roles {
    const arrivals = queue.slice(0, 4);
    queue = [...queue.slice(4), ...arrivals];
    const cycle = count++;
    const pick = mulberry32(101 + cycle);
    const at = cycle * CYCLE + BORN[0];
    const where = new Map(notes.map((note, i) => [i, particleAt(note, at)]));
    const apart = (i: number, j: number) => Math.hypot(where.get(i)!.x - where.get(j)!.x, where.get(i)!.y - where.get(j)!.y);
    // Short paths: the change is the arrival the eddy brings nearest the mouth as its curl ends, and each door's
    // deposit the remaining arrival nearest that door's mouth when it lands.
    const near = (i: number, time: number, [x, y]: Point) => {
      const p = particleAt(notes[i], cycle * CYCLE + time);
      return Math.hypot(p.x - x, p.y - y);
    };
    const pool = [...arrivals];
    const change = pool.splice(nearest(pool, (i) => near(i, CHANGE_BACK[1], BIRTH)), 1)[0];
    const deposits = DOORS.map((door, d) => {
      const landed = DEPOSIT_AT[d] + DEPOSIT_SHOW + DEPOSIT_TRAVEL;
      return pool.splice(nearest(pool, (i) => near(i, landed, door.path[2])), 1)[0];
    });
    const candidates = queue
      .slice(4)
      .filter((i) => i !== change && Math.hypot(where.get(i)!.x - BIRTH[0], where.get(i)!.y - BIRTH[1]) > CLEAR_OF_BIRTH);
    const lit = candidates.splice(Math.floor(pick() * candidates.length), 1);
    while (lit.length < LIT_COUNT && candidates.length) {
      let best = 0;
      candidates.forEach((i, k) => {
        if (Math.min(...lit.map((j) => apart(i, j))) > Math.min(...lit.map((j) => apart(candidates[best], j)))) best = k;
      });
      lit.push(...candidates.splice(best, 1));
    }
    return { deposits, change, lit };
  }

  /** The index in `items` with the smallest `cost`. */
  function nearest(items: number[], cost: (i: number) => number) {
    let best = 0;
    items.forEach((item, k) => {
      if (cost(item) < cost(items[best])) best = k;
    });
    return best;
  }

  function frameAt(at: number): V2Frame {
    const t = at % CYCLE < 0 ? (at % CYCLE) + CYCLE : at % CYCLE;
    const fade = 1 - ramp(t, FADE_OUT);
    const litLevel = ramp(t, LIT_ON) * (1 - ramp(t, LIT_OFF));
    const born = ramp(t, BORN);
    const gone = 1 - ramp(t, GONE);
    const back = ease(ramp(t, CHANGE_BACK));
    const depositBoxes = DOORS.map(() => 1);
    let change = { point: BIRTH, opacity: 0 };
    const lit: V2Frame["lit"] = [];

    const crowd = notes.map((note, i) => {
      const { x, y } = particleAt(note, at);
      let point: Point = [x, y];
      let opacity = 1;
      let marked = 0;
      let depth = 1;
      const door = roles.deposits.indexOf(i);
      if (door >= 0) {
        const start = DEPOSIT_AT[door];
        if (t < start) {
          opacity = fade;
        } else {
          const show = ramp(t, [start, start + DEPOSIT_SHOW]);
          const travel = ease(ramp(t, [start + DEPOSIT_SHOW, start + DEPOSIT_SHOW + DEPOSIT_TRAVEL]));
          const arrived = start + DEPOSIT_SHOW + DEPOSIT_TRAVEL;
          marked = 1 - ramp(t, [arrived + SETTLE[0], arrived + SETTLE[0] + SETTLE[1]]);
          if (travel < 1) {
            const path = [...DOORS[door].path, point];
            const mouth = length(path.slice(0, 2));
            point = alongPath(path, travel);
            opacity = show;
            depth = Math.min(1, Math.max(0, (travel * length(path) - mouth) / CELL));
          }
          depositBoxes[door] = 1 + show * (1 - travel);
        }
      } else if (i === roles.change) {
        if (t < BORN[0]) {
          opacity = fade;
        } else if (t < CHANGE_BACK[0]) {
          // Born with the sealed note, one square with it until the split.
          point = alongPath([BIRTH, SPLIT], ease(ramp(t, TO_SPLIT)));
          opacity = born;
          marked = 1;
          depth = inside(point[1], DISC.top, DISC.bottom);
        } else {
          point = back < 1 ? alongPath([...CURL, point], back) : point;
          marked = 1 - ramp(t, CHANGE_SETTLE);
          depth = back < 1 ? inside(point[1], DISC.top, DISC.bottom) : 1;
          change = { point, opacity: marked };
        }
      }
      // A deposit of this cycle can be among the lit: by then it is in the crowd, as gray as the rest.
      if (roles.lit.includes(i)) {
        marked = Math.max(marked, litLevel);
        lit.push({ point, opacity: litLevel });
      }
      return { x: point[0], y: point[1], fill: mix(NOTE, WHITE, marked), opacity, inside: depth, marked };
    });

    // The sealed note: born at the mouth, down to the split, then on to the receiver's box.
    const paidPoint = t < TO_RECEIVER[0] ? alongPath([BIRTH, SPLIT], ease(ramp(t, TO_SPLIT))) : alongPath([SPLIT, PAY_IN], ease(ramp(t, TO_RECEIVER)));
    const paidOpacity = t < BORN[0] ? 0 : born * gone;
    const sealed = {
      x: paidPoint[0],
      y: paidPoint[1],
      fill: mix(NOTE, WHITE, 1),
      opacity: paidOpacity,
      inside: inside(paidPoint[1], DISC.top, DISC.bottom),
      marked: 1,
    };

    return {
      drops: drops.map((drop) => ({ ...particleAt(drop, at), size: drop.size })),
      notes: [...crowd, sealed],
      lit,
      paid: { point: paidPoint, opacity: paidOpacity },
      change,
      depositBoxes,
      payBox: 1 + ramp(t, RECEIVED) * gone,
    };
  }

  /** Advances the clock; each new cycle hands out new roles. */
  function step(dt: number) {
    if (Math.floor((time + dt) / CYCLE) > Math.floor(time / CYCLE)) roles = nextRoles();
    time += dt;
    return time;
  }

  return { frameAt, step, time: () => time, roles: () => roles };
}

/**
 * Paints the pool, the water, drops and the notes in it, onto `ctx`, with the diagram point (`left`, `top`) at its
 * origin and `scale` pixels to a unit. `flipped` paints it upside down, rows bottom-up, as the NTSC filter takes them.
 */
export function paintPool(
  ctx: CanvasRenderingContext2D,
  frame: V2Frame,
  ink: string,
  left: number,
  top: number,
  scale: number,
  flipped: boolean,
) {
  const { width, height } = ctx.canvas;
  const square = (x: number, y: number, size: number) => {
    const side = Math.max(1, Math.round(size * scale));
    const row = Math.round((y - top) * scale);
    ctx.fillRect(Math.round((x - left) * scale), flipped ? height - row - side : row, side, side);
  };
  ctx.globalAlpha = 1;
  ctx.fillStyle = ink;
  ctx.fillRect(0, 0, width, height);
  DROP_LIGHT.forEach((light, level) => {
    ctx.fillStyle = `rgba(${DROP_RGB}, ${light})`;
    for (const drop of frame.drops) if (drop.level === level) square(drop.x, drop.y, drop.size);
  });
  for (const note of frame.notes) {
    if (note.opacity * note.inside <= 0) continue;
    ctx.globalAlpha = note.opacity * note.inside;
    ctx.fillStyle = note.fill;
    square(note.x - NOTE_SIZE / 2, note.y - NOTE_SIZE / 2, NOTE_SIZE);
  }
  ctx.globalAlpha = 1;
}
