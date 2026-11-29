"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useT } from "@/i18n";
import { isSceneHeld, onSceneHold } from "./scene/busy";
import { createBlurMix, isNoteBlur, onNoteBlur } from "./scene/noteState";
import { useNoteBlur } from "./scene/useNoteState";
import type { NtscRequest } from "./scene/ntsc/pipe";
import type { Ntsc } from "./scene/ntsc/start";
import { mulberry32 } from "./scene/points";
import { sceneBudget } from "./sceneSupport";
import {
  CELL,
  CHANNELS,
  createParticles,
  CYCLE,
  DISC,
  inside,
  LEAVES,
  particleAt,
  POOL,
  poolCells,
  poolMoment,
} from "./veil/pool";
import { coverColor } from "./veil/veil";

/*
 * The pool diagram: how a payment goes through the shielded pool, animated.
 * Spizz's drawing (styx-fe src/landing/PoolDiagram.tsx), ported with our copy:
 *
 *  - the top box is the NEW note your 1 SOL funds, the bottom box the OLDER
 *    note you spend (the web app hands you an older note: README, "What v1
 *    does protect");
 *  - the caption beside the pool names the crowd as it is: the other unspent
 *    notes of this one pool, not "every other note".
 *
 * Until 2026-10-02 the figure also said, under the drawing, that the older
 * note comes from this deployment's stock; /app still says so.
 *
 * Every word is a dictionary key (landing.pool*), so both locales carry the
 * admission. The drawing uses no leaf number: an illustration must never read
 * as a record of which note funded which.
 *
 * The grain is the note-state signal, as on the scene (scene/noteState.ts,
 * founder 2026-09-30): the pool goes through ntsc-rs only while this page's
 * wallet has a shield in flight or an unspent note, fading in and out over
 * NOTE_BLUR_MS, and is drawn clear otherwise. Where the filter does not run (a
 * phone, a lean device, a failed worker) a CSS blur and a still grain stand in
 * for it (styx-scene.css, data-grain="css").
 *
 * Cost: the pool's disc is filmed at 240 lines through the page's one NTSC
 * worker (shared with the scene), which starts only while the signal is on and
 * the diagram is on screen; it animates only while on screen, holds while the
 * app is busy, and shows a still under reduced motion. DPR is capped at 2.
 */

type Point = readonly [number, number];
type Rgb = readonly [number, number, number];

/** The cover around all the black, the boxes and channels as well as the disc, down to where it meets the page. */
const RING = poolCells().filter((cell) => !cell.open && cell.depth < 1);
const DISC_WIDTH = DISC.right - DISC.left;
const DISC_HEIGHT = DISC.bottom - DISC.top;

/** Drops fill the disc and run on under the cover, which hides them. */
const DROP_COUNT = 380;
const DROP_REACH = POOL.r + 22;
const DROP_WANDER = 14;
const DROP_LIGHT = [0.3, 0.6, 1];
const DROP_RGB = "209, 230, 255";
/** Notes are the size of the big drops, and keep well inside the disc's stepped edge. */
const NOTE_COUNT = 16;
const NOTE_SIZE = 5;
const NOTE_REACH = 100;
const NOTE_WANDER = 10;
/** The frame that marks the note your payment funds, and the note that's spent, so a particle this small can be followed. */
const MARKER_SIZE = 13;
/** Each channel runs a little way into the pool, so snapping edges to whole pixels can't open a seam between them. */
const CHANNEL_OVERLAP = 2;
/** The crowd's caption sits beside the pool, level with its middle, out past the gray on the page's paper. */
const CAPTION_LEFT = DISC.right + 2 * CELL + 12;
/** The view: the gray around the black, two cells deep where it still shows, and room on the right for the caption. */
const VIEW_LEFT = DISC.left - 2 * CELL;
const VIEW_TOP = LEAVES.top.y - 2 * CELL;
const VIEW_WIDTH = 480;
/** On a phone the view drops the caption's room, so the drawing and its words are a third larger. */
const NARROW_VIEW_WIDTH = DISC.right + 2 * CELL - VIEW_LEFT;
const NARROW_QUERY = "(max-width: 599px)";
const VIEW_HEIGHT = LEAVES.bottom.y + LEAVES.bottom.height + 2 * CELL - VIEW_TOP;
/**
 * The paths notes travel: down the channel from the top box to the pool's mouth, a cell inside it, and out through
 * the bottom mouth to the bottom box. Only on the channel side of a mouth does a note crossfade between crisp and
 * filtered.
 */
