"use client";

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

/** Seconds as a short wait: minutes, or hours past two hours. */
export function formatWait(seconds: number): string {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  return minutes > 120 ? `${Math.ceil(minutes / 60)} h` : `${minutes} min`;
}
