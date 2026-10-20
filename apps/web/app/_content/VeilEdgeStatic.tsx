import type { CSSProperties } from "react";
import { buildEdge, coverColor, edgeRows, type EdgeShape } from "../_styx/veil/veil";
import "./content.css";

/**
 * VeilEdgeStatic: the stepped break between paper and ink, drawn on the server.
 *
 * The same edge StyxVeilEdge paints on a canvas (app/_styx/veil/veil.ts,
 * buildEdge), rendered once as an svg of square cells, so a page that renders
 * on the server (the white paper, /parcours) gets it with no script and no
 * layout shift. The svg is sliced to the band's height, never stretched: each
 * cell is a square of the page's cell size (--styx-cell, 32 px, 24 px on a
 * phone) at any width, and the wide pattern is cropped at the sides.
 *
 *   <VeilEdgeStatic into="ink" />    paper above, breaking into ink below
 *   <VeilEdgeStatic into="paper" />  ink above, breaking into paper below
 *
 * Decorative: aria-hidden.
 */

/** Enough columns for a 2,880 px wide screen at 32 px cells; the rest is cropped. */
const COLUMNS = 90;
const INK = "#070709";

export interface VeilEdgeStaticProps extends EdgeShape {
  into?: "ink" | "paper";
  className?: string;
}

export default function VeilEdgeStatic({
  into = "ink",
  // Three solid rows, so the cover fades over three cells as on the landing's pool (veil/pool.ts POOL_FADE,
  // poolV2/shape.ts FADE): buildEdge fades over max(2, solid) cells, and over two the shade only had two values,
  // one grey row then paper (2026-10-19; was 2).
  solid = 3,
  ragged = 3,
  seed = 0,
  className,
}: VeilEdgeStaticProps) {
  const rows = edgeRows({ solid, ragged });
  const cells = buildEdge(COLUMNS, { solid, ragged, seed });
  const rects: { x: number; y: number; fill: string }[] = [];
  cells.forEach((line, row) => {
    // Into paper, the same edge is drawn upside down: the paper rows at the bottom.
    const y = into === "ink" ? row : rows - 1 - row;
    line.forEach(({ covered, depth }, col) => {
      if (covered) rects.push({ x: col, y, fill: coverColor(depth) });
    });
  });

  return (
    <div
      className={`cx-edge${className ? ` ${className}` : ""}`}
      data-into={into}
      style={{ "--cx-edge-rows": rows } as CSSProperties}
      aria-hidden="true"
    >
      <svg
        viewBox={`0 0 ${COLUMNS} ${rows}`}
        preserveAspectRatio={into === "ink" ? "xMidYMin slice" : "xMidYMax slice"}
        shapeRendering="crispEdges"
        focusable="false"
      >
        <rect x={0} y={0} width={COLUMNS} height={rows} fill={INK} />
        {rects.map((r) => (
          <rect key={`${r.x}-${r.y}`} x={r.x} y={r.y} width={1.02} height={1.02} fill={r.fill} />
        ))}
      </svg>
    </div>
  );
}
