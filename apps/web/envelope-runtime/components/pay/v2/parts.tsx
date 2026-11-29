"use client";

import type { WalletSetupView } from "@/envelope-runtime/lib/pay-v2/core";

/**
 * Small pieces the v2 screens share, in the classic style of components/pay (the SendForm field and label classes,
 * the yellow inline line of a refusal). An inline line is role="alert" so it is read out as it appears.
 */

export const LABEL = "mb-1.5 block text-xs uppercase tracking-wider text-p01-text-muted";
export const INPUT =
  "card w-full bg-p01-void px-4 py-3 font-mono text-sm text-p01-text outline-none placeholder:text-p01-text-dim focus:border-p01-cyan";
export const PRIMARY =
  "btn-primary flex w-full items-center justify-center gap-2 disabled:cursor-not-allowed disabled:opacity-50";
export const WARN = "rounded-lg border border-p01-yellow/40 bg-p01-yellow/5 p-3 text-xs text-p01-yellow";

/** Keeps digits and one decimal point; a comma (French keyboards) becomes the point. */
export function cleanAmount(raw: string): string {
  const s = raw.replace(/,/g, ".").replace(/[^0-9.]/g, "");
  const i = s.indexOf(".");
  return i < 0 ? s : s.slice(0, i + 1) + s.slice(i + 1).replace(/\./g, "");
}

export function AmountField(props: {
  id: string;
  label: string;
  value: string;
  placeholder: string;
  alert: string | null;
  disabled?: boolean;
  onChange(value: string): void;
}) {
  return (
    <div>
      <label htmlFor={props.id} className={LABEL}>
        {props.label}
      </label>
      <input
        id={props.id}
        value={props.value}
        onChange={(e) => props.onChange(cleanAmount(e.target.value))}
        placeholder={props.placeholder}
        inputMode="decimal"
        autoComplete="off"
        spellCheck={false}
        disabled={props.disabled}
        aria-invalid={props.alert ? true : undefined}
        aria-describedby={props.alert ? `${props.id}-alert` : undefined}
        className={INPUT}
      />
      {props.alert && (
        <p id={`${props.id}-alert`} role="alert" className="mt-1.5 text-xs text-p01-yellow">
          {props.alert}
        </p>
      )}
    </div>
  );
}

/**
 * The private balance on this device (point 8): 'none' or 'locked' until the create or unlock dialog has run, and the
 * core refuses every action before it. null when the integration wires no setup, or its state cannot be read.
 */
export function setupState(setup: WalletSetupView | null | undefined): "none" | "locked" | "ready" | null {
  if (!setup) return null;
  try {
    return setup.state();
  } catch {
    return null;
  }
}

/** A count in its own phrase, one or many (founder 2026-10-07: "1 person", never "1 people"). */
export function countPhrase(t: (k: string) => string, n: number, one: string, many: string): string {
  return t(n === 1 ? one : many).replace("{n}", String(n));
}

/** Time so far: seconds under a minute, then whole minutes. */
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min`;
}

/**
 * Seconds as a short wait: minutes, or hours past two hours. With `minSeconds` (fix/maturity-display 2026-10-15: the
 * wallet is not sure) a range of minutes, "2-4 min", when the two differ by a minute or more.
 */
export function formatWait(seconds: number, minSeconds?: number): string {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  if (minutes > 120) return `${Math.ceil(minutes / 60)} h`;
  const from = minSeconds === undefined ? minutes : Math.max(1, Math.ceil(minSeconds / 60));
  return from < minutes ? `${from}-${minutes} min` : `${minutes} min`;
}
