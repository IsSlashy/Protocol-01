"use client";

import { useEffect, useRef, useState } from "react";
import { useNoteBlur } from "../_styx/scene/useNoteState";
import { sceneBudget, supportsWebGL2 } from "../_styx/sceneSupport";

/**
 * ContentRiver: the river at rest behind a content page's masthead.
 *
 * The same calm river /app stands on (app/_styx/scene/calm.ts, the
 * foundation's), contained in the masthead's stage instead of fixed behind the
 * whole page, so it pauses the moment the masthead scrolls out of view (the
 * engine watches its own canvas with an IntersectionObserver).
 *
 * Its still (/styx/calm-river.jpg, a frame of the same river) is in the HTML,
 * so the first paint is the water before any script runs; the live river is
 * fetched as its own chunk after hydration and fades in over it once its
 * first frame is drawn. The engine's own budget applies unchanged: no video,
 * no NTSC, a third of the landing's particles, DPR 1 on a phone and 1.5
 * elsewhere, 30 frames a second at most, a low-power GPU, and a single still
 * frame under prefers-reduced-motion. Without WebGL2 the still simply stays.
 * The note-state blur (app/_styx/scene/noteState.ts) is the CSS stand-in here
 * (data-notes); a page with no app on it never turns it on.
 *
 * Decorative: aria-hidden, no pointer events.
 */

/** The same file StyxCalmGround paints first (CALM_STILL there). */
export const RIVER_STILL = "/styx/calm-river.jpg";

export default function ContentRiver() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [live, setLive] = useState(false);
  const blurred = useNoteBlur();

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !supportsWebGL2()) return;
    let stop: (() => void) | undefined;
    let cancelled = false;
    const budget = sceneBudget("calm");
    import("../_styx/scene/calm")
      .then(({ startCalmRiver }) => {
        if (cancelled) return;
        stop = startCalmRiver(canvas, {
          maxPixelRatio: budget.maxPixelRatio,
          onReady: () => {
            if (!cancelled) setLive(true);
          },
          onFail: () => {
            if (!cancelled) setLive(false);
          },
        });
      })
      .catch((error: unknown) => {
        console.warn("The river could not start; its still stays:", error);
      });
    return () => {
      cancelled = true;
      stop?.();
    };
  }, []);

  return (
    <div
      className="cx-river"
      data-live={live ? "true" : "false"}
      data-notes={blurred ? "blur" : "clear"}
      aria-hidden="true"
    >
      <img
        className="cx-river-still"
        src={RIVER_STILL}
        alt=""
        width={1920}
        height={1200}
        decoding="async"
      />
      <canvas ref={canvasRef} className="cx-river-canvas" />
    </div>
  );
}
