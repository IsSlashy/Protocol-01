import type { ReactNode } from "react";
import { styxSerif } from "./fonts";
import StyxHeader from "./StyxHeader";
import StyxFooter from "./StyxFooter";
import "./styx.css";
import "./styx-scene.css";
import "./styx-pay.css";

/**
 * StyxShell: wrap a page in this and it is a Styx page.
 *
 * Applies the `.styx` scope (every token, the paper ground, the opt-out of the
 * root stylesheet's Orbitron), loads the serif exactly once, and renders the
 * shared header and footer. The footer is ink and breaks off the page along
 * the veil's cells, so a page's last section should be paper.
 *
 * Usage, and this is the whole contract for a page author:
 *
 *   import StyxShell from "../_styx/StyxShell";
 *
 *   export default function Page() {
 *     return (
 *       <StyxShell>
 *         <section className="styx-container styx-hero">…</section>
 *       </StyxShell>
 *     );
 *   }
 *
 *  - `ground="ink"` makes the whole page ink (a deck, a dashboard) instead of
 *    paper; a single ink block inside a paper page is `className="styx-ink"`
 *    on that block, and a StyxVeilEdge breaks one ground into the other.
 *  - `overlay` is for a page that opens on a scene under the header (the
 *    landing): the bar rests clear on the scene's veil until the page scrolls.
 *  - `chrome={false}` drops the header and footer for pages that supply their
 *    own frame (the admin dashboards, the standalone demo screens). The scope,
 *    tokens and fonts still apply.
 */
export default function StyxShell({
  children,
  chrome = true,
  ground = "paper",
  overlay = false,
  className,
}: {
  children: ReactNode;
  chrome?: boolean;
  ground?: "paper" | "ink";
  overlay?: boolean;
  className?: string;
}) {
  const classes = [
    "styx",
    styxSerif.variable,
    ground === "ink" ? "styx-ink" : null,
    chrome ? "styx-has-chrome" : null,
    className ?? null,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div className={classes}>
      <a href="#styx-content" className="styx-skip-link">
        Skip to content
      </a>
      {chrome ? <StyxHeader overlay={overlay} /> : null}
      {/* The root layout already provides the <main> landmark, so this is only a
          skip-link target, not a second landmark. */}
      <div id="styx-content">{children}</div>
      {chrome ? <StyxFooter /> : null}
    </div>
  );
}
