/**
 * What a scene may cost on this device, decided once, before a scene starts.
 *
 * Kept out of the engines so the page can decide without loading them, and so
 * a test (jsdom: no WebGL, no Worker, no media) never reaches a GPU call.
 */

/** Whether this browser can create a WebGL2 context at all. Probes with a throwaway canvas and releases it. */
export function supportsWebGL2(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  // jsdom and very old browsers have no WebGL2RenderingContext at all: no need to ask a canvas.
  if (typeof (window as { WebGL2RenderingContext?: unknown }).WebGL2RenderingContext === "undefined") return false;
  try {
    const gl = document.createElement("canvas").getContext("webgl2");
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
    return gl !== null;
  } catch {
    return false;
  }
}

export interface SceneBudget {
  /** Highest device pixel ratio the canvas renders at. */
  maxPixelRatio: number;
  /**
   * Whether the view may go out through the NTSC filter (a worker, about a third of one core at 30 fps). Allowed, it
   * runs only while the note-state signal is on (scene/noteState.ts).
   */
  ntsc: boolean;
  ntscFps: number;
  /** Most frames a second the scene draws when it is not filtered (0: every display frame). */
  maxFps: number;
}

export type SceneKind = "hero" | "window" | "calm" | "diagram";

/**
 * The budget for a kind of scene on this device.
 *  - hero (the landing, the 404, the deck's title): DPR 2 (1.5 on a phone),
 *    NTSC at 30 fps and none on a phone, 60 frames a second unfiltered;
 *  - window (the ferryman beside the app at /app, a box a third of the
 *    screen): DPR 1.5 (1 on a phone), NTSC at 20 fps and none on a phone,
 *    30 frames a second unfiltered. The app's prover shares the machine, so
 *    this is the lightest scene with the ferryman in it, and it holds still
 *    whenever the app is busy (busy.ts);
 *  - calm (the river at rest): DPR 1.5 (1 on a phone), never NTSC;
 *  - diagram (the pool, a small canvas): NTSC at 24 fps and none on a phone.
 * No NTSC at all with Save-Data or on a device reporting two cores or fewer.
 * "A phone" is a coarse pointer, the way the rest of the site reads it. Since
 * 2026-09-30 a phone never runs the grain (founder's brief: performance); the
 * note-state blur is a CSS blur and a still grain there (styx-scene.css).
 */
export function sceneBudget(kind: SceneKind): SceneBudget {
  const coarse = typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
  const nav = navigator as Navigator & { connection?: { saveData?: boolean }; hardwareConcurrency?: number };
  const lean = nav.connection?.saveData === true || (nav.hardwareConcurrency ?? 4) <= 2;
  if (kind === "calm") return { maxPixelRatio: coarse ? 1 : 1.5, ntsc: false, ntscFps: 0, maxFps: 30 };
  if (kind === "diagram") return { maxPixelRatio: 2, ntsc: !lean && !coarse, ntscFps: 24, maxFps: 30 };
  if (kind === "window") return { maxPixelRatio: coarse ? 1 : 1.5, ntsc: !lean && !coarse, ntscFps: 20, maxFps: 30 };
  return { maxPixelRatio: coarse ? 1.5 : 2, ntsc: !lean && !coarse, ntscFps: 30, maxFps: 60 };
}

/** Whether the visitor prefers reduced motion (false where the query cannot be asked). */
export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
    : false;
}
