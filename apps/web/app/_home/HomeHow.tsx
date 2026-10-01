"use client";

import { useT } from "@/i18n";
import PoolDiagram from "../_styx/PoolDiagram";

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
  const points = [
    { n: "01", text: t("landing.how1") },
    { n: "02", text: t("landing.how2") },
    { n: "03", text: t("landing.how3") },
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
          <div className="styx-admission styx-landing-exchange">
            <p className="styx-admission-title">{t("landing.exchangeTag")}</p>
            <p className="styx-admission-body">{t("landing.exchange")}</p>
          </div>
        </div>
        <PoolDiagram />
      </div>
    </section>
  );
}