const FUND_OUT: Point = [POOL.cx, LEAVES.top.y + LEAVES.top.height + 14];
const POOL_IN: Point = [POOL.cx, DISC.top + CELL];
const POOL_OUT: Point = [POOL.cx, DISC.bottom - CELL];
const SPEND_IN: Point = [POOL.cx, LEAVES.bottom.y - 8];
/** The moment shown when the viewer prefers reduced motion: mixed, and an older note arrived at the bottom box. */
const STILL = 8;

/**
 * The pool is painted on a canvas behind the diagram, over the disc's bounding box and a hair beyond it, where the
 * ring's opaque cells cover the corners and any seam. Like the scene, it goes through ntsc-rs: filmed small, filtered
 * in the worker, and stretched back up.
 */
const BLEED = 2;
const BOX = {
  left: DISC.left - BLEED,
  top: DISC.top - BLEED,
  width: DISC_WIDTH + 2 * BLEED,
  height: DISC_HEIGHT + 2 * BLEED,
};
/** Where the pool's canvas sits over the drawing, in percent of a view `viewWidth` units wide. */
function boxStyle(viewWidth: number): CSSProperties {
  return {
    left: `${((BOX.left - VIEW_LEFT) / viewWidth) * 100}%`,
    top: `${((BOX.top - VIEW_TOP) / VIEW_HEIGHT) * 100}%`,
    width: `${(BOX.width / viewWidth) * 100}%`,
    height: `${(BOX.height / VIEW_HEIGHT) * 100}%`,
  };
}
const FILM_LINES = 240;
const FILM_SCALE = FILM_LINES / DISC_HEIGHT;
const MAX_PIXEL_RATIO = 2;
/** The pool's water: the page's ink. */
const INK = "#070709";

/** Notes are a steady neutral gray among the shimmering cool-white drops; the two marked ones stand out white. */
const NOTE: Rgb = [185, 185, 185];
const WHITE: Rgb = [255, 255, 255];

/** Everything that moves, at one moment: what the pool canvas paints and what the diagram's crisp layer shows. */
interface Frame {
  drops: { x: number; y: number; size: number; level: 0 | 1 | 2 }[];
  /** Each note, and how far it is into the pool: the canvas paints it that much, the crisp layer the rest. */
  notes: { x: number; y: number; fill: string; opacity: number; inside: number }[];
  funded: { point: Point; opacity: number };
  spent: { point: Point; opacity: number };
  fundBox: number;
  spendBox: number;
}

function mix(from: Rgb, to: Rgb, amount: number) {
  return `rgb(${from.map((value, i) => Math.round(value + (to[i] - value) * amount)).join(",")})`;
}

