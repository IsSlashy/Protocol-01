"use client";

import { useEffect, useRef } from "react";
import { boatScreenBox } from "../../../_styx/scene/layout";
import { prefersReducedMotion } from "../../../_styx/sceneSupport";
import { grow, lineBoxes, toAnchor } from "../../../_styx/veil/measure";
import {
  buildVeil,
  COVER_DEEP,
  COVER_EDGE,
  veilCell,
  WHOLE_COVER,
  type VeilAnchor,
  type VeilCell,
} from "../../../_styx/veil/veil";

/**
 * AppVeil: the stepped paper at the top of /app, with one window in it.
 *
 * The head of the page is paper: the header band, the headline and the two
 * admissions on the left, the app sheet under them. On the right the paper
 * opens onto one window, the ferryman on his river (StyxScene, the window
 * budget), with the veil's stepped edge around it. Nothing else opens: until
 * 2026-09-30 the cover was only a ragged frame around the words and the sheet
 * over a river fixed under the whole page, and the gaps it left at the sides
 * of the sheet read as loose black fragments, not as a window (review of
 * 2026-09-30).
 *
 * It is the landing's veil (app/_styx/veil/veil.ts, Spizz's shape and our
 * paper), drawn its own way, for reasons that all come from the app sitting
 * inside it:
 *
 *  - It never watches the app's DOM. StyxVeil re-lays out on every text change
 *    inside its parent, which is right for a headline and wrong for a tool that
 *    rewrites its progress line during a proof. This one re-lays out only when
 *    a box changes size (ResizeObserver on the zone and on each marked element),
 *    when the window resizes and once the web fonts have arrived.
 *  - One pixel per cell. The canvas is as many pixels as the grid has cells and
 *    the browser scales it up with `image-rendering: pixelated`, so a page tall
 *    enough to hold the app costs a few thousand pixels, not millions.
 *  - Its grid is laid from the top of the page, so the cells above the sheet
 *    keep their place when the sheet grows or shrinks (a tab switch, a result).
 *
 * The shape: the whole first screen covered (`base`: WHOLE_COVER), openings
 * held inside the window's box (`within`), and two clearings inside it, the
 * window's core (its box less three cells each side, so the edge breaks up in
 * steps) and the boat with the landing's margin (boatScreenBox on the window's
 * own shape), so the ferryman is always whole in his window.
 *
 * What it reads, all inside its parent (the zone):
 *   data-app-veil="lines"  covered line by line (the overline, the headline)
 *   data-app-veil="block"  covered as one box (the admissions, the sheet)
 *   data-app-veil="clear"  the window (its scene fills exactly this box)
 *   data-app-veil="floor"  where the solid floor starts
 *
 * What it writes, on the zone: data-veil="drawn" once the cover is on the
 * canvas (the zone's own paper steps aside for it, and the scene shows).
 *
 * The one motion it has is the first draw: the cover opens outward from the
 * window in steps, about a second, skipped under prefers-reduced-motion. After
 * that it is still. Without a 2D canvas (a test DOM) the zone simply stays
 * paper, which is also what a visitor without JavaScript sees.
 */

/**
 * Pixels of cover held along the top of the zone. With the veil's one-cell margin this keeps the header's 64px
 * on paper.
 */
const TOP_BAND = 32;
/** How many cells the window's core stands in from each edge of its box: the band its stepped edge breaks up in. */
const CORE_INSET_CELLS = 3;
/** Room around the boat, as on the landing (StyxVeil's CLEARING_MARGIN), in fractions of the window. */
const BOAT_MARGIN = { x: 0.03, y: 0.06 };
/** The first draw: how long the cover takes to settle into its shading, and how long its cells take to open. */
const SHADE_MS = 900;
const OPEN_SPREAD_MS = 820;
const OPEN_JITTER_MS = 180;

interface Layout {
  cells: VeilCell[][];
  cols: number;
  rows: number;
  cell: number;
  /** The window's centre in cells, where the first draw opens from. */
  origin: [number, number];
  /** What the layout was built from, to skip a rebuild when nothing moved. */
  signature: string;
}

