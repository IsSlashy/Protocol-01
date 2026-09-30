"use client";

import { useCallback, useRef, useState } from "react";
import { useT } from "@/i18n";
import { WalletProvider } from "@/components/WalletProvider";
import PayApp from "@/components/pay/PayApp";
import SerifHeading from "./SerifHeading";
import HomeHow from "./HomeHow";
import StyxScene from "../_styx/StyxScene";
import StyxVeil from "../_styx/StyxVeil";

/**
 * / : the landing, in the language of the front end Spizz made for Styx
 * (styx-fe), 2026-09-29. Founder's brief: Spizz's front becomes the first page,
 * and its material makes the experience; our typography and part of our
 * identity stay.
 *
 * WHAT IS ON IT, top to bottom:
 *
 *   1. the scene: the ferryman on the river of light under the veil, which
 *      covers the headline and the line under it and clears around the boat.
 *      Before any script runs, the hero is paper with the text on it (the
 *      veil fully closed); once the veil is drawn it opens onto the scene.
 *   2. the devnet app itself, on the paper: the same <PayApp> /app frames, in
 *      the same <WalletProvider network="devnet"> (the prop is load-bearing:
 *      it picks the cluster and is signed into the key-derivation message),
 *      with the amber devnet line under it;
 *   3. how it works: three points and the pool diagram, with what the
 *      deployment knows said in amber, not left to the drawing;
 *   4. three doors out: docs, SDK, roadmap.
 *
 * WHAT IS PINNED (__tests__/pages/Homepage.test.tsx), and so kept: the h1 is
 * pay.page.h1 under pay.page.overline, the line under it is hero.desc3 and
 * hero.desc4 in one paragraph, #app holds PayApp and the devnet line, the
 * doors are a region named homeSimple.linksLabel with exactly those three
 * links, and there is no second navigation landmark on the page (the doors are
 * a region, not a <nav>). Spizz's own headline and paragraph are not used as
 * copy: they promised more than the code does (claims survey, A1 to A5).
 *
 * Every string is a dictionary key, both locales.
 */
export default function HomeSimple() {
  const t = useT();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [veiled, setVeiled] = useState(false);
  const onVeil = useCallback(() => setVeiled(true), []);

  return (
    <>
      <section className="styx-landing" data-veil={veiled ? "drawn" : "paper"}>
        <div ref={stageRef} className="styx-landing-stage">
          <StyxScene label={t("landing.sceneLabel")} />
          <div className="styx-landing-head" data-veil-anchor="lines">
            <p className="styx-overline">{t("pay.page.overline")}</p>
            <SerifHeading level={1}>{t("pay.page.h1")}</SerifHeading>
          </div>
        </div>
        <div className="styx-landing-aside" data-veil-anchor="lines">
          <p className="styx-landing-lede">
            {t("hero.desc3")} {t("hero.desc4")}
          </p>
          <div className="styx-btn-row">
            <a className="styx-btn" href="#app">
              {t("landing.openApp")}
            </a>
            <a className="styx-btn-ghost" href="/docs">
              {t("hero.documentation")}
            </a>
          </div>
        </div>
        <StyxVeil stageRef={stageRef} boat topBand={64} reveal onDrawn={onVeil} />
      </section>

      <section id="app" className="styx-landing-app" aria-labelledby="landing-app-title">
        <div className="styx-container">
          <div className="styx-landing-app-head">
            <p className="styx-eyebrow">
              <span>01</span>
              <span>{t("landing.appIndex")}</span>
            </p>
            <h2 id="landing-app-title" className="styx-h2">
              {t("landing.appTitle")}
            </h2>
          </div>
          {/* `styx-pay` is the skin that brings components/pay/* into the site's
              language (app/_styx/styx-pay.css). It follows its ground: here the
              paper page, so the app reads ink on paper. */}
          <div className="styx-pay">
            <WalletProvider network="devnet">
              <PayApp />
            </WalletProvider>
          </div>
          <p className="styx-app-hero-warn styx-landing-app-warn">
            <span className="styx-app-hero-warn-tag">{t("pay.page.devnetTag")}</span>
            {t("homeSimple.devnetShort")}
          </p>
        </div>
      </section>

      <HomeHow />

      <section className="styx-container styx-landing-doors" aria-label={t("homeSimple.linksLabel")}>
        <div className="styx-doors">
          <a className="styx-card-ink styx-door" href="/docs">
            <span className="styx-door-title">{t("nav.docs")}</span>
            <span className="styx-door-line">{t("homeSimple.docsLine")}</span>
          </a>
          <a className="styx-card-ink styx-door" href="/sdk-demo">
            <span className="styx-door-title">SDK</span>
            <span className="styx-door-line">{t("homeSimple.sdkLine")}</span>
          </a>
          <a className="styx-card-ink styx-door" href="/roadmap">
            <span className="styx-door-title">{t("nav.roadmap")}</span>
            <span className="styx-door-line">{t("homeSimple.roadmapLine")}</span>
          </a>
        </div>
      </section>
    </>
  );
}
