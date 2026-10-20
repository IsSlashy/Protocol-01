"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useT } from "@/i18n";
import { isSceneHeld, onSceneHold } from "./scene/busy";
import { createBlurMix, isNoteBlur, onNoteBlur } from "./scene/noteState";
import { useNoteBlur } from "./scene/useNoteState";
import type { NtscRequest } from "./scene/ntsc/pipe";
import type { Ntsc } from "./scene/ntsc/start";
import { sceneBudget } from "./sceneSupport";
import { CELL, DISC } from "./veil/pool";
import { coverColor } from "./veil/veil";
import { createV2Motion, LIT_COUNT, NOTE_SIZE, paintPool, SQUARE_COUNT, V2_STILL, type Point, type V2Frame } from "./poolV2/frame";
import { CAPTIONS, DOORS, NARROW_VIEW, OUT_CHANNEL, RECEIVER, shapeCells, VIEW } from "./poolV2/shape";

/*
 * The pool diagram for v2 (founder 2026-10-04, storyboard "the crowd and the split"), in the drawing language and
 * with the machinery of PoolDiagram.tsx (Spizz's drawing): the veil's cover around the black, the channels, the eddy
 * of drops and notes, the disc filmed through the page's one NTSC worker while the note-state signal is on (the CSS
 * stand-in otherwise), the busy hold, animation only while on screen, a still under reduced motion, DPR capped at 2.
 *
 * The story is v2's, with no exchange in it: three deposits come down three channels, their amounts and times
 * public; inside, notes of different hidden amounts drawn identical, with no number on any of them; at the payment
 * several notes light up at once (which one paid?), then one sealed note goes down to the receiver while its change
 * curls back into the pool. No note is drawn leaving: the lit set is the message. The captions under it (every note
 * looks the same; the receiver's view) and the note on what the drawing cannot show were removed on 2026-10-08
 * (spizz/landing-tweaks); since 2026-10-20 one short line says the limits again, in the devnet line's style
 * (founder: timing and amount on a quiet pool, the IP this site sees). Every word is a dictionary key (v2.diagram.*); the only digits drawn are the deposit boxes'
 * public amounts (pool-diagram-v2.test.tsx).
 *
 * Cost: what moves (the notes, their frames, the doors' pulse) is a second SVG on its own layer over the still one,
 * and a frame writes only the attributes that changed, so the cover's cells and the words are drawn once. Measured
 * against PoolDiagram in the lane's frame-cost logs (100 to 103, 2026-10-04).
 */

const RING = shapeCells().filter((cell) => !cell.open && cell.depth < 1);
const CHANNELS = [...DOORS.flatMap((door) => door.channel), OUT_CHANNEL];
const DISC_WIDTH = DISC.right - DISC.left;
const DISC_HEIGHT = DISC.bottom - DISC.top;
const MARKER_SIZE = 13;
/** The out channel runs a little way into the pool, so snapping edges to whole pixels can't open a seam. */
const CHANNEL_OVERLAP = 2;
const NARROW_QUERY = "(max-width: 599px)";
/**
 * The canvas covers the disc's square exactly. It used to bleed 2 units past it under the ring, but where the ring's
 * pixel-snapped cells rounded away from the disc that bleed showed as a 1px band of black past the grid, a step
 * against the snapped channels (2026-10-08). A pixel-snapped ink square under the canvas (styx-pool-under) now
 * fills whatever the canvas's fractional edge leaves, on the same pixels as every cell.
 */
const BLEED = 0;
const BOX = { left: DISC.left - BLEED, top: DISC.top - BLEED, width: DISC_WIDTH + 2 * BLEED, height: DISC_HEIGHT + 2 * BLEED };
function boxStyle(view: typeof VIEW): CSSProperties {
  return {
    left: `${((BOX.left - view.left) / view.width) * 100}%`,
    top: `${((BOX.top - view.top) / view.height) * 100}%`,
    width: `${(BOX.width / view.width) * 100}%`,
    height: `${(BOX.height / view.height) * 100}%`,
  };
}
const FILM_LINES = 240;
const FILM_SCALE = FILM_LINES / DISC_HEIGHT;
const MAX_PIXEL_RATIO = 2;
const INK = "#070709";

/** The last value written to each attribute, so a frame only touches what changed (most markers sit hidden). */
const written = new WeakMap<Element, Record<string, string>>();
function write(el: Element, name: string, value: string) {
  let last = written.get(el);
  if (!last) written.set(el, (last = {}));
  if (last[name] === value) return;
  last[name] = value;
  el.setAttribute(name, value);
}

function place(rect: SVGRectElement | null, [x, y]: Point, size: number, opacity: number) {
  if (!rect) return;
  const shown = opacity.toFixed(3);
  write(rect, "opacity", shown);
  if (shown === "0.000") return;
  write(rect, "x", (x - size / 2).toFixed(2));
  write(rect, "y", (y - size / 2).toFixed(2));
}

