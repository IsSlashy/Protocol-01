"use client";

import { useEffect, useRef, type CSSProperties } from "react";
import { buildEdge, coverColor, edgeRows, veilCell, type EdgeShape } from "./veil/veil";

/**
 * StyxVeilEdge: where the paper page breaks into ink, in the veil's cells.
 *
 * Spizz's footer edge (styx-fe src/site/Footer.tsx, FooterEdge), made a
 * divider any page can put between a paper section and an ink one:
 *
 *   <StyxVeilEdge into="ink" />    paper above, breaking into ink below
 *   <StyxVeilEdge into="paper" />  ink above, breaking into paper below
 *
 * The solid rows are the page's own paper, so the edge meets the section on
 * its paper side with no seam; the last row is open ink. `solid` and
 * `ragged` set how many rows each part takes (3 and 4 at the footer, fewer
 * between sections), `seed` makes each edge on a page break up differently.
 *
 * Before the canvas is drawn (no script yet), the band shows a plain step
 * from paper to ink at the same height, so nothing jumps when it draws.
 */

const MAX_PIXEL_RATIO = 2;
const INK = "#070709";

export interface StyxVeilEdgeProps extends EdgeShape {
  /** The ground below the edge: "ink" (paper breaks into ink) or "paper" (ink breaks into paper). */
  into?: "ink" | "paper";
  className?: string;
}

export default function StyxVeilEdge({
  into = "ink",
  solid,
  ragged,
  seed = 0,
  className,
}: StyxVeilEdgeProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rows = edgeRows({ solid, ragged });

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof window.CanvasRenderingContext2D === "undefined") return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    let frame = 0;

    function layout() {
      if (!canvas || !ctx) return;
      const width = canvas.clientWidth;
      if (width === 0) return;
      const ratio = Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO);
      const cell = veilCell(width);
      const height = rows * cell;
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      // In device pixels, each cell between rounded device edges, as StyxVeil paints: no cell overlaps the next.
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = INK;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      const edge = (n: number) => Math.round(n * cell * ratio);
      const cells = buildEdge(width / cell, { solid, ragged, seed });
      cells.forEach((line, row) => {
        // Into paper, the same edge is drawn upside down: the paper rows at the bottom.
        const at = into === "ink" ? row : rows - 1 - row;
        const y0 = edge(at);
        const y1 = edge(at + 1);
        line.forEach(({ covered, depth }, col) => {
          if (!covered) return;
          ctx.fillStyle = coverColor(depth);
          const x0 = edge(col);
          ctx.fillRect(x0, y0, edge(col + 1) - x0, y1 - y0);
        });
      });
      canvas.dataset.drawn = "true";
    }

    function schedule() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(layout);
    }

    layout();
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
    resize?.observe(canvas);
    return () => {
      cancelAnimationFrame(frame);
      resize?.disconnect();
    };
  }, [into, rows, solid, ragged, seed]);

  return (
    <div
      className={`styx-edge${className ? ` ${className}` : ""}`}
      data-into={into}
      style={{ "--styx-edge-rows": rows, "--styx-edge-solid": solid ?? 3 } as CSSProperties}
      aria-hidden="true"
    >
      <canvas ref={canvasRef} className="styx-edge-canvas" />
    </div>
  );
}
