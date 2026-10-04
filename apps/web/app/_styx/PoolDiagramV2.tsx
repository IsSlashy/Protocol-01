"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useT } from "@/i18n";
import { isSceneHeld, onSceneHold } from "./scene/busy";
import { createBlurMix, isNoteBlur, onNoteBlur } from "./scene/noteState";
import { useNoteBlur } from "./scene/useNoteState";
import type { NtscRequest } from "./scene/ntsc/pipe";
import type { Ntsc } from "./scene/ntsc/start";
import { sceneBudget } from "./sceneSupport";
import { CELL, CHANNELS, DISC, LEAVES, POOL, poolCells } from "./veil/pool";
import { coverColor } from "./veil/veil";
import { createV2Motion, NOTE_COUNT, NOTE_SIZE, paintPool, V2_STILL, type Point, type V2Frame } from "./poolV2/frame";

/*
 * The pool diagram for v2 (founder 2026-10-04, point 6), in the drawing language and with the machinery of
 * PoolDiagram.tsx (Spizz's drawing): the veil's cover around the black, the two channels, the eddy of drops and
 * notes, the disc filmed through the page's one NTSC worker while the note-state signal is on (the CSS stand-in
 * otherwise), the busy hold, animation only while on screen, a still under reduced motion, DPR capped at 2.
 *
 * The story is v2's: a deposit through the top door, whose amount and time are public; notes of different hidden
 * amounts drawn identical, with no number on any of them; a payment that sends one sealed note to the receiver while
 * its change flows back into the pool. In amber, what the drawing cannot show. Every word is a dictionary key
 * (v2.diagram.*), and the drawing carries no digit at all (pool-diagram-v2.test.tsx).
 */

const RING = poolCells().filter((cell) => !cell.open && cell.depth < 1);
const DISC_WIDTH = DISC.right - DISC.left;
const DISC_HEIGHT = DISC.bottom - DISC.top;
const MARKER_SIZE = 13;
const CHANNEL_OVERLAP = 2;
const CAPTION_LEFT = DISC.right + 2 * CELL + 12;
const VIEW_LEFT = DISC.left - 2 * CELL;
const VIEW_TOP = LEAVES.top.y - 2 * CELL;
const VIEW_WIDTH = 480;
const NARROW_VIEW_WIDTH = DISC.right + 2 * CELL - VIEW_LEFT;
const NARROW_QUERY = "(max-width: 599px)";
const VIEW_HEIGHT = LEAVES.bottom.y + LEAVES.bottom.height + 2 * CELL - VIEW_TOP;
const BLEED = 2;
const BOX = { left: DISC.left - BLEED, top: DISC.top - BLEED, width: DISC_WIDTH + 2 * BLEED, height: DISC_HEIGHT + 2 * BLEED };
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
const INK = "#070709";

function place(rect: SVGRectElement | null, [x, y]: Point, size: number, opacity: number) {
  rect?.setAttribute("x", (x - size / 2).toFixed(2));
  rect?.setAttribute("y", (y - size / 2).toFixed(2));
  rect?.setAttribute("opacity", opacity.toFixed(3));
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
  const viewWidth = narrow ? NARROW_VIEW_WIDTH : VIEW_WIDTH;
  const blurred = useNoteBlur();
  const [grain, setGrain] = useState<"ntsc" | "css">("css");
  const svgRef = useRef<SVGSVGElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const noteRefs = useRef<(SVGRectElement | null)[]>([]);
  const fundedRef = useRef<SVGRectElement>(null);
  const changeRef = useRef<SVGRectElement>(null);
  const paidRefs = useRef<(SVGRectElement | null)[]>([]);
  const fundBoxRef = useRef<SVGRectElement>(null);
  const payBoxRef = useRef<SVGRectElement>(null);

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
        rect?.setAttribute("fill", note.fill);
      });
      place(fundedRef.current, state.funded.point, MARKER_SIZE, state.funded.opacity);
      place(changeRef.current, state.change.point, MARKER_SIZE, state.change.opacity);
      for (const marker of paidRefs.current) place(marker, state.paid.point, MARKER_SIZE, state.paid.opacity);
      fundBoxRef.current?.setAttribute("stroke-width", state.fundBox.toFixed(2));
      payBoxRef.current?.setAttribute("stroke-width", state.payBox.toFixed(2));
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

  const among = t("v2.diagram.among").split("\n");

  return (
    <figure className="styx-pool" data-notes={blurred ? "blur" : "clear"} data-grain={grain} data-variant="v2">
      <div className="styx-pool-art">
        <canvas ref={canvasRef} className="styx-pool-canvas" style={boxStyle(viewWidth)} aria-hidden="true" />
        <span className="styx-pool-grain" style={boxStyle(viewWidth)} aria-hidden="true" />
        <svg ref={svgRef} viewBox={`${VIEW_LEFT} ${VIEW_TOP} ${viewWidth} ${VIEW_HEIGHT}`} role="img" aria-label={t("v2.diagram.aria")}>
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
                y={i === 0 ? channel.y : channel.y - CHANNEL_OVERLAP}
                width={channel.width}
                height={channel.height + CHANNEL_OVERLAP}
              />
            ))}
          </g>

          <rect ref={fundBoxRef} className="styx-pool-box" {...LEAVES.top} />
          <text className="styx-pool-box-title" x={POOL.cx} y={LEAVES.top.y + 28}>
            {t("v2.diagram.depositTitle")}
          </text>
          <text className="styx-pool-box-note" x={POOL.cx} y={LEAVES.top.y + 48}>
            {t("v2.diagram.depositNote")}
          </text>

          {narrow
            ? null
            : among.map((line, i) => (
                <text key={i} className="styx-pool-caption" x={CAPTION_LEFT} y={POOL.cy - ((among.length - 1) * 14) / 2 + i * 14 + 3}>
                  {line}
                </text>
              ))}

          <rect ref={payBoxRef} className="styx-pool-box" {...LEAVES.bottom} />
          <text className="styx-pool-box-title" x={POOL.cx} y={LEAVES.bottom.y + 28}>
            {t("v2.diagram.payTitle")}
          </text>
          <text className="styx-pool-box-note" x={POOL.cx} y={LEAVES.bottom.y + 48}>
            {t("v2.diagram.payNote")}
          </text>

          <g shapeRendering="crispEdges">
            {Array.from({ length: NOTE_COUNT }, (_, i) => (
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
            <rect ref={fundedRef} className="styx-pool-marker" width={MARKER_SIZE} height={MARKER_SIZE} opacity={0} />
            <rect ref={changeRef} className="styx-pool-marker" width={MARKER_SIZE} height={MARKER_SIZE} opacity={0} />
            {["styx-pool-marker-edge", "styx-pool-marker-spent"].map((className, i) => (
              <rect
                key={className}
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
      {narrow ? (
        <p className="styx-pool-among" aria-hidden="true">
          {among.join(" ")}
        </p>
      ) : null}
      <p className="styx-pool-among styx-pool-receiver">{t("v2.diagram.receiver")}</p>
      <figcaption className="styx-pool-issuer">
        <span className="styx-pool-issuer-tag">{t("v2.diagram.limitsTag")}</span>
        {t("v2.diagram.limits")}
      </figcaption>
    </figure>
  );
}
