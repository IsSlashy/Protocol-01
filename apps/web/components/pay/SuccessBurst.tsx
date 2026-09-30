"use client";

/**
 * The confirmation an operation owes the user when it lands.
 *
 * A multi-minute wait that ends by silently swapping a paragraph reads as "did
 * something happen?". One deliberate beat says it did, then gets out of the way.
 * The result underneath is the real content, not this.
 *
 * [2026-09-30] The beat is the veil's cell now, not a glowing ring: a teal
 * square seal with its check, and the eight cells around it that close in on it
 * in three steps and clear, like the veil opening (components/pay/styx-app.css,
 * `styx-app-burst`). It runs ONCE and settles on the seal, and under
 * prefers-reduced-motion the seal simply appears. The old ring keyframes
 * (`p01-burst-*` in app/globals.css) are no longer used here.
 */

import { Check } from "lucide-react";
// Its look lives in the app sheet, loaded here too so the beat renders wherever it is mounted.
import "./styx-app.css";

/** The eight cells around the seal, clockwise from the top left, and the step each closes in on. */
const CELLS = [0, 1, 2, 1, 0, 1, 2, 1] as const;

export default function SuccessBurst({ label }: { label: string }) {
  return (
    <div className="styx-app-burst">
      <span className="styx-app-burst-mark" aria-hidden="true">
        {CELLS.map((step, i) => (
          <span key={i} className="styx-app-burst-cell" data-cell={i} data-step={step} />
        ))}
        <span className="styx-app-burst-seal">
          <Check className="h-5 w-5" />
        </span>
      </span>
      <p className="styx-app-burst-label">{label}</p>
    </div>
  );
}
