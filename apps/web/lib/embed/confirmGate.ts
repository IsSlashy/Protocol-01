"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";

/**
 * The confirm of the SDK's frame (ported from the Styx button window, widget-2026-10-16; sdkv2-2026-10-17): a payment
 * starts only from a press the user made in this frame after it had been shown and focused for CONFIRM_MIN_MS without
 * a break, and, where the browser can tell (IntersectionObserver v2, Chromium), seen unobscured on the screen.
 *
 * Why: the frame sits in the partner's page, which can draw over it, make it transparent, or raise it under the
 * pointer and ask for a double click so that the second click lands on our button (clickjacking, double-clickjacking).
 * A click needs a press that starts once the frame is armed; a blur, a hidden tab, a page hide or (Chromium) the frame
 * covered, faded or transformed disarms it and drops the press. Firefox and Safari have no way to tell a frame it is
 * covered: there the focus and the time are the whole gate, a residual the report names.
 *
 * sdkux-2026-10-17 (devnet r1): Chromium also calls a frame not visible when an ancestor in the partner's page has a
 * perspective, a filter, an opacity under 1 or a 3D transform (Loofta's hero card has `perspective: 1400px`): the gate
 * then never arms. It stays strict; the integrator is told once in the console (PERSPECTIVE_HINT), and the SDK README
 * says to keep the container out of such effects.
 */
/**
 * How long the browser must say "fully in view, not visible" before the frame tells the user it cannot pay here and
 * offers styx.cash instead (team lead 2026-10-17: never stuck in silence).
 */
export const COVERED_MS = 2_000;

export const PERSPECTIVE_HINT =
  "Styx: the browser says this frame is fully in view but not visible as drawn (covered, or under a perspective, filter, opacity below 1 or 3D transform), so its confirm stays asleep. Keep the Styx container out of such effects.";
export const CONFIRM_MIN_MS = 1_000;

export interface ConfirmGate {
  /** the window is shown and focused and has been for the minimum time */
  armed: boolean;
  /** a press (pointerdown, or Enter or Space) on a confirm button */
  press: () => void;
  /** the click that follows a press may act: the press started once armed, and nothing disarmed since */
  accepts: () => boolean;
  /**
   * what the user is about to confirm changed (an amount update): disarmed at once, the press dropped; it wakes only
   * after a full new wait, shown and focused from now on
   */
  disarm: () => void;
  /** the browser has said for COVERED_MS that the target is fully in view yet not visible as drawn: it cannot wake */
  covered: boolean;
}

/** The gate's rule without React or the DOM, so it is tested alone. */
export function gateCore(o: { minMs: number; now: () => number }) {
  let since: number | null = null;
  let pressedAt: number | null = null;
  const armed = () => since !== null && o.now() - since >= o.minMs;
  return {
    seen(shownAndFocused: boolean) {
      if (!shownAndFocused) {
        since = null;
        pressedAt = null;
      } else if (since === null) {
        since = o.now();
      }
    },
    armed,
    /** ms until armed, null while not shown and focused */
    msLeft(): number | null {
      return since === null ? null : Math.max(0, o.minMs - (o.now() - since));
    },
    press() {
      pressedAt = o.now();
    },
    /** the press must have started once armed: a press from before (or held across) the arming never counts */
    accepts(): boolean {
      const ok = armed() && pressedAt !== null && since !== null && pressedAt >= since + o.minMs;
      pressedAt = null; // one press, one click
      return ok;
    },
  };
}

function shownAndFocused(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus();
}

/** IntersectionObserver v2 (trackVisibility, isVisible): Chromium only; elsewhere null, and the gate goes without it */
export function visibilityObserverSupported(): boolean {
  return typeof IntersectionObserverEntry !== "undefined" && "isVisible" in IntersectionObserverEntry.prototype;
}

/**
 * `target`: the element whose unobscured sight the gate needs (the confirm card), where the browser can tell. Absent,
 * or a browser without IntersectionObserver v2: shown and focused only.
 */
export function useConfirmGate(minMs: number = CONFIRM_MIN_MS, target?: RefObject<HTMLElement | null>): ConfirmGate {
  const core = useMemo(() => gateCore({ minMs, now: () => performance.now() }), [minMs]);
  const [armed, setArmed] = useState(false);
  const [covered, setCovered] = useState(false);
  // the effect's own redraw, so that disarm() starts the new wait from the same place a blur or a refocus does
  const again = useRef<() => void>(() => undefined);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    // null: no IntersectionObserver v2 here, or nothing to watch; otherwise its last word on the target
    let visible: boolean | null = null;
    let observer: IntersectionObserver | null = null;
    let told = false;
    let coveredTimer: ReturnType<typeof setTimeout> | null = null;
    const update = () => {
      core.seen(shownAndFocused() && visible !== false);
      if (timer) clearTimeout(timer);
      timer = null;
      setArmed(core.armed());
      const left = core.msLeft();
      if (left !== null && left > 0) timer = setTimeout(update, left + 10);
    };
    const drop = () => {
      core.seen(false);
      update();
    };
    const el = target?.current ?? null;
    if (el && visibilityObserverSupported()) {
      visible = false;
      const options = { threshold: [1], trackVisibility: true, delay: 100 } as IntersectionObserverInit;
      observer = new IntersectionObserver((entries) => {
        const e = entries[entries.length - 1] as IntersectionObserverEntry & { isVisible?: boolean };
        visible = e.isIntersecting && e.isVisible === true;
        if (!visible) core.seen(false);
        const hiddenInView = e.isIntersecting && e.intersectionRatio >= 1 && e.isVisible === false;
        if (!told && hiddenInView) {
          told = true;
          console.warn(PERSPECTIVE_HINT);
        }
        if (!hiddenInView) {
          if (coveredTimer) clearTimeout(coveredTimer);
          coveredTimer = null;
          setCovered(false);
        } else if (!coveredTimer) coveredTimer = setTimeout(() => setCovered(true), COVERED_MS);
        update();
      }, options);
      observer.observe(el);
    }
    update();
    again.current = update;
    window.addEventListener("focus", update);
    window.addEventListener("blur", drop);
    window.addEventListener("pagehide", drop);
    document.addEventListener("visibilitychange", update);
    return () => {
      if (timer) clearTimeout(timer);
      if (coveredTimer) clearTimeout(coveredTimer);
      observer?.disconnect();
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", drop);
      window.removeEventListener("pagehide", drop);
      document.removeEventListener("visibilitychange", update);
    };
  }, [core, target]);

  const press = useCallback(() => core.press(), [core]);
  const accepts = useCallback(() => core.accepts(), [core]);
  const disarm = useCallback(() => {
    core.seen(false);
    setArmed(false);
    again.current();
  }, [core]);
  return { armed, press, accepts, disarm, covered };
}
