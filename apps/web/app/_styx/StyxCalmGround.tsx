"use client";

import { useEffect, useRef, useState } from "react";
import { useNoteBlur } from "./scene/useNoteState";
import { sceneBudget, supportsWebGL2 } from "./sceneSupport";

/**
 * StyxCalmGround: the ground behind the app at /app, the landing's river at
 * rest (app/_styx/scene/calm.ts).
 *
 * A fixed, full-viewport layer under the page (z-index -1, pointer-events
 * none, aria-hidden). Its still (/styx/calm-river.jpg, a frame of the same
 * river) is in the HTML, so it is on screen before any script runs; the live
 * river fades in over it once its first frame is drawn, from its own chunk,
 * fetched after hydration.
 *
 * It must never slow the app, so it is the lightest scene on the site: no
 * video, no NTSC, a third of the landing's particles, DPR 1 on a phone and 1.5
 * elsewhere, 30 frames a second at most, a low-power GPU, and it holds on its
 * last frame while the app is busy (useSceneHold in PayApp), while the tab is
 * hidden and while it is off screen. Under prefers-reduced-motion it stays a
 * single still frame. Without WebGL2 the still simply stays. It never runs
 * the NTSC filter, so the note-state blur (scene/noteState.ts) is the CSS
 * stand-in here (data-notes, styx-scene.css).
 *
 * Put it once, anywhere inside the page's StyxShell:
 *   <StyxShell><StyxCalmGround /> ... </StyxShell>
 * The shell's own paper steps aside for it (styx-scene.css), so the river is
 * the page's ground, and paper blocks (a `styx-paper` panel, a veil) sit on it.
 */

export const CALM_STILL = "/styx/calm-river.jpg";

export default function StyxCalmGround({ className }: { className?: string }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [live, setLive] = useState(false);
  const blurred = useNoteBlur();

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !supportsWebGL2()) return;
    let stop: (() => void) | undefined;
    let cancelled = false;
    const budget = sceneBudget("calm");
    import("./scene/calm")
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
        console.warn("The calm river could not start; its still stays:", error);
      });
    return () => {
      cancelled = true;
      stop?.();
    };
  }, []);

  return (
    <div
      className={`styx-calm${className ? ` ${className}` : ""}`}
      data-live={live ? "true" : "false"}
      data-notes={blurred ? "blur" : "clear"}
      aria-hidden="true"
    >
      <img className="styx-calm-still" src={CALM_STILL} alt="" decoding="async" />
      <canvas ref={canvasRef} className="styx-calm-canvas" />
    </div>
  );
}
