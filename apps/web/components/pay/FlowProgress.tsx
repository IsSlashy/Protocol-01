"use client";

/**
 * The progress a multi-minute pool operation owes the user.
 *
 * Three things, in order of how much they matter:
 *   1. A bar that MOVES, driven by real sub-progress during the upload, the
 *      longest phase, instead of an animation that would move identically
 *      whether the job was working or dead.
 *   2. The steps AFTER the current one, so the wait has a known length rather
 *      than an unknown one.
 *   3. What is at stake while it runs, because ~1 SOL sits in a refundable
 *      deposit for the duration and the user is entitled to know that without
 *      reading the source.
 */

import { useEffect, useRef, useState } from "react";
import { Check, Loader2 } from "lucide-react";

import { progressFor, type FlowPhase } from "@/lib/pay/flowProgress";
import { useT } from "@/i18n";
// Its look lives in the app sheet, loaded here too so the bar renders wherever it is mounted.
import "./styx-app.css";

/** How many cells the bar is drawn in. */
const FLOW_CELLS = 24;

export default function FlowProgress({
  phases,
  step,
  running,
  note,
}: {
  phases: FlowPhase[];
  /** The worker's current step string, verbatim. */
  step: string | null;
  running: boolean;
  /** One line on what is at stake. Omit when nothing is. */
  note?: string;
}) {
  /* The phase LABEL is translated; the worker's raw step string under it is
     not. See the `pay.flow` block header in i18n/en.ts: flowProgress.ts matches
     phases by regex over the worker's English words. */
  const t = useT();
  // Monotonic: an unrecognised step must never look like going backwards.
  const [percent, setPercent] = useState(0);
  const startedAt = useRef<number | null>(null);

  const state = progressFor(phases, step, percent);

  useEffect(() => {
    if (!running) {
      setPercent(0);
      startedAt.current = null;
      return;
    }
    if (startedAt.current === null) startedAt.current = Date.now();
    setPercent((p) => Math.max(p, state.percent));
  }, [running, state.percent]);

  if (!running) return null;

  // Elapsed time, always. An ESTIMATE only where something real is being
  // counted.
  //
  // The first version extrapolated elapsed/percent across the whole run and was
  // badly wrong, in the harmful direction: measured in production, a shield sat
  // at 7% for three minutes and was told it had 36 minutes left, because the
  // slow work (reading the tree, proving) is at the START while the upload,
  // which carries 45% of the bar, is comparatively fast. Linear extrapolation
  // from an early sample is structurally pessimistic here, and a 36-minute
  // estimate makes people cancel a job that is going fine.
  //
  // The only phase that measures itself is the chunk upload, which reports i/N.
  // So the estimate exists exactly there and nowhere else, and the rest of the
  // time the user gets the one number that is true: how long it has been.
  const elapsed = startedAt.current ? (Date.now() - startedAt.current) / 1000 : 0;
  const remaining = (() => {
    if (!state.detail || state.detail.done < 2) return null;
    const perUnit = elapsed / state.detail.done;
    const left = state.detail.total - state.detail.done;
    return left > 0 ? Math.round(perUnit * left) : null;
  })();

  // [2026-09-30] The bar is a row of the veil's cells: filled for the share
  // done, the leading cell blinking while the job runs, hollow for the rest.
  // The cell count only draws; the number beside it is the real percent.
  const filled = Math.min(FLOW_CELLS, Math.floor((percent / 100) * FLOW_CELLS));

  return (
    <div className="card styx-app-flow">
      <div className="styx-app-flow-head">
        <p className="styx-app-flow-now">
          <Loader2 className="h-3.5 w-3.5 animate-spin text-p01-cyan" aria-hidden="true" />
          {state.current ? t(state.current.labelKey) : t("pay.flow.starting")}
          {state.detail && (
            <span className="styx-app-flow-count">
              {state.detail.done}/{state.detail.total}
            </span>
          )}
        </p>
        <p className="styx-app-flow-time">
          {Math.floor(percent)}%
          {elapsed > 5 &&
            ` · ${t("pay.flow.elapsed").replace("{time}", formatRemaining(Math.round(elapsed)))}`}
          {remaining !== null &&
            ` · ${t("pay.flow.left").replace("{time}", formatRemaining(remaining))}`}
        </p>
      </div>

      <div
        className="styx-app-flow-bar"
        role="progressbar"
        aria-valuenow={Math.floor(percent)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={state.current ? t(state.current.labelKey) : t("pay.flow.inProgress")}
      >
        {Array.from({ length: FLOW_CELLS }, (_, i) => (
          <span
            key={i}
            data-state={i < filled ? "done" : i === filled ? "now" : undefined}
          />
        ))}
      </div>

      <ol className="styx-app-flow-phases">
        {phases.map((p, i) => {
          const done = state.index > i;
          const active = state.index === i;
          return (
            <li key={p.id} data-state={done ? "done" : active ? "now" : undefined}>
              {done ? (
                <Check className="h-3 w-3 text-p01-cyan" aria-hidden="true" />
              ) : (
                <span className="styx-app-flow-mark" aria-hidden="true" />
              )}
              {t(p.labelKey)}
            </li>
          );
        })}
      </ol>

      {note && <p className="styx-app-flow-note">{note}</p>}
      <p className="styx-app-flow-keep">{t("pay.flow.keepOpen")}</p>
    </div>
  );
}

function formatRemaining(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}
