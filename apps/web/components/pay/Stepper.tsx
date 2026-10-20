"use client";

/**
 * The three things that must happen before anything else can, in order.
 *
 * Two defects this replaces, both reported from the running app:
 *
 * 1. The connector line lived INSIDE each step with `flex-1`, while the step
 *    itself was also `flex-1`. Three equal-width blocks holding three
 *    different-length labels give uneven gaps and a line that starts in a
 *    different place under each one. Steps and connectors are siblings now, so
 *    the line takes the leftover space and nothing else competes for it.
 *
 * 2. The last step said "Send". That was the whole app once; it is now one tab
 *    of five, so the label named a destination the user might not be heading
 *    for. "Send or subscribe" said what the keys unlock without pretending
 *    there is only one door. [2026-10-09] Subscriptions are parked (point 95),
 *    so the label is "Send and receive" again, as the page title says.
 */

import { Check } from "lucide-react";
import clsx from "clsx";

import { useT } from "@/i18n";
// Its look lives in the app sheet, loaded here too so the steps render wherever they are mounted.
import "./styx-app.css";

export type StepState = "done" | "active" | "todo";

/**
 * 3. "Derive keys" named the operation, not the moment. A first-time reader has
 *    to know what deriving is before the step tells them anything; "Sign" is
 *    the thing they will actually do. Its hint no longer says "one signature":
 *    the count is conditional in PayApp (one prompt for a wallet already known
 *    to sign deterministically, two otherwise) and a fixed number here would
 *    contradict the card that asks for them. It carries the fact that holds in
 *    both cases instead. The third step's hint repeated its own label back
 *    ("Send or subscribe" / "shield, pay, subscribe"), so it now names the one
 *    thing the label leaves out.
 */
/* Keys, not sentences: this file used to hold three English labels on a site
   that serves French by country. They live in i18n as `pay.steps.*`. */
const STEPS = [
  { label: "pay.steps.connect", hint: "pay.steps.connectHint" },
  { label: "pay.steps.sign", hint: "pay.steps.signHint" },
  { label: "pay.steps.use", hint: "pay.steps.useHint" },
] as const;

/**
 * 4. [2026-09-30] Drawn as the steps of Spizz's front end: blocks joined by
 *    strips, like the pool diagram's channels. The step being worked on is the
 *    ink block, a finished step carries a filled square, the next one a hollow
 *    one. On a narrow screen the finished and the next steps shrink to their
 *    squares and only the current step keeps its words, so nothing truncates
 *    to "Conn..." any more (measured at 375px before this change). The look
 *    is in components/pay/styx-app.css; the states and the words are the ones
 *    above.
 */
export default function Stepper({ current }: { current: 0 | 1 | 2 }) {
  const t = useT();
  return (
    <ol className="styx-app-steps">
      {STEPS.map((step, i) => {
        const state: StepState = i < current ? "done" : i === current ? "active" : "todo";
        return (
          <li
            key={step.label}
            className="styx-app-step"
            data-state={state}
            aria-current={state === "active" ? "step" : undefined}
          >
            <span className="styx-app-step-mark">
              {state === "done" ? (
                <Check className="h-3 w-3" aria-hidden="true" />
              ) : (
                `0${i + 1}`
              )}
            </span>
            <span className={clsx("styx-app-step-text", state !== "active" && "styx-app-step-quiet")}>
              <span className="styx-app-step-label">{t(step.label)}</span>
              {/* The hint only ever appears on the step being worked on. On the
                  others it is noise, and on narrow screens it is noise that
                  wraps. */}
              {state === "active" && <span className="styx-app-step-hint">{t(step.hint)}</span>}
            </span>
          </li>
        );
      })}
    </ol>
  );
}
