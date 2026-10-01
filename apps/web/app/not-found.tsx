"use client";

import { useCallback, useRef, useState } from "react";
import Link from "next/link";
import { useT } from "@/i18n";
import StyxShell from "./_styx/StyxShell";
import StyxScene from "./_styx/StyxScene";
import StyxVeil from "./_styx/StyxVeil";
import "./_lost/lost.css";

/**
 * The 404, in the language of the front end Spizz made for Styx (2026-09-30).
 *
 * The landing's first screen with nothing to sell: the ferryman on the river,
 * the stepped veil covering the number and the way back and clearing around
 * the boat (app/_styx: StyxScene, StyxVeil), the shared header and footer, so
 * a visitor who took a wrong turn lands on the site and not on a dead end.
 *
 * The scene is the landing's, with the landing's budget (sceneSupport.ts): the
 * engine is its own chunk fetched after hydration, DPR is capped, the NTSC
 * filter drops out on lean devices, everything holds in a hidden tab or off
 * screen, and under prefers-reduced-motion the veil opens at once and the scene
 * is a still. Before any script runs the first screen is paper with the words
 * on it (app/_lost/lost.css).
 *
 * Every string is a dictionary key, both locales (notFound.*; the scene's
 * label is the landing's own). The old page's hand-written English footer,
 * "PROTOCOL 01 // ERROR 404", carried the retired brand and is gone.
 */
export default function NotFound() {
  const t = useT();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [veiled, setVeiled] = useState(false);
  const onVeil = useCallback(() => setVeiled(true), []);

  return (
    <StyxShell overlay>
      <section className="styx-lost" data-veil={veiled ? "drawn" : "paper"}>
        <div ref={stageRef} className="styx-lost-stage">
          <StyxScene label={t("landing.sceneLabel")} />
          <div className="styx-lost-head" data-veil-anchor="lines">
            <p className="styx-overline">Styx Protocol &middot; 404</p>
            <h1 className="styx-lost-title">
              <span className="styx-lost-code">404</span>
              <span className="styx-lost-words">{t("notFound.status")}</span>
            </h1>
          </div>
        </div>
        <div className="styx-lost-aside" data-veil-anchor="lines">
          <p className="styx-lost-lede">
            {t("notFound.desc1")} {t("notFound.desc2")}
          </p>
          <div className="styx-btn-row">
            <Link href="/" className="styx-btn">
              <svg
                className="styx-lost-arrow"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                aria-hidden="true"
              >
                <path d="M19 12H5M12 19l-7-7 7-7" />
              </svg>
              {t("notFound.returnHome")}
            </Link>
            <Link href="/docs" className="styx-btn-ghost">
              {t("notFound.documentation")}
            </Link>
          </div>
        </div>
        <StyxVeil stageRef={stageRef} boat topBand={64} reveal onDrawn={onVeil} />
      </section>
    </StyxShell>
  );
}
