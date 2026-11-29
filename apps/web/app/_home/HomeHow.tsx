"use client";

import { useT } from "@/i18n";
import PoolDiagram from "../_styx/PoolDiagram";
import { isStyxV2 } from "@/lib/pay-v2/switch";

/**
 * How it works, on the landing: three plain points beside the pool, animated
 * (Spizz's HowItWorks, styx-fe src/landing/HowItWorks.tsx), with our copy.
 *
 * His three points said more than the code does ("the chain does not identify
 * who is behind them", "post-quantum stealth"); the claims survey of
 * 2026-09-29 rewrote each one (B1, B3, B4). The older-note exchange had its
 * own admission under them, and the pool diagram a line saying the older note
 * is this deployment's, until 2026-10-02 (spizz/landing-tweaks); /app still
 * states it.
 */
export default function HomeHow() {
  const t = useT();
  const beta = isStyxV2();
  const L = beta ? "v2site.envelopes" : "landing";
  const points = [
    { n: "01", text: t(`${L}.how1`) },
    { n: "02", text: t(`${L}.how2`) },
    { n: "03", text: t(`${L}.how3`) },
  ];

  return (
    <section className="styx-landing-how" aria-labelledby="landing-how-title">
      <div className="styx-container">
        <div className="styx-landing-how-inner">
          {/* The title spans both columns, so the pool centres on the points. */}
          <h2 id="landing-how-title" className="styx-h2 styx-landing-how-title">
            <span className="styx-em">{t("landing.howTitle")}</span>
          </h2>
          <div className="styx-landing-how-copy">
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
          </div>
          <PoolDiagram envelopeBeta={beta} />
        </div>
      </div>
    </section>
  );
}
