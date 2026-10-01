"use client";

import { useEffect, useRef, type RefObject } from "react";
import { boatScreenBox } from "./scene/layout";
import { prefersReducedMotion } from "./sceneSupport";
import { grow, lineBoxes, toAnchor } from "./veil/measure";
import {
  buildVeil,
  COVER_DEEP,
  COVER_EDGE,
  gridFromFold,
  veilCell,
  type VeilAnchor,
  type VeilCell,
} from "./veil/veil";

/**
 * StyxVeil: the stepped paper cover over a scene (Spizz's veil, styx-fe
 * src/site/veil.ts, drawn by app/_styx/veil/veil.ts).
 *
 * It covers every block of text it is told about and keeps the ferryman's box
 * open, and it runs on below the first screen as a floor that closes over the
 * scene and fades into the paper page.
 *
 * How a page tells it what to cover, without passing refs around: anything
 * inside the veil's parent marked `data-veil-anchor="lines"` is covered line
 * by line (a headline, a paragraph, a row of buttons), `data-veil-anchor=
 * "block"` is covered as one box (a panel), and `data-veil-clear` is kept
 * open. `stageRef` is the first screen: its box sets the grid, and everything
 * of the parent below it is the floor, always covered.
 *
 * Drawn once per layout on a 2D canvas (device pixel ratio capped at 2), and
 * again, debounced to one frame, whenever the words can have moved: the parent
 * or a covered block resizing, the words themselves changing (the locale is
 * chosen after hydration), the web fonts arriving. It never animates after
 * that. `reveal` opens it once with a stepped dissolve from full paper, cells
 * clearing outward from the boat, about a second long, skipped under
 * prefers-reduced-motion.
 */

export interface StyxVeilProps {
  /** The first screen: the veil's grid is laid on it, and the rest of the parent is floor. */
  stageRef: RefObject<HTMLElement | null>;
  /** Keep the ferryman's box open (the landing's scene). */
  boat?: boolean;
  /**
   * The box the scene fills, when it is not the whole first screen (the deck's title on a phone, where the scene is
   * a band between the words): the boat's clearing is laid on this box. By default, the stage.
   */
  sceneRef?: RefObject<HTMLElement | null>;
  /** Spizz's two fields of cover (the landing), or only a ragged frame around the anchors. */
  fields?: boolean;
  /**
   * A level of cover over the whole first screen (veil.ts, VeilShape.base): WHOLE_COVER makes it paper everywhere
   * but around the clearings. 0 by default, the landing's shape.
   */
  base?: number;
  /** Hold every opening inside this element's box (veil.ts, VeilShape.within): a window that never opens past it. */
  withinRef?: RefObject<HTMLElement | null>;
  /** Pixels of solid cover along the top of the stage, where the fixed header sits. */
  topBand?: number;
  /** Open with a stepped reveal the first time it is drawn. */
  reveal?: boolean;
  /** Told once the cover is on the canvas, so the page can show what the veil hides. */
  onDrawn?: () => void;
  className?: string;
}

/** Room the clearing leaves around the boat, as fractions of the first screen (the boat also bobs). */
const CLEARING_MARGIN = { x: 0.03, y: 0.06 };
const MAX_PIXEL_RATIO = 2;
/** The reveal: how long the cover takes to settle into its shading, and how long the cells take to clear. */
const SHADE_MS = 900;
const OPEN_SPREAD_MS = 820;
const OPEN_JITTER_MS = 180;

const DEEP = `rgb(${COVER_DEEP.join(",")})`;

function mixColor(depth: number, toFinal: number) {
  // The final shade of a covered cell, then eased in from the deep paper.
  const channel = (i: number) => {
    const final = COVER_EDGE[i] + (COVER_DEEP[i] - COVER_EDGE[i]) * depth;
    return Math.round(COVER_DEEP[i] + (final - COVER_DEEP[i]) * toFinal);
  };
  return `rgb(${channel(0)},${channel(1)},${channel(2)})`;
}

