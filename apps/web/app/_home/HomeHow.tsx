"use client";

import { useT } from "@/i18n";
import PoolDiagram from "../_styx/PoolDiagram";
import PoolDiagramV2 from "../_styx/PoolDiagramV2";
import { isStyxV2 } from "@/lib/pay-v2/switch";

/**
 * How it works, on the landing: three plain points beside the pool, animated
 * (Spizz's HowItWorks, styx-fe src/landing/HowItWorks.tsx), with our copy.
 *
 * His three points said more than the code does ("the chain does not identify
 * who is behind them", "post-quantum stealth"); the claims survey of
 * 2026-09-29 rewrote each one (B1, B3, B4), and the older-note exchange gets
 * its own amber admission under them, because the drawing alone would imply a
 * swap between users when it is a swap with this deployment.
 */
export default function HomeHow() {
  const t = useT();
  // v2 switch (founder 2026-10-04, points 5 and 6): ON, the any-amount points, the any-amount block first, the
  // older-note exchange second, and PoolDiagramV2; OFF, today's words and the v1 diagram, unchanged.
  const v2 = isStyxV2();
  const L = v2 ? "v2.landing" : "landing";
  const points = [
    { n: "01", text: t(`${L}.how1`) },
    { n: "02", text: t(`${L}.how2`) },
    { n: "03", text: t(`${L}.how3`) },
  ];

  return (
    <section className="styx-landing-how" aria-labelledby="landing-how-title">
      <div className="styx-container styx-landing-how-inner">
        <div className="styx-landing-how-copy">
          <p className="styx-eyebrow">
            <span>02</span>
            <span>{t("landing.howIndex")}</span>
          </p>
          <h2 id="landing-how-title" className="styx-h2 styx-landing-how-title">
            <span className="styx-em">{t("landing.howTitle")}</span>
          </h2>
          <ol className="styx-landing-points">
            {points.map(({ n, text }) => (
              <li key={n}>
                <span className="styx-landing-point-n" aria-hidden="true">
                  {n}
                </span>
                <p className="styx-statement">{text}</p>
              </li>
            ))}
          </ol>
          {v2 && (
            <div className="styx-admission styx-landing-exchange">
              <p className="styx-admission-title">{t("v2.landing.anyTag")}</p>
              <p className="styx-admission-body">{t("v2.landing.any")}</p>
            </div>
          )}
          <div className="styx-admission styx-landing-exchange">
            <p className="styx-admission-title">{t(`${L}.exchangeTag`)}</p>
            <p className="styx-admission-body">{t(`${L}.exchange`)}</p>
          </div>
        </div>
        {v2 ? <PoolDiagramV2 /> : <PoolDiagram />}
      </div>
    </section>
  );
}
