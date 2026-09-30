"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { prefersReducedMotion } from "../_styx/sceneSupport";
import type { ScenePlacement } from "../_styx/scene/layout";
import { COVER_DEEP, COVER_EDGE, veilCell, type VeilCell } from "../_styx/veil/veil";
import ContentRiver from "./ContentRiver";
import {
  UNDER_QUERY,
  wavesVeil,
  wavesWindows,
  type Box,
  type WavesGeometry,
  type WavesPattern,
  type Windows,
} from "./wavesShape";
import "./content.css";

/**
 * MastWaves: the animated waves of a content page's masthead (founder,
 * 2026-09-30), in one of the two patterns of ./wavesShape.ts: "corner" (the sky
 * at the top right, the waves at the bottom left) or "sides" (a narrow band
 * down each margin). On a phone either one is a short band under the title.
 *
 * Put it first inside a positioned masthead (its zone); the masthead's words
 * sit above it. It reads, inside the zone or the nearest [data-waves-scope]:
 *   data-waves-text="lines"  words, covered line by line
 *   data-waves-text="block"  a panel, covered as one box
 *   data-waves-under         the title block the phone band goes under
 * and marks itself data-drawn="true" once its veil is on the canvas.
 *
 * ONE river per masthead: the calm river (ContentRiver, app/_styx/scene/calm.ts)
 * under the whole zone, its still in the HTML so it is painted first, and one
 * veil over it whose covered cells are paper and whose windows are left open.
 * The river keeps its budget (no video, no NTSC, DPR 1 on a phone and 1.5
 * elsewhere, 30 frames a second at most); it pauses off screen, in a hidden tab
 * and while the app is busy, and is one still frame under reduced motion. Its
 * only filter is the note-state blur, which a page with no app on it never
 * turns on.
 *
 * The veil is AppVeil's way of drawing (app/(pay)/app/_frame/AppVeil.tsx): one
 * pixel per cell, scaled up with `image-rendering: pixelated`, drawn again only
 * when a box moves, and opened once with the stepped reveal, about a second,
 * skipped under reduced motion. Nothing on the page moves when it arrives:
 * the room for every window is reserved by content.css, and until the veil is
 * drawn the waves are hidden, so the masthead is the paper it was.
 *
 * Decorative: aria-hidden, no pointer events.
 */

/** The river's framing when its one window is the band under the title: the horizon at the band's top. */
const BAND_PLACEMENT: ScenePlacement = { horizonFromTop: 0.08, waterlineFromTop: 0.32 };
/** The first draw, as on the landing and /app. */
const SHADE_MS = 900;
const OPEN_SPREAD_MS = 820;
const OPEN_JITTER_MS = 180;

interface Layout {
  cells: VeilCell[][];
  cols: number;
  cell: number;
  windows: Windows;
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

/**
 * Where the words inside `element` actually are: one box per line of each text, exact to its last letter, and the
 * box of each control or picture among them (a button, a chip, a portrait). Not a block's full width: a short line
 * leaves the rest of its row to the waves.
 */
function wordBoxes(element: HTMLElement): DOMRect[] {
  const rects: DOMRect[] = [];
  if (typeof document.createRange !== "function") return rects;
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent?.trim()) continue;
    range.selectNodeContents(node);
    if (typeof range.getClientRects !== "function") return rects;
    rects.push(...Array.from(range.getClientRects()));
  }
  element
    .querySelectorAll("a, button, img, svg, input, select, textarea, .styx-chip, .styx-notice, [data-waves-box]")
    .forEach((child) => rects.push(child.getBoundingClientRect()));
  return rects;
}

/** A client rect as a box relative to the zone. */
function relative(rect: DOMRect, zone: DOMRect): Box {
  return { left: rect.left - zone.left, top: rect.top - zone.top, right: rect.right - zone.left, bottom: rect.bottom - zone.top };
}

