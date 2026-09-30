import { Newsreader } from "next/font/google";

/**
 * The one serif voice of Styx Protocol, loaded exactly once for the whole site.
 *
 * Newsreader is a variable face and the weight axis is the point of it: display
 * lines run light (300), section titles sit at 400, and small serif goes 500 so
 * it does not turn spindly at 1.4rem. Direction A originally shipped Instrument
 * Serif, which offers a single 400 and could do none of that.
 *
 * Body copy stays on Inter and evidence on JetBrains Mono; both are already
 * loaded by the root layout, so this module adds one font to the page, not four.
 */
export const styxSerif = Newsreader({
  subsets: ["latin"],
  style: ["normal", "italic"],
  display: "swap",
  variable: "--styx-serif-font",
});

/**
 * The same face with its optical-size axis, for the landing's headline only
 * (app/page.tsx applies it there and nowhere else). Spizz loads Newsreader
 * with opsz 6..72, so at 88 px his headline is drawn from the display cut;
 * the file above has no such axis and draws every size from the 16 px cut,
 * which set "Private payments" about 6% narrower than his (measured
 * 2026-09-30 at 1440 x 900: 628 px against 666). Kept apart so no other
 * page's serif changes and no other page downloads it.
 */
export const styxDisplay = Newsreader({
  subsets: ["latin"],
  style: ["normal"],
  axes: ["opsz"],
  display: "swap",
  variable: "--styx-display-font",
});