export default function PoolDiagramV2() {
  const t = useT();
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(NARROW_QUERY);
    const read = () => setNarrow(query.matches);
    read();
    query.addEventListener("change", read);
    return () => query.removeEventListener("change", read);
  }, []);
  const view = narrow ? NARROW_VIEW : VIEW;
  const blurred = useNoteBlur();
  const [grain, setGrain] = useState<"ntsc" | "css">("css");
  const svgRef = useRef<SVGSVGElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const noteRefs = useRef<(SVGRectElement | null)[]>([]);
  const litRefs = useRef<(SVGRectElement | null)[]>([]);
  const changeRef = useRef<SVGRectElement>(null);
  const paidRefs = useRef<(SVGRectElement | null)[]>([]);
  const depositBoxRefs = useRef<(SVGRectElement | null)[]>([]);
  const payBoxRef = useRef<SVGRectElement | null>(null);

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
    const motion = createV2Motion();
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (budget.ntsc) setGrain("ntsc");
    let ntsc: Ntsc | null = null;
    let asking = false;
    let wanted = isNoteBlur();
    const blur = createBlurMix(false);
    let last = 0;
    let frame = 0;
    let visible = false;
    let held = isSceneHeld();
    let disposed = false;
    let hasShown = false;
    let filmed: V2Frame | null = null;
    let current: V2Frame | null = null;
    let stillPending = false;
    let stillAt = 0;

    const filtering = () => ntsc !== null && !ntsc.pipe.failed;
    const animating = () => !reduced.matches && visible && !held && document.visibilityState !== "hidden";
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

    function closeFilter() {
      ntsc?.close();
      ntsc = null;
      hasShown = false;
      filmed = null;
      stillPending = false;
    }

    function present(state: V2Frame, now = performance.now()) {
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
        paintPool(ctx, state, INK, BOX.left, BOX.top, canvas.width / BOX.width, false);
        if (filtering() && hasShown && share > 0) drawFiltered(share);
      }
      if (!wanted && share === 0 && ntsc) closeFilter();
      noteRefs.current.forEach((rect, i) => {
        const note = state.notes[i];
        place(rect, [note.x, note.y], NOTE_SIZE, note.opacity * (1 - note.inside));
        if (rect) write(rect, "fill", note.fill);
      });
      litRefs.current.forEach((rect, i) => {
        const lit = state.lit[i];
        place(rect, lit ? lit.point : [0, 0], MARKER_SIZE, lit ? lit.opacity : 0);
      });
      place(changeRef.current, state.change.point, MARKER_SIZE, state.change.opacity);
      for (const marker of paidRefs.current) place(marker, state.paid.point, MARKER_SIZE, state.paid.opacity);
      depositBoxRefs.current.forEach((rect, i) => rect && write(rect, "stroke-width", state.depositBoxes[i].toFixed(2)));
      if (payBoxRef.current) write(payBoxRef.current, "stroke-width", state.payBox.toFixed(2));
    }

    function filmPool(state: V2Frame, now: number) {
      if (!ntsc || !filmCtx) return;
      paintPool(filmCtx, state, INK, DISC.left, DISC.top, FILM_SCALE, true);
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
      const now = performance.now();
      if (fullyFiltered(now) || !animating()) present(filmed, now);
      if (stillPending) render(stillAt);
    }

    function render(at: number, now = performance.now(), still = true) {
      const state = motion.frameAt(at);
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
      if (!filtered || !hasShown) present(state, now);
    }

    function tick(now: number) {
      const dt = Math.min((now - last) / 1000, 0.1);
      last = now;
      render(motion.step(dt), now, false);
      frame = requestAnimationFrame(tick);
    }

    function update() {
      cancelAnimationFrame(frame);
      if (disposed) return;
      if (reduced.matches) return render(V2_STILL);
      if (!visible || held || document.visibilityState === "hidden") return;
      last = performance.now();
      frame = requestAnimationFrame(tick);
    }

    function redraw() {
      if (disposed) return;
      if (reduced.matches) render(V2_STILL);
      else if (!animating()) render(motion.time());
    }

    const observer = new IntersectionObserver(
      ([entry]) => {
        visible = entry.intersectionRatio > 0;
        if (visible) askForFilter();
        update();
      },
      { threshold: [0, 0.01] },
    );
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
    render(reduced.matches ? V2_STILL : motion.time());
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

  const amounts = t("v2.diagram.depositAmounts").split("\n");

  return (
    <figure className="styx-pool" data-notes={blurred ? "blur" : "clear"} data-grain={grain} data-variant="v2">
      <div className="styx-pool-art">
        <svg className="styx-pool-under" viewBox={`${view.left} ${view.top} ${view.width} ${view.height}`} aria-hidden="true">
          <rect x={DISC.left} y={DISC.top} width={DISC_WIDTH} height={DISC_HEIGHT} fill={INK} shapeRendering="crispEdges" />
        </svg>
        <canvas ref={canvasRef} className="styx-pool-canvas" style={boxStyle(view)} aria-hidden="true" />
        <span className="styx-pool-grain" style={boxStyle(view)} aria-hidden="true" />
        <svg ref={svgRef} viewBox={`${view.left} ${view.top} ${view.width} ${view.height}`} role="img" aria-label={t("v2.diagram.aria")}>
          <g shapeRendering="crispEdges">
            {RING.map((cell) => (
              <rect key={`${cell.x},${cell.y}`} x={cell.x} y={cell.y} width={CELL} height={CELL} fill={coverColor(cell.depth)} />
            ))}
          </g>
          <g shapeRendering="crispEdges">
            {CHANNELS.map((channel, i) => (
              <rect
                key={i}
                className="styx-pool-water"
                x={channel.x}
                y={channel === OUT_CHANNEL ? channel.y - CHANNEL_OVERLAP : channel.y}
                width={channel.width}
                height={channel.height + (channel === OUT_CHANNEL ? CHANNEL_OVERLAP : 0)}
              />
            ))}
          </g>

          <text className="styx-pool-caption styx-pool-caption-mid" x={CAPTIONS.deposits[0]} y={CAPTIONS.deposits[1]}>
            {t("v2.diagram.depositNote")}
          </text>
          {DOORS.map(({ box }, i) => {
            const mid = box.x + box.width / 2;
            return (
              <g key={i} data-deposit="">
                <rect className="styx-pool-box" {...box} />
                <text className="styx-pool-box-title" x={mid} y={box.y + 26}>
                  {t("v2.diagram.depositTitle")}
                </text>
                <text className="styx-pool-box-amount" x={mid} y={box.y + 46}>
                  {amounts[i]}
                </text>
              </g>
            );
          })}

          <text className="styx-pool-caption styx-pool-caption-end" x={CAPTIONS.which[0]} y={CAPTIONS.which[1]}>
            {t("v2.diagram.which")}
          </text>
          <text className="styx-pool-caption" x={CAPTIONS.change[0]} y={CAPTIONS.change[1]}>
            {t("v2.diagram.change")}
          </text>

          <rect className="styx-pool-box" {...RECEIVER} />
          <text className="styx-pool-box-title" x={RECEIVER.x + RECEIVER.width / 2} y={RECEIVER.y + 28}>
            {t("v2.diagram.payTitle")}
          </text>
          <text className="styx-pool-box-note" x={RECEIVER.x + RECEIVER.width / 2} y={RECEIVER.y + 48}>
            {t("v2.diagram.payNote")}
          </text>
        </svg>
        <svg className="styx-pool-live" viewBox={`${view.left} ${view.top} ${view.width} ${view.height}`} aria-hidden="true">
          {[...DOORS.map((door) => door.box), RECEIVER].map((box, i) => (
            <rect
              key={i}
              ref={(rect) => {
                if (i < DOORS.length) depositBoxRefs.current[i] = rect;
                else payBoxRef.current = rect;
              }}
              className="styx-pool-box-pulse"
              {...box}
            />
          ))}
          <g shapeRendering="crispEdges">
            {Array.from({ length: SQUARE_COUNT }, (_, i) => (
              <rect
                key={i}
                data-note=""
                ref={(rect) => {
                  noteRefs.current[i] = rect;
                }}
                width={NOTE_SIZE}
                height={NOTE_SIZE}
                opacity={0}
              />
            ))}
            {Array.from({ length: LIT_COUNT }, (_, i) => (
              <rect
                key={i}
                data-lit=""
                ref={(rect) => {
                  litRefs.current[i] = rect;
                }}
                className="styx-pool-marker"
                width={MARKER_SIZE}
                height={MARKER_SIZE}
                opacity={0}
              />
            ))}
            <rect ref={changeRef} data-change="" className="styx-pool-marker" width={MARKER_SIZE} height={MARKER_SIZE} opacity={0} />
            {["styx-pool-marker-edge", "styx-pool-marker-spent"].map((className, i) => (
              <rect
                key={className}
                data-paid=""
                ref={(rect) => {
                  paidRefs.current[i] = rect;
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
      <figcaption className="styx-app-hero-warn styx-pool-limits" data-testid="pool-limits">
        <span className="styx-app-hero-warn-tag">{t("v2.diagram.limitsTag")}</span>
        {t("v2.diagram.limits")}
      </figcaption>
    </figure>
  );
}
