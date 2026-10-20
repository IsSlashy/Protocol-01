import type { CSSProperties } from "react";
import { Manrope } from "next/font/google";
import type { Integrator } from "@/lib/embed/integrators";
import "./embedTheme.css";

/**
 * The faces an integrator's theme may name (lib/embed/integratorList.mjs EMBED_FONTS). next/font downloads them at
 * BUILD time and styx.cash serves them itself: the frame fetches nothing from a partner.
 */
const manrope = Manrope({ subsets: ["latin"], display: "swap", variable: "--embed-font-manrope" });
const FACES: Record<string, { variable: string; family: string }> = {
  manrope: { variable: manrope.variable, family: "var(--embed-font-manrope), system-ui, sans-serif" },
};

/**
 * The frame root's class, style and switches for an integrator's look, from its config only: its colours always; its
 * face, corner radius and filled main button only when the config names them (embedTheme.css reads the switches).
 * The Styx wordmark, the mono uppercase buttons and every word stay Styx's. No integrator: Styx's own look.
 */
export function embedThemeProps(integrator: Integrator | null, className: string) {
  if (!integrator) return { className };
  const t = integrator.theme;
  const face = t.font ? FACES[t.font] : undefined;
  const style: CSSProperties & Record<`--${string}`, string> = {
    backgroundColor: t.background,
    color: t.text,
    "--embed-accent": t.accent,
    "--embed-on-accent": t.background,
    // the inline block's quieter text is this colour faded (embedTheme.css), so it stays the partner's grey
    "--embed-text": t.text,
  };
  if (face) style.fontFamily = face.family;
  if (t.radius !== undefined) style["--embed-radius"] = `${t.radius}px`;
  return {
    className: face ? `${className} ${face.variable}` : className,
    style,
    "data-embed-radius": t.radius !== undefined ? "" : undefined,
    "data-embed-fill": t.fill ? "" : undefined,
  };
}