function hash(col: number, row: number) {
  let h = (col * 374761393 + row * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function easeOut(t: number) {
  return 1 - (1 - t) * (1 - t);
}

export default function AppVeil() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const zone = canvas?.parentElement;
    if (!canvas || !zone) return;

    // A test DOM has no 2D canvas; the zone then stays on its paper.
    const ctx =
      typeof window.CanvasRenderingContext2D === "undefined" ? null : canvas.getContext("2d");
    if (!ctx) return;

    const reduced = prefersReducedMotion();
    let layout: Layout | null = null;
    let phase: "pending" | "revealing" | "open" = "pending";
    let frame = 0;
    let revealFrame = 0;
    let disposed = false;
    let image: ImageData | null = null;

    function measure(): Layout | null {
      if (!zone) return null;
      const zoneBox = zone.getBoundingClientRect();
      const width = zone.clientWidth;
      if (width === 0 || zoneBox.height === 0) return null;
      const cell = veilCell(width);
      const floor = zone.querySelector<HTMLElement>('[data-app-veil="floor"]');
      const floorTop = floor ? floor.getBoundingClientRect().top - zoneBox.top : zoneBox.height;
      const screen = Math.max(cell, floorTop);
      const floorRows = Math.max(0, Math.ceil((zoneBox.height - screen) / cell));
      const stage = new DOMRect(zoneBox.left, zoneBox.top, width, screen);

      const anchors: VeilAnchor[] = [{ x: 0, y: 0, width: 1, height: TOP_BAND / screen }];
      const clearings: VeilAnchor[] = [];
      let within: VeilAnchor | undefined;
      zone.querySelectorAll<HTMLElement>("[data-app-veil]").forEach((element) => {
        const kind = element.dataset.appVeil;
        if (kind === "lines") {
          for (const rect of lineBoxes(element)) anchors.push(toAnchor(rect, stage));
        } else if (kind === "block") {
          anchors.push(toAnchor(element.getBoundingClientRect(), stage));
        } else if (kind === "clear") {
          const rect = element.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) {
            within = toAnchor(rect, stage);
            // Its top-left corner holds cover, three cells by two from the box's corner (the box is rarely on the grid,
            // so its first row and columns are already covered and a smaller anchor lands in them): the two clearings
            // overlap there and opened the band right up to the box, a ruled right angle where every other edge
            // steps. The anchor's hill and the noise step it like the rest (2026-10-19); the boat stays clear, as
            // cleared cells never take field cover.
            anchors.push(toAnchor(new DOMRect(rect.left, rect.top, 3 * cell, 2 * cell), stage));
            // The core: the box less three cells each side (less, on a small window), so the veil's hollow breaks the
            // band between core and box up in steps instead of opening a ruled rectangle.
            const insetX = Math.min(rect.width * 0.15, CORE_INSET_CELLS * cell);
            const insetY = Math.min(rect.height * 0.15, CORE_INSET_CELLS * cell);
            clearings.push(
              toAnchor(
                new DOMRect(rect.left + insetX, rect.top + insetY, rect.width - 2 * insetX, rect.height - 2 * insetY),
                stage,
              ),
            );
            // The boat, where the window's scene puts it, with the landing's room around it.
            const boat = boatScreenBox(rect.width / rect.height);
            const box = grow(boat, BOAT_MARGIN.x, BOAT_MARGIN.y);
            clearings.push(
              toAnchor(
                new DOMRect(
                  rect.left + box.x * rect.width,
                  rect.top + box.y * rect.height,
                  box.width * rect.width,
                  box.height * rect.height,
                ),
                stage,
              ),
            );
          }
        }
      });

      const cols = width / cell;
      const rows = screen / cell;
      // Everything the cells depend on, in whole cells: an identical signature is an identical veil.
      const signature = [
        cell,
        Math.ceil(cols),
        Math.ceil(rows),
        floorRows,
        ...[...anchors, ...clearings, ...(within ? [within] : [])].map((a) =>
          [a.x * cols, a.y * rows, a.width * cols, a.height * rows].map((v) => Math.round(v * 4)).join(","),
        ),
      ].join("|");
      if (layout && layout.signature === signature) return layout;

      const cells = buildVeil(cols, rows, anchors, clearings, floorRows, {
        fields: false,
        base: WHOLE_COVER,
        within,
      });
      const opening = clearings[0];
      const origin: [number, number] = opening
        ? [(opening.x + opening.width / 2) * cols, (opening.y + opening.height / 2) * rows]
        : [cols / 2, rows / 2];
      return { cells, cols: Math.ceil(cols), rows: cells.length, cell, origin, signature };
    }

    function size(next: Layout) {
      if (!canvas || !ctx) return;
      if (canvas.width !== next.cols || canvas.height !== next.rows) {
        canvas.width = next.cols;
        canvas.height = next.rows;
        image = null;
      }
      canvas.style.width = `${next.cols * next.cell}px`;
      canvas.style.height = `${next.rows * next.cell}px`;
      if (!image) image = ctx.createImageData(next.cols, next.rows);
    }

    /** Paints the cover. `at` is the time into the first draw, or null once it is over. */
    function paint(at: number | null) {
      if (!layout || !ctx || !image) return;
      const { cells, cols, origin } = layout;
      const data = image.data;
      const shade = at === null ? 1 : easeOut(Math.min(1, at / SHADE_MS));
      const reach =
        Math.hypot(Math.max(origin[0], cols - origin[0]), Math.max(origin[1], cells.length - origin[1])) || 1;
      for (let row = 0; row < cells.length; row++) {
        const line = cells[row];
        for (let col = 0; col < cols; col++) {
          const at4 = (row * cols + col) * 4;
          const cellValue = line[col];
          let alpha = 255;
          let depth = 1;
          if (cellValue && cellValue.covered) {
            // The final shade, eased in from the deep paper during the first draw.
            depth = 1 - (1 - cellValue.depth) * shade;
          } else if (at === null) {
            alpha = 0;
          } else {
            // Open cells stay paper until their moment, nearest the window first, a little out of order.
            const distance = Math.hypot(col + 0.5 - origin[0], row + 0.5 - origin[1]) / reach;
            if (at >= distance * OPEN_SPREAD_MS + hash(col, row) * OPEN_JITTER_MS) alpha = 0;
          }
          data[at4] = Math.round(COVER_EDGE[0] + (COVER_DEEP[0] - COVER_EDGE[0]) * depth);
          data[at4 + 1] = Math.round(COVER_EDGE[1] + (COVER_DEEP[1] - COVER_EDGE[1]) * depth);
          data[at4 + 2] = Math.round(COVER_EDGE[2] + (COVER_DEEP[2] - COVER_EDGE[2]) * depth);
          data[at4 + 3] = alpha;
        }
      }
      ctx.putImageData(image, 0, 0);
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
        paint(at);
        revealFrame = requestAnimationFrame(step);
      };
      paint(0);
      revealFrame = requestAnimationFrame(step);
    }

    function relayout() {
      const next = measure();
      if (!next) return;
      const changed = next !== layout;
      layout = next;
      size(next);
      if (phase === "revealing") return;
      if (phase === "pending") {
        if (!reduced) {
          startReveal();
        } else {
          phase = "open";
          paint(null);
        }
        // Only once the cover is on the canvas does the zone's own paper step aside: a paint that failed leaves
        // the words on paper, never on the bare water.
        if (zone) zone.dataset.veil = "drawn";
        return;
      }
      if (changed) paint(null);
    }

    function schedule() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(relayout);
    }

    relayout();
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
    resize?.observe(zone);
    zone.querySelectorAll("[data-app-veil]").forEach((element) => resize?.observe(element));
    window.addEventListener("resize", schedule);
    document.fonts?.ready.then(() => {
      if (!disposed) schedule();
    });

    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      cancelAnimationFrame(revealFrame);
      resize?.disconnect();
      window.removeEventListener("resize", schedule);
    };
  }, []);

  return <canvas ref={canvasRef} className="styx-app-veil" aria-hidden="true" />;
}