function hash(col: number, row: number) {
  let h = (col * 374761393 + row * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

interface Layout {
  cells: VeilCell[][];
  cell: number;
  offset: number;
  ratio: number;
  /** The clearing's centre in cells, where the reveal opens from. */
  origin: [number, number];
}

export default function StyxVeil({
  stageRef,
  sceneRef,
  boat = false,
  fields = true,
  base = 0,
  withinRef,
  topBand = 0,
  reveal = false,
  onDrawn,
  className,
}: StyxVeilProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const onDrawnRef = useRef(onDrawn);
  useEffect(() => {
    onDrawnRef.current = onDrawn;
  });

  useEffect(() => {
    const canvas = canvasRef.current;
    const root = canvas?.parentElement;
    if (!canvas || !root) return;
    // A test DOM has no 2D canvas; the page then simply stays on its paper.
    if (typeof window.CanvasRenderingContext2D === "undefined") return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const reduced = prefersReducedMotion();

    let layout: Layout | null = null;
    /** "pending" until first drawn; "revealing" while the stepped reveal runs; then "open". */
    let phase: "pending" | "revealing" | "open" = "pending";
    let frame = 0;
    let revealFrame = 0;
    let disposed = false;

    function measure(): Layout | null {
      const stage = stageRef.current;
      if (!stage || !canvas || !root) return null;
      const stageBox = stage.getBoundingClientRect();
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      if (width === 0 || height === 0 || stageBox.height === 0) return null;
      const ratio = Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO);
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      const cell = veilCell(width);
      const { rows, offset, toGrid } = gridFromFold(stageBox.height, cell);
      const floor = Math.max(0, height - stageBox.height);

      const anchors: VeilAnchor[] = [];
      if (topBand > 0) anchors.push({ x: 0, y: 0, width: 1, height: topBand / stageBox.height });
      root.querySelectorAll<HTMLElement>("[data-veil-anchor]").forEach((element) => {
        const rects =
          element.dataset.veilAnchor === "block" ? [element.getBoundingClientRect()] : lineBoxes(element);
        for (const rect of rects) anchors.push(toAnchor(rect, stageBox));
      });
      const clearings: VeilAnchor[] = [];
      if (boat) {
        const own = sceneRef?.current?.getBoundingClientRect();
        const scene = own && own.width > 0 && own.height > 0 ? own : stageBox;
        const b = boatScreenBox(scene.width / scene.height);
        const onStage = toAnchor(
          new DOMRect(
            scene.left + b.x * scene.width,
            scene.top + b.y * scene.height,
            b.width * scene.width,
            b.height * scene.height,
          ),
          stageBox,
        );
        clearings.push(grow(onStage, CLEARING_MARGIN.x, CLEARING_MARGIN.y));
      }
      root.querySelectorAll<HTMLElement>("[data-veil-clear]").forEach((element) => {
        clearings.push(toAnchor(element.getBoundingClientRect(), stageBox));
      });
      const withinBox = withinRef?.current?.getBoundingClientRect();
      const within =
        withinBox && withinBox.width > 0 && withinBox.height > 0 ? toGrid(toAnchor(withinBox, stageBox)) : undefined;

      // Exact column count (a screen is rarely a whole number of cells), so boxes map to the cells they're drawn in;
      // the floor in whole rows (the canvas cuts the last one), since on a phone it holds the line under the scene.
      const cells = buildVeil(width / cell, rows, anchors.map(toGrid), clearings.map(toGrid), Math.ceil(floor / cell), {
        fields,
        base,
        within,
      });
      const centre = clearings[0] ? toGrid(clearings[0]) : { x: 0.5, y: 0.5, width: 0, height: 0 };
      const origin: [number, number] = [
        (centre.x + centre.width / 2) * (width / cell),
        (centre.y + centre.height / 2) * rows,
      ];
      return { cells, cell, offset, ratio, origin };
    }

    function paint(at: number | null) {
      if (!layout || !ctx || !canvas) return;
      const { cells, cell, offset, ratio, origin } = layout;
      // Drawn in device pixels, each cell filled between ROUNDED device edges: a row ends on the pixel the next row
      // starts on, so no pixel is covered by halves and no hairline of the scene shows between two rows. (Cells
      // used to be drawn half a CSS pixel over each other under a transform shifted by the fractional `offset`,
      // which left exactly such hairlines wherever a row edge fell in the first half of a device pixel: measured
      // 2026-09-30 at DPR 1 on /extension and /updates.)
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const edgeX = (col: number) => Math.round(col * cell * ratio);
      const edgeY = (row: number) => Math.round((row * cell - offset) * ratio);
      const shade = at === null ? 1 : easeOut(Math.min(1, at / SHADE_MS));
      const cols = cells[0]?.length ?? 0;
      const reach =
        Math.hypot(Math.max(origin[0], cols - origin[0]), Math.max(origin[1], cells.length - origin[1])) || 1;
      cells.forEach((line, row) => {
        const y0 = edgeY(row);
        const y1 = edgeY(row + 1);
        line.forEach(({ covered, depth }, col) => {
          if (covered) {
            ctx.fillStyle = mixColor(depth, shade);
          } else {
            if (at === null) return;
            // Open cells stay paper until their moment, nearest the clearing first, a little out of order.
            const distance = Math.hypot(col + 0.5 - origin[0], row + 0.5 - origin[1]) / reach;
            if (at >= distance * OPEN_SPREAD_MS + hash(col, row) * OPEN_JITTER_MS) return;
            ctx.fillStyle = DEEP;
          }
          const x0 = edgeX(col);
          ctx.fillRect(x0, y0, edgeX(col + 1) - x0, y1 - y0);
        });
      });
    }

    function startReveal() {
      phase = "revealing";
      const start = performance.now();
      const step = (now: number) => {
        if (disposed) return;
        const at = now - start;
        if (at >= OPEN_SPREAD_MS + OPEN_JITTER_MS && at >= SHADE_MS) {
          phase = "open";
          paint(null);
          return;
        }
        // Reads the current layout each frame, so a resize or a font swap mid-reveal carries straight on.
        paint(at);
        revealFrame = requestAnimationFrame(step);
      };
      paint(0);
      revealFrame = requestAnimationFrame(step);
    }

    function relayout() {
      const next = measure();
      if (!next) return;
      layout = next;
      if (phase === "revealing") return;
      if (phase === "pending") {
        onDrawnRef.current?.();
        if (reveal && !reduced) {
          startReveal();
          return;
        }
        phase = "open";
      }
      paint(null);
    }

    function schedule() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(relayout);
    }

    relayout();
    // Measured again whenever the words can have moved: the parent or any covered block resizing (a line wrapping,
    // a font swap), the words themselves changing (the locale is chosen after hydration, so the first paint can be
    // in the other language), and once the web fonts have arrived.
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
    resize?.observe(root);
    root.querySelectorAll("[data-veil-anchor], [data-veil-clear]").forEach((element) => resize?.observe(element));
    if (sceneRef?.current) resize?.observe(sceneRef.current);
    const words = typeof MutationObserver === "function" ? new MutationObserver(schedule) : null;
    words?.observe(root, { childList: true, characterData: true, subtree: true });
    window.addEventListener("resize", schedule);
    document.fonts?.ready.then(() => {
      if (!disposed) schedule();
    });
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      cancelAnimationFrame(revealFrame);
      resize?.disconnect();
      words?.disconnect();
      window.removeEventListener("resize", schedule);
    };
  }, [stageRef, sceneRef, withinRef, boat, fields, base, topBand, reveal]);

  return (
    <canvas
      ref={canvasRef}
      className={`styx-veil${className ? ` ${className}` : ""}`}
      aria-hidden="true"
    />
  );
}

function easeOut(t: number) {
  return 1 - (1 - t) * (1 - t);
}