/** The point `progress` (0..1) of the way along a path of straight segments. */
function alongPath(points: readonly Point[], progress: number): Point {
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

function place(rect: SVGRectElement | null, [x, y]: Point, size: number, opacity: number) {
  rect?.setAttribute("x", (x - size / 2).toFixed(2));
  rect?.setAttribute("y", (y - size / 2).toFixed(2));
  rect?.setAttribute("opacity", opacity.toFixed(3));
}

/**
 * Paints the pool, the water, drops and the notes in it, onto `ctx`, with the diagram point (`left`, `top`) at its
 * origin and `scale` pixels to a unit. Squares snap to whole pixels. `flipped` paints it upside down, rows bottom-up,
 * as the NTSC filter takes them.
 */
function paintPool(
  ctx: CanvasRenderingContext2D,
  frame: Frame,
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
  ctx.fillStyle = INK;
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

export default function PoolDiagram({ envelopeBeta = false }: { envelopeBeta?: boolean }) {
  const t = useT();
  // The server renders the wide view; a phone switches to the tight one after hydration.
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(NARROW_QUERY);
    const read = () => setNarrow(query.matches);
    read();
    query.addEventListener("change", read);
    return () => query.removeEventListener("change", read);
  }, []);
  const viewWidth = narrow ? NARROW_VIEW_WIDTH : VIEW_WIDTH;
  const blurred = useNoteBlur();
  /** Whether the note-state blur is drawn by ntsc-rs here, or by the CSS stand-in. */
  const [grain, setGrain] = useState<"ntsc" | "css">("css");
  const svgRef = useRef<SVGSVGElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const noteRefs = useRef<(SVGRectElement | null)[]>([]);
  const fundedRef = useRef<SVGRectElement>(null);
  const spentRefs = useRef<(SVGRectElement | null)[]>([]);
  const fundBoxRef = useRef<SVGRectElement>(null);
  const spendBoxRef = useRef<SVGRectElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof window.CanvasRenderingContext2D === "undefined") return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const film = document.createElement("canvas");
    film.width = Math.round(DISC_WIDTH * FILM_SCALE);
    film.height = FILM_LINES;
    const filmCtx = film.getContext("2d", { willReadFrequently: true });
    const shown = document.createElement("canvas");
    shown.width = film.width;
    shown.height = film.height;
    const shownCtx = shown.getContext("2d");
    if (!filmCtx || !shownCtx) return;

    const budget = sceneBudget("diagram");
    const random = mulberry32(7);
    const drops = createParticles(DROP_COUNT, DROP_REACH, DROP_WANDER, random);
    const notes = createParticles(NOTE_COUNT, NOTE_REACH, NOTE_WANDER, random);
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (budget.ntsc) setGrain("ntsc");
    /** The filter opens only while the note-state signal is on and the diagram is on screen, and closes once faded out. */
    let ntsc: Ntsc | null = null;
    let asking = false;
    let wanted = isNoteBlur();
    /** The filtered pool's share of the picture: it moves toward 1 only once a filtered pool is back. */
    const blur = createBlurMix(false);
    let deposit = 0;
    let spend = -1;
    let time = 0;
    let last = 0;
    let frame = 0;
    let visible = false;
    let held = isSceneHeld();
    let disposed = false;
    /** Whether a filtered pool has come back, the frame the one in flight was filmed from, and the frame on screen. */
    let hasShown = false;
    let filmed: Frame | null = null;
    let current: Frame | null = null;
    /** A still that must wait for the frame in flight, and the moment it shows. */
    let stillPending = false;
    let stillAt = 0;

    const filtering = () => ntsc !== null && !ntsc.pipe.failed;
    const animating = () => !reduced.matches && visible && !held && document.visibilityState !== "hidden";
    /** Whether the canvas is the filtered pool alone, put up only as filtered frames come back. */
    const fullyFiltered = (now: number) => filtering() && hasShown && blur.target === 1 && !blur.moving(now);

    function askForFilter() {
      if (ntsc || asking || !budget.ntsc || !wanted || !visible) return;
      asking = true;
      import("./scene/ntsc/start")
        .then(({ startNtsc }) => {
          asking = false;
          if (disposed || ntsc || !wanted) return;
          ntsc = startNtsc(
            showFiltered,
            () => {
              ntsc?.close();
              setGrain("css");
              redraw();
            },
            budget.ntscFps,
          );
          if (!ntsc) setGrain("css");
          redraw();
        })
        .catch(() => {
          asking = false;
          setGrain("css");
        });
    }

    /** Closes the filter once the blur has faded out: from then on the pool is drawn straight. */
    function closeFilter() {
      ntsc?.close();
      ntsc = null;
      hasShown = false;
      filmed = null;
      stillPending = false;
    }

    /** The note farthest from the funded one right now, so the one that leaves is plainly not the one that came in. */
    function farthestFrom(note: number, at: number) {
      const home = particleAt(notes[note], at);
      let best = -1;
      let bestDistance = -1;
      notes.forEach((other, i) => {
        const { x, y } = particleAt(other, at);
        const distance = Math.hypot(x - home.x, y - home.y);
        if (i !== note && distance > bestDistance) {
          best = i;
          bestDistance = distance;
        }
      });
      return best;
    }

    function frameAt(at: number): Frame {
      const moment = poolMoment(at);
      if (moment.selected > 0 && spend < 0) spend = farthestFrom(deposit, at);
      let funded = { point: FUND_OUT, opacity: 0 };
      let spent = { point: SPEND_IN, opacity: 0 };
      const noteFrames = notes.map((note, i) => {
        const { x, y } = particleAt(note, at);
        let point: Point = [x, y];
        let opacity = 1;
        let fill = mix(NOTE, NOTE, 0);
        // A note settled in the pool is all pool; only one crossing through a channel crossfades.
        let depth = 1;
        if (i === deposit) {
          if (moment.enter < 1) {
            const channel = POOL_IN[1] - FUND_OUT[1];
            const travelled = moment.enter * (channel + Math.hypot(x - POOL_IN[0], y - POOL_IN[1]));
            point = alongPath([FUND_OUT, POOL_IN, point], moment.enter);
            opacity = moment.enterVisible;
            if (travelled < channel) depth = inside(point[1], DISC.top, DISC.bottom);
          }
          fill = mix(NOTE, WHITE, moment.marked);
          funded = { point, opacity: Math.min(moment.enterVisible, moment.marked) };
        } else if (i === spend) {
          fill = mix(NOTE, WHITE, moment.selected);
          if (moment.exit > 0) {
            const toMouth = Math.hypot(POOL_OUT[0] - x, POOL_OUT[1] - y);
            const travelled = moment.exit * (toMouth + SPEND_IN[1] - POOL_OUT[1]);
            point = alongPath([point, POOL_OUT, SPEND_IN], moment.exit);
            opacity = moment.exitVisible;
            if (travelled > toMouth) depth = inside(point[1], DISC.top, DISC.bottom);
          }
          spent = { point, opacity: moment.selected * moment.exitVisible };
        }
        return { x: point[0], y: point[1], fill, opacity, inside: depth };
      });
      return {
        drops: drops.map((drop) => ({ ...particleAt(drop, at), size: drop.size })),
        notes: noteFrames,
        funded,
        spent,
        fundBox: 1 + moment.enterVisible * (1 - moment.enter),
        spendBox: 1 + moment.valid,
      };
    }

    /**
     * Puts a frame up: the pool on the canvas (the filtered picture, or the clean pool with the filtered one laid over
     * it at the blur's share while it fades) and the crisp layer on top.
     */
    function present(state: Frame, now = performance.now()) {
      if (!canvas || !ctx) return;
      current = state;
      const goal = wanted && hasShown && filtering();
      if (animating()) blur.aim(goal, now);
      else blur.jump(goal);
      const share = blur.at(now);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      const drawFiltered = (alpha: number) => {
        const scale = canvas.width / BOX.width;
        ctx.globalAlpha = alpha;
        // The film is bottom-up, so it goes back the right way up: stretched softly, as a TV would show it.
        ctx.translate((DISC.left - BOX.left) * scale, (DISC.bottom - BOX.top) * scale);
        ctx.scale(1, -1);
        ctx.imageSmoothingEnabled = true;
        ctx.drawImage(shown, 0, 0, DISC_WIDTH * scale, DISC_HEIGHT * scale);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalAlpha = 1;
      };
      if (filtering() && hasShown && share >= 1) {
        ctx.fillStyle = INK;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        drawFiltered(1);
      } else {
        paintPool(ctx, state, BOX.left, BOX.top, canvas.width / BOX.width, false);
        if (filtering() && hasShown && share > 0) drawFiltered(share);
      }
      // Faded out with no note left: the filter closes.
      if (!wanted && share === 0 && ntsc) closeFilter();
      noteRefs.current.forEach((rect, i) => {
        const note = state.notes[i];
        place(rect, [note.x, note.y], NOTE_SIZE, note.opacity * (1 - note.inside));
        rect?.setAttribute("fill", note.fill);
      });
      place(fundedRef.current, state.funded.point, MARKER_SIZE, state.funded.opacity);
      for (const marker of spentRefs.current) place(marker, state.spent.point, MARKER_SIZE, state.spent.opacity);
      fundBoxRef.current?.setAttribute("stroke-width", state.fundBox.toFixed(2));
      spendBoxRef.current?.setAttribute("stroke-width", state.spendBox.toFixed(2));
    }

    /** Films the pool and sends it to the filter; the frame goes up when it comes back. */
    function filmPool(state: Frame, now: number) {
      if (!ntsc || !filmCtx) return;
      paintPool(filmCtx, state, DISC.left, DISC.top, FILM_SCALE, true);
      const { data } = filmCtx.getImageData(0, 0, film.width, film.height);
      const pixels = ntsc.pipe.buffer(data.length);
      new Uint8Array(pixels).set(data);
      ntsc.pipe.send(pixels, film.width, film.height, now);
      filmed = state;
    }

    function showFiltered({ pixels, width, height }: NtscRequest) {
      if (disposed || !filmed || !shownCtx) return;
      shownCtx.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
      hasShown = true;
      // While it fades the next frame lays this picture over the clean pool; filtered, or still, it goes up now.
      const now = performance.now();
      if (fullyFiltered(now) || !animating()) present(filmed, now);
      if (stillPending) render(stillAt);
    }

    /** One frame, at `at`: straight up, or filmed for the filter (a still skips its pacing, or waits its turn). */
    function render(at: number, now = performance.now(), still = true) {
      const state = frameAt(at);
      if (!filtering() || !ntsc) return present(state, now);
      const filtered = fullyFiltered(now);
      if (ntsc.pipe.wants(now, still)) {
        stillPending = false;
        filmPool(state, now);
      } else {
        stillPending ||= still;
        stillAt = at;
        if (filtered) return;
      }
      // Until the first filtered picture comes back, and while the blur fades, the pool is put up every frame.
      if (!filtered || !hasShown) present(state, now);
    }

    function tick(now: number) {
      const dt = Math.min((now - last) / 1000, 0.1);
      last = now;
      // A new cycle: the note that just left comes round as the next one funded. The eddy never stops, so it lands
      // somewhere new every time.
      if (Math.floor((time + dt) / CYCLE) > Math.floor(time / CYCLE)) {
        if (spend >= 0) deposit = spend;
        spend = -1;
      }
      time += dt;
      render(time, now, false);
      frame = requestAnimationFrame(tick);
    }

    // Only animate while the diagram is on screen, never while the app is busy, and never under reduced motion.
    function update() {
      cancelAnimationFrame(frame);
      if (disposed) return;
      if (reduced.matches) return render(STILL);
      if (!visible || held || document.visibilityState === "hidden") return;
      last = performance.now();
      frame = requestAnimationFrame(tick);
    }

    // If the filter fails, a running diagram shows the pool unfiltered from its next frame; a still one redraws now.
    function redraw() {
      if (disposed) return;
      if (reduced.matches) render(STILL);
      else if (!animating()) render(time);
    }

    // Visible means some area on screen: an edge merely touching the viewport counts as "intersecting".
    const observer = new IntersectionObserver(
      ([entry]) => {
        visible = entry.intersectionRatio > 0;
        if (visible) askForFilter();
        update();
      },
      { threshold: [0, 0.01] },
    );
    /** Sizes the canvas to its box at the screen's pixel density (at most 2), and puts the current frame back up. */
    function fit() {
      if (!canvas) return;
      const ratio = Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO);
      canvas.width = Math.max(1, Math.round(canvas.clientWidth * ratio));
      canvas.height = Math.max(1, Math.round(canvas.clientHeight * ratio));
      if (current) present(current);
    }
    let fitFrame = 0;
    const resize = new ResizeObserver(() => {
      cancelAnimationFrame(fitFrame);
      fitFrame = requestAnimationFrame(fit);
    });
    const releaseHold = onSceneHold((next) => {
      held = next;
      update();
    });
    // The note-state signal: on, the filter opens (now, if the diagram is on screen) and the pool fades into it; off,
    // it fades back to the clean pool and the filter closes. A still diagram is redrawn at once in the new state.
    const releaseNotes = onNoteBlur((next) => {
      if (disposed) return;
      wanted = next;
      if (next) askForFilter();
      redraw();
    });
    if (svgRef.current) observer.observe(svgRef.current);
    resize.observe(canvas);
    reduced.addEventListener("change", update);
    document.addEventListener("visibilitychange", update);
    fit();
    render(reduced.matches ? STILL : time);
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      cancelAnimationFrame(fitFrame);
      observer.disconnect();
      resize.disconnect();
      releaseHold();
      releaseNotes();
      reduced.removeEventListener("change", update);
      document.removeEventListener("visibilitychange", update);
      ntsc?.close();
    };
  }, []);

  const among = t("landing.poolAmong").split("\n");

  return (
    <figure className="styx-pool" data-notes={blurred ? "blur" : "clear"} data-grain={grain}>
      <div className="styx-pool-art">
        <canvas ref={canvasRef} className="styx-pool-canvas" style={boxStyle(viewWidth)} aria-hidden="true" />
        {/* The still grain of the CSS stand-in, over the pool's box only (styx-scene.css). */}
        <span className="styx-pool-grain" style={boxStyle(viewWidth)} aria-hidden="true" />
        <svg
          ref={svgRef}
          viewBox={`${VIEW_LEFT} ${VIEW_TOP} ${viewWidth} ${VIEW_HEIGHT}`}
          role="img"
          aria-label={t(envelopeBeta ? "v2site.envelopes.diagramAria" : "landing.poolAria")}
        >
          <g shapeRendering="crispEdges">
            {RING.map((cell) => (
              <rect
                key={`${cell.x},${cell.y}`}
                x={cell.x}
                y={cell.y}
                width={CELL}
                height={CELL}
                fill={coverColor(cell.depth)}
              />
            ))}
          </g>
          <g shapeRendering="crispEdges">
            {CHANNELS.map((channel, i) => (
              <rect
                key={i}
                className="styx-pool-water"
                x={channel.x}
                y={i === 0 ? channel.y : channel.y - CHANNEL_OVERLAP}
                width={channel.width}
                height={channel.height + CHANNEL_OVERLAP}
              />
            ))}
          </g>

          <rect ref={fundBoxRef} className="styx-pool-box" {...LEAVES.top} />
          <text className="styx-pool-box-title" x={POOL.cx} y={LEAVES.top.y + 28}>
            {t("landing.poolNewTitle")}
          </text>
          <text className="styx-pool-box-note" x={POOL.cx} y={LEAVES.top.y + 48}>
            {t("landing.poolNewNote")}
          </text>

          {narrow
            ? null
            : among.map((line, i) => (
                <text
                  key={i}
                  className="styx-pool-caption"
                  x={CAPTION_LEFT}
                  y={POOL.cy - ((among.length - 1) * 14) / 2 + i * 14 + 3}
                >
                  {line}
                </text>
              ))}

          <rect ref={spendBoxRef} className="styx-pool-box" {...LEAVES.bottom} />
          <text className="styx-pool-box-title" x={POOL.cx} y={LEAVES.bottom.y + 28}>
            {t("landing.poolOldTitle")}
          </text>
          <text className="styx-pool-box-note" x={POOL.cx} y={LEAVES.bottom.y + 48}>
            {t(envelopeBeta ? "v2site.envelopes.olderNote" : "landing.poolOldNote")}
          </text>

          {/* The crisp layer: notes out in the channels, and the frames that mark notes wherever they are. */}
          <g shapeRendering="crispEdges">
            {Array.from({ length: NOTE_COUNT }, (_, i) => (
              <rect
                key={i}
                ref={(rect) => {
                  noteRefs.current[i] = rect;
                }}
                width={NOTE_SIZE}
                height={NOTE_SIZE}
                opacity={0}
              />
            ))}
            <rect ref={fundedRef} className="styx-pool-marker" width={MARKER_SIZE} height={MARKER_SIZE} opacity={0} />
            {/* A white frame edged in ink, so it shows on the dark water and on the page alike. */}
            {["styx-pool-marker-edge", "styx-pool-marker-spent"].map((className, i) => (
              <rect
                key={className}
                ref={(rect) => {
                  spentRefs.current[i] = rect;
                }}
                className={className}
                width={MARKER_SIZE}
                height={MARKER_SIZE}
                opacity={0}
              />
            ))}
          </g>
        </svg>
      </div>
      {/* On a phone the crowd's caption leaves the drawing for a line of its own, at a size that can be read. It is
          the drawing's own label, so assistive technology hears the figure's name instead, as on a wide screen. */}
      {narrow ? (
        <p className="styx-pool-among" aria-hidden="true">
          {among.join(" ")}
        </p>
      ) : null}
      {envelopeBeta && <figcaption className="styx-pool-among">{t("v2site.envelopes.caption")}</figcaption>}
    </figure>
  );
}