export default function MastWaves({
  pattern,
  under: underSelector = "[data-waves-under]",
  underQuery,
}: {
  pattern: WavesPattern;
  /** The title block the band goes under, when the page cannot mark it (the docs' chapter title). */
  under?: string;
  /** The widths at which the band under the title applies, when the page's margins are not the site's (/card). */
  underQuery?: string;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  /** Unknown until the first measure: the river waits for it, so it starts once, framed for the layout it gets. */
  const [framing, setFraming] = useState<{ layout: Windows["layout"]; band: Box | null; cell: number } | null>(null);

  useEffect(() => {
    const root = rootRef.current;
    const canvas = canvasRef.current;
    const zone = root?.parentElement;
    if (!root || !canvas || !zone) return;
    // A test DOM has no 2D canvas; the masthead then stays on its paper.
    const ctx = typeof window.CanvasRenderingContext2D === "undefined" ? null : canvas.getContext("2d");
    if (!ctx) return;
    const scope = zone.closest<HTMLElement>("[data-waves-scope]") ?? zone;
    const under = window.matchMedia(underQuery ?? UNDER_QUERY[pattern]);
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
      const height = zoneBox.height;
      if (width === 0 || height === 0) return null;
      const cell = veilCell(width);
      const text: Box[] = [];
      scope.querySelectorAll<HTMLElement>("[data-waves-text]").forEach((element) => {
        const rects =
          element.dataset.wavesText === "block"
            ? Array.from(element.children, (child) => child.getBoundingClientRect())
            : wordBoxes(element);
        for (const rect of rects) {
          // Words past the masthead's foot (the rest of a long page) have nothing to do with its veil.
          if (rect.width > 0 && rect.height > 0 && rect.top < zoneBox.bottom && rect.bottom > zoneBox.top) {
            text.push(relative(rect, zoneBox));
          }
        }
      });
      const underElement = scope.querySelector<HTMLElement>(underSelector);
      const headBottom = underElement ? underElement.getBoundingClientRect().bottom - zoneBox.top : 0;
      const head = text.filter((box) => box.top < headBottom);
      const rule = scope.querySelector<HTMLElement>("[data-waves-rule]");
      const bodyTop = rule ? rule.getBoundingClientRect().top - zoneBox.top : null;
      const geometry: WavesGeometry = { width, height, cell, text, head, bodyTop, headBottom };
      const windows = wavesWindows(pattern, geometry, under.matches);
      const cols = Math.ceil(width / cell);
      const signature = [
        pattern,
        cell,
        cols,
        Math.ceil(height / cell),
        windows.layout,
        ...[...text, ...windows.windows].map((b) => [b.left, b.top, b.right, b.bottom].map((v) => Math.round(v / 4)).join(",")),
      ].join("|");
      if (layout && layout.signature === signature) return layout;
      return { cells: wavesVeil(geometry, windows), cols, cell, windows, signature };
    }

    function size(next: Layout) {
      if (!canvas || !ctx) return;
      const rows = next.cells.length;
      if (canvas.width !== next.cols || canvas.height !== rows) {
        canvas.width = next.cols;
        canvas.height = rows;
        image = null;
      }
      canvas.style.width = `${next.cols * next.cell}px`;
      canvas.style.height = `${rows * next.cell}px`;
      if (!image) image = ctx.createImageData(next.cols, rows);
    }

    /** Paints the cover. `at` is the time into the first draw, or null once it is over. */
    function paint(at: number | null) {
      if (!layout || !ctx || !image) return;
      const { cells, cols, cell, windows } = layout;
      const data = image.data;
      const shade = at === null ? 1 : easeOut(Math.min(1, at / SHADE_MS));
      // The reveal opens from the windows' cores outward, nearest first, a little out of order.
      const centres = windows.cores.map((b) => [(b.left + b.right) / 2 / cell, (b.top + b.bottom) / 2 / cell]);
      const reach = Math.hypot(cols, cells.length) || 1;
      for (let row = 0; row < cells.length; row++) {
        const line = cells[row];
        for (let col = 0; col < cols; col++) {
          const at4 = (row * cols + col) * 4;
          const value = line[col];
          let alpha = 255;
          let depth = 1;
          if (value && value.covered) {
            depth = 1 - (1 - value.depth) * shade;
          } else if (at === null) {
            alpha = 0;
          } else {
            let nearest = Infinity;
            for (const [x, y] of centres) nearest = Math.min(nearest, Math.hypot(col + 0.5 - x, row + 0.5 - y));
            if (at >= (nearest / reach) * 2 * OPEN_SPREAD_MS + hash(col, row) * OPEN_JITTER_MS) alpha = 0;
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

    function frameRiver(next: Layout) {
      const band = next.windows.layout === "under" ? next.windows.windows[0] ?? null : null;
      setFraming((current) => {
        const same =
          current &&
          current.layout === next.windows.layout &&
          (current.band === band ||
            (current.band && band && current.band.top === band.top && current.band.bottom === band.bottom));
        return same ? current : { layout: next.windows.layout, band, cell: next.cell };
      });
    }

    function relayout() {
      const next = measure();
      if (!next) return;
      const changed = next !== layout;
      layout = next;
      size(next);
      if (changed) frameRiver(next);
      if (phase === "revealing") return;
      if (phase === "pending") {
        if (!reduced) startReveal();
        else {
          phase = "open";
          paint(null);
        }
        // Only once the cover is on the canvas do the waves show: a paint that failed leaves the words on paper.
        if (root) root.dataset.drawn = "true";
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
    scope.querySelectorAll("[data-waves-text]").forEach((element) => resize?.observe(element));
    // The words can change without a box changing size: the locale is chosen after hydration.
    const words = typeof MutationObserver === "function" ? new MutationObserver(schedule) : null;
    scope.querySelectorAll("[data-waves-text]").forEach((element) =>
      words?.observe(element, { childList: true, characterData: true, subtree: true }),
    );
    window.addEventListener("resize", schedule);
    under.addEventListener?.("change", schedule);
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
      under.removeEventListener?.("change", schedule);
    };
  }, [pattern, underSelector, underQuery]);

  // In the band layout the river fills the band and a cell either side of it, framed so the band shows water.
  const band = framing?.layout === "under" ? framing.band : null;
  const style =
    band && framing
      ? ({
          "--cx-waves-river-top": `${band.top - framing.cell}px`,
          "--cx-waves-river-height": `${band.bottom - band.top + 2 * framing.cell}px`,
        } as CSSProperties)
      : undefined;

  return (
    <div
      ref={rootRef}
      className="cx-waves"
      data-pattern={pattern}
      data-layout={framing?.layout}
      style={style}
      aria-hidden="true"
    >
      <ContentRiver
        key={framing?.layout === "under" ? "under" : "full"}
        ready={framing !== null}
        placement={framing?.layout === "under" ? BAND_PLACEMENT : undefined}
      />
      <canvas ref={canvasRef} className="cx-waves-veil" />
    </div>
  );
}
