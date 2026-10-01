"use client";

import { useEffect, useRef, useState } from "react";
import { useNoteBlur } from "./scene/useNoteState";
import { prefersReducedMotion, sceneBudget, supportsWebGL2, type SceneKind } from "./sceneSupport";

/**
 * StyxScene: the ferryman on the river of light, the landing's first screen.
 *
 * The scene is Spizz's (styx-fe, app/_styx/scene/engine.ts): raw WebGL2, a
 * particle river, the clip as a texture the waves lap over, the whole view
 * filmed through ntsc-rs. This component is only its frame:
 *
 *  - the POSTER is server-rendered, in the box the live figure will occupy, so
 *    the first paint is the still, before any script has run;
 *  - the engine is fetched as its own chunk after hydration (a dynamic import),
 *    so the page's first load does not carry it;
 *  - the canvas fades in over the poster once a frame with the ferryman is up;
 *  - without WebGL2 the poster stays, with the plain clip looping over it
 *    unless the visitor prefers reduced motion (a hero only: a window beside
 *    the app keeps its poster, since a looping clip cannot hold still while
 *    the app works);
 *  - a lost context puts the poster back;
 *  - the grain is the note-state signal (scene/noteState.ts): the engine
 *    fades the NTSC filter in while the page's wallet has a shield in flight
 *    or an unspent note, and out again after the last one is spent. Where
 *    the filter does not run (a phone, a lean device, the clip, a failed
 *    worker) the box is marked data-grain="css" and styx-scene.css stands in
 *    with a CSS blur and a still grain, driven by the same state (data-notes).
 *
 * What it costs is set in sceneSupport.ts and engine.ts, by `kind`: "hero"
 * (the landing, the 404, the deck's title) renders at DPR 2 at most (1.5 on a
 * phone), and while the signal is on through the NTSC filter at 30 frames a
 * second (never on a phone, with Save-Data or on two cores); "window" (the
 * ferryman beside the app at /app) at DPR 1.5 (1 on a phone), filtered at 20
 * frames a second on a desk and not at all on a phone, 30 frames a second
 * unfiltered. Either holds still while the app is busy, off screen, in a
 * hidden tab, or under prefers-reduced-motion.
 *
 * Decorative for assistive technology beyond one label: the canvas is an image
 * named by `label`, the poster and the fallback clip are aria-hidden.
 */

export const SCENE_POSTER = "/styx/ferryman-poster.jpg";
export const SCENE_VIDEO = "/styx/ferryman.mp4";

type Mode = "poster" | "live" | "clip";

export default function StyxScene({ label, kind = "hero" }: { label: string; kind?: Extract<SceneKind, "hero" | "window"> }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [mode, setMode] = useState<Mode>("poster");
  const blurred = useNoteBlur();
  /** Whether the note-state blur is drawn by ntsc-rs (the engine) or by the CSS stand-in. */
  const [grain, setGrain] = useState<"ntsc" | "css">("css");

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (!supportsWebGL2()) {
      // The plain clip cannot be held still while the app works, so a window keeps its poster.
      if (kind === "hero" && !prefersReducedMotion()) setMode("clip");
      return;
    }
    let stop: (() => void) | undefined;
    let cancelled = false;
    const budget = sceneBudget(kind);
    if (budget.ntsc) setGrain("ntsc");
    import("./scene/engine")
      .then(({ startScene }) => {
        if (cancelled) return;
        stop = startScene(canvas, {
          maxPixelRatio: budget.maxPixelRatio,
          ntsc: budget.ntsc,
          ntscFps: budget.ntscFps,
          maxFps: budget.maxFps,
          onReady: () => {
            if (!cancelled) setMode("live");
          },
          onFail: () => {
            if (!cancelled) {
              setMode("poster");
              setGrain("css");
            }
          },
          onFilterLost: () => {
            if (!cancelled) setGrain("css");
          },
        });
      })
      .catch((error: unknown) => {
        console.warn("The landing scene could not start; the poster stays:", error);
        if (!cancelled) {
          setMode("poster");
          setGrain("css");
        }
      });
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [kind]);

  return (
    <div
      className="styx-scene"
      data-mode={mode}
      data-kind={kind}
      data-notes={blurred ? "blur" : "clear"}
      data-grain={grain}
    >
      {/* A plain <img>, not next/image: the still must be in the HTML at its box, with no loader in between. */}
      <img
        className="styx-scene-poster"
        src={SCENE_POSTER}
        alt=""
        aria-hidden="true"
        width={1440}
        height={1440}
        decoding="async"
        fetchPriority="high"
      />
      {mode === "clip" ? (
        <video
          className="styx-scene-poster styx-scene-clip"
          src={SCENE_VIDEO}
          poster={SCENE_POSTER}
          aria-hidden="true"
          muted
          autoPlay
          loop
          playsInline
        />
      ) : null}
      <canvas
        ref={canvasRef}
        className="styx-scene-canvas"
        role="img"
        aria-label={label}
      />
    </div>
  );
}
