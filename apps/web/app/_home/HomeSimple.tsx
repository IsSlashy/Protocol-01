"use client";

import { useCallback, useRef, useState } from "react";
import { useT } from "@/i18n";
import { WalletProvider } from "@/components/WalletProvider";
import PayApp from "@/components/pay/PayApp";
import { isStyxV2 } from "@/lib/pay-v2/switch";
import HomeHow from "./HomeHow";
import StyxScene from "../_styx/StyxScene";
import StyxVeil from "../_styx/StyxVeil";

/** The height of Spizz's bar (styx-fe, .site-header at 1440 x 900), whose box his veil covers as text. */
const SPIZZ_BAR = 73;

/**
 * / : the landing, in the language of the front end Spizz made for Styx
 * (styx-fe), 2026-09-29. Founder's brief: Spizz's front becomes the first page,
 * and its material makes the experience; our typography and part of our
 * identity stay.
 *
 * [2026-09-30] The first screen is now Spizz's composition almost one to one
 * (styx-fe, src/landing/Landing.tsx and Landing.css), by the founder's
 * decision after comparing the two: full bleed, his headline "Private
 * payments / on Solana" top left in the serif, one stepped window over the
 * scene, the line and two buttons ("Connect" to /app, "Read the docs" to
 * /docs) at the bottom right. What is not his: the line under the headline
 * stays ours (hero.desc3 and hero.desc4, which say what the proofs are and
 * what this deployment knows), every word is a dictionary key in both
 * locales, the colours are our paper and ink, and the opening motion is ours
 * (the veil's stepped reveal from master a6b7e0b9, kept by the founder's
 * decision). The scene's NTSC grain is no longer always on: it is the
 * note-state signal (app/_styx/scene/noteState.ts), on only while the app
 * below has a shield in flight or holds an unspent note.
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
 * landing.titleLine1 and landing.titleLine2, the line under it is hero.desc3
 * and hero.desc4 in one paragraph, #app holds PayApp and the devnet line, the
 * doors are a region named homeSimple.linksLabel with exactly those three
 * links, and there is no second navigation landmark on the page (the doors are
 * a region, not a <nav>). Spizz's own paragraph is not used as copy: it
 * promised more than the code does (claims survey, A1 to A5). His headline is
 * used since 2026-09-30: it names what the product is and claims nothing.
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
          {/* Spizz's two lines: the break is his, the space after it is only
              there so the heading's name reads as one sentence. */}
          <h1 className="styx-landing-title" data-veil-anchor="lines">
            {t("landing.titleLine1")}
            <br /> {t("landing.titleLine2")}
          </h1>
        </div>
        {/* Beside the stage, not in it, so a phone can let it follow the scene. */}
        <div className="styx-landing-aside" data-veil-anchor="lines">
          <p className="styx-landing-lede">
            {t(isStyxV2() ? "v2site.hero.desc3" : "hero.desc3")} {t(isStyxV2() ? "v2.hero.desc4" : "hero.desc4")}
          </p>
          <div className="styx-landing-actions">
            <a className="styx-btn" href="/app">
              {t("nav.connect")}
            </a>
            <a className="styx-btn-ghost" href="/docs">
              {t("hero.documentation")}
            </a>
          </div>
        </div>
        {/* The band under the fixed bar is covered as Spizz's bar box is: 73 px, his bar's height. */}
        <StyxVeil stageRef={stageRef} boat topBand={SPIZZ_BAR} reveal onDrawn={onVeil} />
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
            {t(isStyxV2() ? "v2site.home.devnetShort" : "homeSimple.devnetShort")}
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
