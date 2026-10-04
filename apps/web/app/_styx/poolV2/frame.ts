import { mulberry32 } from "../scene/points";
import { CELL, createParticles, CYCLE, DISC, inside, LEAVES, particleAt, POOL, poolMoment } from "../veil/pool";

/*
 * The moving parts of the v2 pool diagram (PoolDiagramV2.tsx), pure so they can be tested without a canvas.
 * Same eddy, same cycle and same channels as the v1 diagram (PoolDiagram.tsx); the story differs:
 *
 *  - a deposit comes in through the top door (its amount and time are public, and the box says so);
 *  - every note in the pool is the same gray square with no number: notes of different hidden amounts look alike;
 *  - a payment: one note leaves through the bottom channel for the receiver, and a change note splits off in the
 *    channel and flows back into the pool. Nothing drawn carries an amount.
 */

export type Point = readonly [number, number];
type Rgb = readonly [number, number, number];

export const DROP_COUNT = 380;
const DROP_REACH = POOL.r + 22;
const DROP_WANDER = 14;
export const DROP_LIGHT = [0.3, 0.6, 1];
export const DROP_RGB = "209, 230, 255";
export const NOTE_COUNT = 16;
export const NOTE_SIZE = 5;
const NOTE_REACH = 100;
const NOTE_WANDER = 10;

export const FUND_OUT: Point = [POOL.cx, LEAVES.top.y + LEAVES.top.height + 14];
const POOL_IN: Point = [POOL.cx, DISC.top + CELL];
const POOL_OUT: Point = [POOL.cx, DISC.bottom - CELL];
export const PAY_IN: Point = [POOL.cx, LEAVES.bottom.y - 8];
/** Where the change note parts from the paying one, in the bottom channel. */
const SPLIT: Point = [POOL.cx, DISC.bottom + CELL];
/** The moment shown under reduced motion: the paying note at the receiver's box, the change note on its way back. */
export const V2_STILL = 7.6;

const NOTE: Rgb = [185, 185, 185];
const WHITE: Rgb = [255, 255, 255];

export interface V2Frame {
  drops: { x: number; y: number; size: number; level: 0 | 1 | 2 }[];
  /** Each note, how far it is into the pool (the canvas paints that share, the crisp layer the rest), and its marking. */
  notes: { x: number; y: number; fill: string; opacity: number; inside: number; marked: number }[];
  funded: { point: Point; opacity: number };
  paid: { point: Point; opacity: number };
  change: { point: Point; opacity: number };
  fundBox: number;
  payBox: number;
}

export function mix(from: Rgb, to: Rgb, amount: number) {
  return `rgb(${from.map((value, i) => Math.round(value + (to[i] - value) * amount)).join(",")})`;
}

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

const ramp = (t: number, from: number, to: number) => Math.min(1, Math.max(0, (t - from) / (to - from)));
const ease = (p: number) => p * p * (3 - 2 * p);

/** The diagram's motion: the eddy, which note is deposited, which one pays and which one comes back as change. */
export function createV2Motion() {
  const random = mulberry32(7);
  const drops = createParticles(DROP_COUNT, DROP_REACH, DROP_WANDER, random);
  const notes = createParticles(NOTE_COUNT, NOTE_REACH, NOTE_WANDER, random);
  let deposit = 0;
  let pay = -1;
  let change = -1;
  let time = 0;

  /** The note farthest from `note` right now (and the next farthest), so the one that leaves is plainly not the one that came in. */
  function farthest(note: number, at: number, skip: number) {
    const home = particleAt(notes[note], at);
    let best = -1;
    let bestDistance = -1;
    notes.forEach((other, i) => {
      const { x, y } = particleAt(other, at);
      const distance = Math.hypot(x - home.x, y - home.y);
      if (i !== note && i !== skip && distance > bestDistance) {
        best = i;
        bestDistance = distance;
      }
    });
    return best;
  }

  function frameAt(at: number): V2Frame {
    const moment = poolMoment(at);
    if (moment.selected > 0 && pay < 0) {
      pay = farthest(deposit, at, -1);
      change = farthest(deposit, at, pay);
    }
    let funded = { point: FUND_OUT, opacity: 0 };
    let paid = { point: PAY_IN, opacity: 0 };
    let changed = { point: SPLIT, opacity: 0 };
    const back = ease(ramp(moment.exit, 0.35, 1));
    const noteFrames = notes.map((note, i) => {
      const { x, y } = particleAt(note, at);
      let point: Point = [x, y];
      let opacity = 1;
      let marked = 0;
      let depth = 1;
      if (i === deposit) {
        if (moment.enter < 1) {
          const channel = POOL_IN[1] - FUND_OUT[1];
          const travelled = moment.enter * (channel + Math.hypot(x - POOL_IN[0], y - POOL_IN[1]));
          point = alongPath([FUND_OUT, POOL_IN, point], moment.enter);
          opacity = moment.enterVisible;
          if (travelled < channel) depth = inside(point[1], DISC.top, DISC.bottom);
        }
        marked = moment.marked;
        funded = { point, opacity: Math.min(moment.enterVisible, moment.marked) };
      } else if (i === pay) {
        marked = moment.selected;
        if (moment.exit > 0) {
          const toMouth = Math.hypot(POOL_OUT[0] - x, POOL_OUT[1] - y);
          const travelled = moment.exit * (toMouth + PAY_IN[1] - POOL_OUT[1]);
          point = alongPath([point, POOL_OUT, PAY_IN], moment.exit);
          opacity = moment.exitVisible;
          if (travelled > toMouth) depth = inside(point[1], DISC.top, DISC.bottom);
        }
        paid = { point, opacity: moment.selected * moment.exitVisible };
      } else if (i === change) {
        // The note the payment spends is gone once it is picked; its change is born in the channel and flows back in.
        if (moment.exit <= 0.35) {
          opacity = 1 - moment.selected;
          if (moment.exit > 0) opacity = 0;
        } else {
          point = alongPath([SPLIT, POOL_OUT, point], back);
          depth = back >= 1 ? 1 : inside(point[1], DISC.top, DISC.bottom);
          changed = { point, opacity: back < 1 ? 1 : moment.exitVisible * (1 - ramp(at % CYCLE, 7.6, 9)) };
        }
      }
      const fill = mix(NOTE, WHITE, marked);
      return { x: point[0], y: point[1], fill, opacity, inside: depth, marked };
    });
    return {
      drops: drops.map((drop) => ({ ...particleAt(drop, at), size: drop.size })),
      notes: noteFrames,
      funded,
      paid,
      change: changed,
      fundBox: 1 + moment.enterVisible * (1 - moment.enter),
      payBox: 1 + moment.valid,
    };
  }

  /** Advances the clock; a new cycle takes the note that just left round as the next deposit. */
  function step(dt: number) {
    if (Math.floor((time + dt) / CYCLE) > Math.floor(time / CYCLE)) {
      if (pay >= 0) deposit = pay;
      pay = -1;
      change = -1;
    }
    time += dt;
    return time;
  }

  return { frameAt, step, time: () => time };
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
