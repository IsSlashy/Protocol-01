import type { Metadata } from "next";
import StyxShell from "../../_styx/StyxShell";
import StyxScene from "../../_styx/StyxScene";
import StyxVeilEdge from "../../_styx/StyxVeilEdge";
import { WalletProvider } from "@/components/WalletProvider";
import PayApp from "@/components/pay/PayApp";
import { getServerT } from "@/i18n/server";
import { isStyxV2 } from "@/lib/pay-v2/switch";
import AppVeil from "./_frame/AppVeil";
import EnvelopeAmounts from "../../enveloppes/EnvelopeAmounts";
import ClassicPaymentLink from "./ClassicPaymentLink";
import WalletEntrance from "../../enveloppes/WalletEntrance";
import StyxWallet from "../../enveloppes/StyxWallet";
import PhantomWallet from "@/components/pay/v2/PhantomBalance";
import "./app.css";

/**
 * /app: the devnet money surface, in the Styx voice.
 *
 * WHAT THIS FILE IS. A frame. Every pixel of the actual app lives in
 * components/pay/* (PayApp and its panels). The redesign of 2026-09-30
 * restyles those files, and like every pass before it, it changes no
 * transaction, hook, effect, state machine or disabled condition: the
 * shield -> withdraw -> sweep -> subscription flow is the one proven on devnet
 * and its mechanics are frozen. In particular:
 *
 *   · `<WalletProvider network="devnet">` is copied across verbatim. The prop is
 *     load-bearing: it picks the cluster for RpcConnectionManager, and PayApp
 *     signs `solana:devnet` into the key-derivation message.
 *   · PayApp keeps its own `mx-auto w-full max-w-md md:max-w-2xl lg:max-w-5xl`, and the
 *     wrapper here carries a matching width. Measured earlier: inside a 448px
 *     box every two-column grid in the panels collapses and the content
 *     truncates ("Bitward...", "communicatio..."). The app therefore sits in a
 *     sheet of its own, the width of the container, not in a column of a
 *     section grid.
 *   · No `styx-sweep` on the app sheet. A hover streak crossing a live tab bar
 *     and a funded form is the wrong gesture.
 *
 * THE LOOK, 2026-09-30 (the redesign from the front end Spizz made for Styx).
 * The head of the page is paper, and the paper (the veil, ./_frame/AppVeil)
 * opens onto one window beside the headline: the ferryman on his river, the
 * landing's scene (StyxScene) in the window's own box, with the veil's
 * stepped edge around it and the whole boat inside it. The words, the two
 * admissions and the app sheet sit on the paper; below the sheet the cover
 * runs solid and fades into the paper of the rest of the page. "Before you
 * sign" is an ink band that the paper breaks into and out of along the
 * veil's cells. (It replaced a calm river fixed under the whole page, whose
 * window was mostly empty sky and whose gaps beside the sheet read as loose
 * fragments: review of 2026-09-30.)
 *
 * It must never slow the app. The prover runs in workers and in WebAssembly,
 * so the window runs the lightest budget that has the ferryman in it
 * (sceneSupport.ts, "window"): DPR 1.5 at most and 1 on a phone, the NTSC
 * grain at 20 frames a second on a desk and none on a phone or a lean device,
 * 30 frames a second otherwise, in a box a third of the screen wide. It holds
 * on its last frame while any tab of the app is busy (useSceneHold in PayApp),
 * while its box is scrolled out of view, while the browser tab is hidden, and
 * for good under prefers-reduced-motion. The veil is drawn once per layout and
 * never watches the app's DOM. Nothing else on the page moves.
 *
 * WHAT THE COPY MAY SAY, and why. The rebrand exists because the old page
 * overstated, so each line here is pinned to something a stranger can check.
 *
 *   · A stealth send names a one-time address as the payee, not a wallet:
 *     `SystemProgram.transfer({ toPubkey: stealth.address })`,
 *     packages/pay-core/src/worker/workerCore.ts:352. Scoped to the send on
 *     purpose: a pool withdrawal pays a per-note DERIVED payout address
 *     (PoolPanel.tsx:286-295), which is not the same object.
 *   · On a STEALTH SEND the sender is not hidden: the transfer carries
 *     `fromPubkey: sender`, every tx in the batch sets `tx.feePayer = sender`
 *     (workerCore.ts:352, 363), and this browser submits them itself
 *     (PayApp.tsx:151-172). No relayer stands in that leg.
 *   · ⚠️ THE POOL LEGS STOPPED WORKING THAT WAY ON 2026-08-21 AND THIS PAGE
 *     USED TO SAY OTHERWISE. A deposit no longer pre-funds the single-use
 *     signer from the wallet. The wallet signs ONE visible transfer to this
 *     deployment's collection address plus a 1% operator fee in the same
 *     transaction (lib/privacy/pool/ephemeralFunder.ts, the relayed branch),
 *     and the deployment's float funds the signer from a different address —
 *     so the transaction that touches the pool does not name the buyer. A
 *     deposit that cannot be relayed REFUSES; it never falls back silently.
 *     A withdrawal or a subscription may be paid entirely by the deployment,
 *     in which case the wallet is on no transaction at all, and the outcome
 *     reports `fundedBy` so the screen can say which happened.
 *   · The commitment linkage is CONDITIONAL as of 2026-08-25 and this page must
 *     stay conditional with it. On circuit 7, which this app tries first, the
 *     spend publishes no commitment at all and there is nothing to match against
 *     the deposit. A note circuit 7 cannot prove falls back to the C1 + C3 pair,
 *     which DOES republish it: devnet leaf 16, commitment 8901821612542787864,
 *     present in both transactions. What is unconditional is the fee payer, and
 *     P6 fails on it structurally and always will.
 *   · The proof system is hash-based: Poseidon and Merkle trees, no elliptic
 *     curves. The stealth address is hybrid X25519 + ML-KEM-768 (FIPS 203),
 *     keyed from the Ed25519 wallet. Transaction signatures are Ed25519 and
 *     stay classical, so the page never says "post-quantum payments".
 *   · The v1 trust point is on the page before anything is pressed
 *     (pay.page.trustTag, pay.page.trustBody, and limit 5). The default Shield
 *     click can hand the buyer an OLDER note from this deployment's stock (a
 *     contribution, PoolPanel), and the exchange does the same: this deployment
 *     derived that note, knows which one it handed out, and can spend it until
 *     the holder does. The result card said so after the fact
 *     (pay.pool.contributedNote); the entry screen did not, and that is the
 *     shape of every mistake recorded below.
 *
 * WHAT IT MAY NOT SAY: untraceable, anonymous, zero traces, audited, mainnet,
 * any user/volume/TVL number, any performance figure. Dropped from the old
 * hero for being uncheckable: "No indexer" (the RPC endpoint sees every query
 * and the P01 pairing flow polls /api/pair/:id on this origin) and the bare
 * "Hybrid PQ" chip, replaced by the literal primitive names.
 *
 * NO SCROLL REVEAL ON THIS PAGE, DELIBERATELY. `_styx/Reveal` renders
 * `data-revealed="false"`, and styx.css takes that to `opacity: 0` whenever
 * motion is welcome, so the content only appears once the client effect runs.
 * Measured on 2026-08-11 at 1440x945: with the four fact cards sitting 275px
 * into the viewport, all eight reveal targets were still `false` at
 * `opacity: 0`. This is the heaviest client route on the site, five wallet
 * adapters plus @solana/web3.js and the privacy stack, so hydration lands late,
 * and if a chunk never lands it does not land at all.
 *
 * Everything this page puts in a card or a step is a disclosure: not audited, no
 * mainnet, your wallet signs every transaction it sends and is named on a
 * stealth send, a deposit detours through this deployment, a withdrawal can
 * be paired with its deposit, and a note this deployment hands out is one it
 * can spend. Gating those on JavaScript while the hero renders from HTML would
 * mean the claims survive a bad load and the caveats do not, which is the exact
 * failure this rebrand exists to correct. The motion is therefore kept off the
 * words: the veil's one opening and the window's scene move, nothing else. Until the
 * veil is drawn the crossing is plain paper with every word on it, which is
 * also what a visitor without JavaScript keeps.
 *
 * THE OLD NAME ON THE PROMPT. `buildDerivationMessage()` still opens with
 * "Protocol 01 - Private Payment Keys" (lib/privacy/message.ts) and that string
 * IS the seed of every stealth spending, viewing and ML-KEM key. Rebranding it
 * would silently re-derive every user's keys and orphan their notes and
 * subscription vaults, so it is frozen for life. The page warns the reader
 * about it instead of pretending the prompt says Styx.
 */
/**
 * The serif, restated inline. styx.css resets headings with a zero-specificity
 * `:where()` since the /careers measurement of 2026-08-11, so the `.styx-h*`
 * classes win on their own and these are redundant duplicates rather than a
 * divergence: every value is read from the sheet's own tokens, so a change to
 * the tokens still reaches this page. app/explorer/page.tsx uses the same names.
 */
const SERIF_H1 = {
  fontFamily: "var(--styx-serif)",
  fontWeight: "var(--styx-serif-display)",
  letterSpacing: "-0.022em",
} as const;

const SERIF_H2 = {
  fontFamily: "var(--styx-serif)",
  fontWeight: "var(--styx-serif-title)",
  letterSpacing: "-0.01em",
} as const;

const SERIF_H3 = {
  fontFamily: "var(--styx-serif)",
  fontWeight: "var(--styx-serif-small)",
  letterSpacing: "-0.005em",
} as const;

const TITLE = "Devnet app · Styx Protocol";

const DESCRIPTION =
  "Shield, withdraw and subscribe on Solana devnet. Recipients stand behind one-time hybrid stealth addresses, X25519 with ML-KEM-768, whose keys are derived from your Ed25519 wallet key. Your wallet signs every transaction it sends, and a deposit is paid through this deployment rather than straight into the pool. This deployment derives the older note it can hand you, so it knows which one is yours and can spend it until you do. Not audited, and there is no mainnet deployment.";

/* A link preview is shorter than a meta description and gets read on its own,
   so it leads with the two disclosures rather than the primitives. */
/* ⚠️ THIS SAID "Depositing names your address" UNTIL 2026-08-22, six lines
   below a DESCRIPTION that already said the opposite and said it correctly.
   A link preview is the one string that TRAVELS: it is read by people who
   never open the page, so a falsehood here outlives every correction made
   inside the app. The relayed deposit landed on 2026-08-21 and this was
   missed because the audit that day walked the rendered screens, and a meta
   tag renders nowhere. */
const SOCIAL_DESCRIPTION =
  "The devnet money surface: shield, withdraw, subscribe. Your wallet signs one public payment to this deployment, which funds the key that touches the pool; a spend can still be paired with the deposit it spends. Not audited. No mainnet deployment.";

/**
 * WHY openGraph, twitter AND keywords ARE ALL RESTATED HERE.
 *
 * Next.js resolves metadata by segment and a child inherits every field it does
 * not set itself. app/layout.tsx still carries the retired brand: og:title and
 * twitter:title "PROTOCOL-01", both descriptions reading "The ultimate
 * privacy-first protocol for secure transactions and anonymous interactions",
 * and a keywords list containing "anonymous", "protocol 01" and "p01"
 * (app/layout.tsx:43-80). Setting only `title` and `description` left this route
 * serving that sentence verbatim to every crawler and chat unfurl, so the page
 * body said the sender is not hidden while its own link preview promised
 * anonymity. app/layout.tsx is outside this port, which is why the correction is
 * stated per route, exactly as app/docs/layout.tsx and app/explorer/layout.tsx
 * already do.
 *
 * openGraph and twitter are replaced whole rather than merged field by field, so
 * leaving `images` out here also keeps the old /01-miku.png asset from following
 * this route into a preview. Picking a replacement image is a layout-level asset
 * decision and stays upstream; the twitter card is therefore `summary`, which
 * does not require one, instead of the inherited `summary_large_image`.
 *
 * The keywords describe what a reader will actually find: devnet, a shielded
 * pool, the two named primitives. Nothing in the frozen-literal set is touched,
 * these are search terms, not seeds.
 */
export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  keywords: [
    "styx protocol",
    "solana devnet",
    "shielded pool",
    "stealth addresses",
    "X25519",
    "ML-KEM-768",
    "STARK proofs",
    "poseidon",
  ],
  openGraph: {
    title: TITLE,
    description: SOCIAL_DESCRIPTION,
    type: "website",
    locale: "en_US",
  },
  twitter: {
    card: "summary",
    title: TITLE,
    description: SOCIAL_DESCRIPTION,
  },
};

/** The five limits of "Before you sign", each with its three keyed rows. */
const LIMITS = [1, 2, 3, 4, 5] as const;

/**
 * ⚠️ SERVER-SIDE TRANSLATION, AND THE REASON IT IS NOT `useT()`.
 *
 * Every sentence below moved into `pay.page.*` on 2026-09-09, because the site
 * serves French by country and this page was hardcoded English. It reads the
 * dictionary through `getServerT()` rather than the client hook, because the
 * header of this file already ruled on the question: the disclosures on this
 * page must render from HTML. This is the heaviest client route on the site,
 * and a caveat that needs hydration is a caveat that can fail to appear while
 * the claims around it do not.
 *
 * The cost is that `cookies()` makes this route dynamic. That is one route, and
 * one that renders a wallet-connected app nobody can usefully cache. See
 * i18n/server.ts for the full trade, including where the server and the client
 * can disagree (local development, where no country cookie exists).
 *
 * `metadata` below stays English: it is generated at build time, and localising
 * it means `generateMetadata` with the same cookie read. Worth doing, not done
 * here — a share card in the wrong language is a smaller defect than a caveat
 * that does not render, and this pass is spending its risk on the second one.
 */
export default async function PayPage({ searchParams }: { searchParams?: Promise<{ wallet?: string }> } = {}) {
  const t = await getServerT();
  /* v2 switch (founder 2026-10-04): ON, /app is the app alone (the header, the devnet line, the sheet with its
     badges); the trust point, the facts, the prose, the limits and the close are not rendered. OFF, today's page
     exactly, so every section below that reads P renders with pay.page.*. */
  const v2 = isStyxV2();
  const method = (await searchParams)?.wallet;
  if (v2 && (method === "styx" || method === "phantom" || method === "classic" || method === "words-classic")) {
    return <StyxShell>
      <section className="styx-container-narrow styx-hero space-y-5">
        <p className="styx-overline">Solana devnet</p>
        <h1 className="styx-h2">{t("v2site.envelopes.walletTitle")}</h1>
        <div className="styx-pay">
          {method === "styx" || method === "words-classic" ? <StyxWallet previous={method === "words-classic"} /> :
            <WalletProvider network="devnet" sealedReads={method === "phantom"}>{method === "phantom" ? <PhantomWallet /> : <PayApp />}</WalletProvider>}
        </div>
        {(method === "phantom" || method === "styx") &&
          <a className="styx-link" href={method === "styx" ? "/app?wallet=words-classic" : "/app?wallet=classic"}>{t("v2site.envelopes.previous")}</a>}
      </section>
    </StyxShell>;
  }
  if (v2) {
    return (
      <StyxShell>
        <ClassicPaymentLink />
        <section className="styx-container-narrow styx-hero space-y-5">
          <p className="styx-overline">Solana devnet</p>
          <h1 className="styx-h2">{t("v2site.hero.beta")}</h1>
          <WalletEntrance />
          <EnvelopeAmounts />
          <div className="styx-btn-row">
            <a className="styx-btn" href="/enveloppes">{t("v2site.hero.currentApp")}</a>
          </div>
        </section>
      </StyxShell>
    );
  }
  const P = "pay.page";

  /* The keyed rows of each limit. Limit 2 carries the devnet pair itself, which
     is data rather than copy and so is not in the dictionary. */
  const rows = (n: (typeof LIMITS)[number]): [string, string][] =>
    n === 2 && P === "pay.page"
      ? [
          ["cluster", "devnet"],
          ["leaf", "16"],
          ["commitment", "8901821612542787864"],
          [t("pay.page.limit2Row3Key"), t("pay.page.limit2Row3Value")],
        ]
      : [1, 2, 3].map((r) => [
          t(`${P}.limit${n}Row${r}Key`),
          t(`${P}.limit${n}Row${r}Value`),
        ]);

  return (
    <StyxShell overlay className="styx-app-page">
      {/* ── The crossing: the window under the veil, the words, the app ──── */}
      {/* THIS ROUTE IS A TOOL, AND THE PAGE IS SHAPED LIKE ONE.
          Measured 2026-09-09: /app was 1 152 words over 5 490 px and the app
          itself started 1 492 px down, under a full-height hero, a four-card
          facts strip and two paragraphs about key derivation. What is above the
          app now is what decides whether to touch it at all: where you are,
          what it does, that it is devnet, and whose note you may be handed.
          Everything else is below the sheet, in the same words. */}
      <section className="styx-app-zone" data-veil="paper">
        <AppVeil />

        <div className="styx-container styx-app-head">
          <div className="styx-app-words">
            <p className="styx-overline" data-app-veil="lines">
              {t(v2 ? "v2site.hero.classic" : "pay.page.overline")}
            </p>
            <h1 className="styx-h1" style={SERIF_H1} data-app-veil="lines">
              {t(v2 ? "v2.page.h1" : "pay.page.h1")}
            </h1>

            {/* The two admissions a visitor meets before the tool: that this is
                devnet, and the v1 trust point. Amber, one rule each, rendered
                from HTML like everything else on this page. */}
            <div className="styx-app-admissions">
              {v2 && <a className="styx-link" href="/enveloppes">{t("v2site.hero.currentApp")}</a>}
              <p className="styx-app-hero-warn" data-app-veil="block">
                <span className="styx-app-hero-warn-tag">{t("pay.page.devnetTag")}</span>
                {t(v2 ? "v2site.app.devnetBody" : "pay.page.devnetBody")}
              </p>
              {!v2 && (
                <p className="styx-app-hero-warn" data-app-veil="block">
                  <span className="styx-app-hero-warn-tag">{t(`${P}.trustTag`)}</span>
                  {t(`${P}.trustBody`)}
                </p>
              )}
            </div>
          </div>

          {/* The window: the ferryman on his river, kept open by the veil. The
              scene fills exactly this box; its poster is in the HTML, so the
              first paint is the still, and the live scene holds whenever the
              app is busy. Decorative. */}
          <div className="styx-app-window" data-app-veil="clear" aria-hidden="true">
            <StyxScene label={t("landing.sceneLabel")} kind="window" />
          </div>
        </div>

        {/* The app, first. id="app" is what the header's Try Now, the close
            section and every inbound #app link mean. The panel head's chips and
            note are moved verbatim; every sentence
            __tests__/pages/PayAppCopy.test.tsx pins is in the dictionary. */}
        <div id="app" className="styx-app-band">
          <div className="styx-container">
            <div className="styx-app-sheet" data-app-veil="block">
              <div className="styx-app-sheet-head styx-ink">
                <p className="styx-app-sheet-eyebrow">
                  <span aria-hidden="true">01</span>
                  <span>{t("pay.page.panelOverline")}</span>
                </p>
                <div className="styx-app-chips">
                  <span className="styx-chip">
                    <span className="styx-dot" aria-hidden="true" />
                    {t("pay.page.chipDevnet")}
                  </span>
                  <span className="styx-chip">{t("pay.page.chipNotAudited")}</span>
                  <span className="styx-chip">{t("pay.page.chipNoMainnet")}</span>
                </div>
                {/* ⚠️ FOLDED, NOT REMOVED, AND THE SUMMARY IS THE HONEST HALF.
                    The sentence about who signs what stays whole, one click
                    behind a summary that names what it is about. The banner
                    states what the wallet unconditionally does (one public
                    signature to this deployment) and never who paid for a given
                    operation: each screen states that for itself, because only
                    the screen knows. PayAppCopy.test.tsx pins the sentence in
                    the dictionary, not its expansion. */}
                <details className="styx-panel-note styx-app-sheet-note">
                  <summary>{t("pay.page.panelNoteSummary")}</summary>
                  <p className="styx-note">{t("pay.page.panelNote")}</p>
                </details>
              </div>
              <div className="styx-app-sheet-body">
                {/* Width is load-bearing; PayApp carries the matching classes.
                    `styx-pay` is the scope of the skin that brings components/pay/*
                    into the site's language (app/_styx/styx-pay.css, and
                    components/pay/styx-app.css for the app's own pieces). */}
                <div className="styx-pay mx-auto w-full max-w-md md:max-w-2xl lg:max-w-5xl">
                  <WalletProvider network="devnet">
                    <PayApp />
                  </WalletProvider>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Where the cover stops breaking up and runs solid into the page. */}
        <div className="styx-app-floor" data-app-veil="floor" aria-hidden="true" />
      </section>

      {/* v2 switch on (founder 2026-10-04): /app is the app alone. The header, the devnet line and the sheet's
          badges stay ("not audited" among them); the facts strip, the prose, the limits and the close go. Off, all
          four stay as they are. */}
      {!v2 && (
      <>
      {/* ── What it runs on ─────────────────────────────────────────────── */}
      <section className="styx-app-facts" aria-label={t("pay.page.factsLabel")}>
        <div className="styx-container">
          <ul className="styx-app-stats">
            <li className="styx-app-stat">
              <p className="styx-app-stat-label">{t("pay.page.factProofLabel")}</p>
              <p className="styx-app-stat-value">{t("pay.page.factProofValue")}</p>
              <p className="styx-app-stat-note">{t("pay.page.factProofNote")}</p>
            </li>
            <li className="styx-app-stat">
              <p className="styx-app-stat-label">{t("pay.page.factStealthLabel")}</p>
              <p className="styx-app-stat-value">X25519 + ML-KEM-768</p>
              <p className="styx-app-stat-note">{t("pay.page.factStealthNote")}</p>
            </li>
            <li className="styx-app-stat">
              <p className="styx-app-stat-label">{t("pay.page.factSigLabel")}</p>
              <p className="styx-app-stat-value">Ed25519</p>
              <p className="styx-app-stat-note">{t("pay.page.factSigNote")}</p>
            </li>
            <li className="styx-app-stat">
              <p className="styx-app-stat-label">{t("pay.page.factStatusLabel")}</p>
              <p className="styx-app-stat-value">{t("pay.page.factStatusValue")}</p>
              <p className="styx-app-stat-note">{t("pay.page.factStatusNote")}</p>
            </li>
          </ul>
        </div>
      </section>

      {/* ── 01 · How it works ──────────────────────────────────────────── */}
      {/* The prose half of what used to be one section with the app panel. It
          keeps id="how"; id="app" belongs to the app band above. */}
      <section id="how" className="styx-section styx-app-how">
        <div className="styx-container styx-section-grid">
          <div className="styx-section-label">
            <span className="styx-numeral" aria-hidden="true">
              01
            </span>
            <p className="styx-index">{t("pay.page.howIndex")}</p>
            <h2 className="styx-h2" style={SERIF_H2}>
              {t("pay.page.howTitle")}
            </h2>
          </div>
          <div className="styx-prose">
            <p className="styx-app-how-lead">
              {t("pay.page.howStealthLead")}
              <em className="styx-em">{t("pay.page.howStealthEm")}</em>
              {t("pay.page.howStealthTail")}
              <strong>{t("pay.page.howKeys")}</strong>
            </p>
            <p>{t("pay.page.howBody")}</p>
            <p>
              <strong>{t("pay.page.howPromptLead")}</strong>
              {t("pay.page.howPromptBody")}
            </p>
            <div className="styx-btn-row styx-app-how-links">
              <a className="styx-btn-ghost" href="#limits">
                {t("pay.page.ctaLimits")}
              </a>
              <a className="styx-btn-ghost" href="/docs">
                {t("pay.page.ctaDocs")}
              </a>
            </div>
          </div>
        </div>
      </section>

      {/* ── 02 · Before you sign, on ink ───────────────────────────────── */}
      {/* The admissions, set apart on ink the way a notice is, with the paper
          breaking into the ink and back along the veil's cells. */}
      <StyxVeilEdge into="ink" solid={2} ragged={3} seed={4} />
      <section id="limits" className="styx-band styx-ink styx-app-limits">
        <div className="styx-container styx-section-grid">
          <div className="styx-section-label">
            <span className="styx-numeral" aria-hidden="true">
              02
            </span>
            <p className="styx-index">{t("pay.page.limitsIndex")}</p>
            <h2 className="styx-h2" style={SERIF_H2}>
              {t(`${P}.limitsTitle`)}
            </h2>
          </div>
          <div>
            <div className="styx-prose">
              <p>{t(`${P}.limitsLede`)}</p>
            </div>

            <ol className="styx-app-limit-list">
              {LIMITS.map((n) => (
                <li key={n} className="styx-app-limit">
                  <span className="styx-app-limit-n" aria-hidden="true">
                    {String(n).padStart(2, "0")}
                  </span>
                  <div className="styx-app-limit-text">
                    <h3 className="styx-h3" style={SERIF_H3}>
                      {t(`${P}.limit${n}Title`)}
                    </h3>
                    <p className="styx-app-limit-body">{t(`${P}.limit${n}Body`)}</p>
                    <div className="styx-app-limit-rows">
                      {rows(n).map(([key, value], i) => (
                        <div key={`${n}-${i}`} className="styx-row">
                          <span className="styx-row-key">{key}</span>
                          <span className="styx-row-leader" />
                          <span className="styx-row-value">{value}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                </li>
              ))}
            </ol>
          </div>
        </div>
      </section>
      <StyxVeilEdge into="paper" solid={2} ragged={3} seed={9} />

      {/* ── Close ──────────────────────────────────────────────────────── */}
      <section className="styx-band styx-app-close">
        <div className="styx-container">
          <p className="styx-overline">{t("pay.page.closeOverline")}</p>
          <h2 className="styx-h2" style={SERIF_H2}>
            {t("pay.page.closeTitle")}
          </h2>
          <p className="styx-lede styx-app-close-body">{t("pay.page.closeBody")}</p>
          <div className="styx-btn-row styx-app-close-links">
            <a className="styx-btn-ghost" href="/docs">
              {t("pay.page.closeDocs")}
            </a>
            <a className="styx-btn" href="#app">
              {t("pay.page.closeBack")}
            </a>
          </div>
          <p className="styx-note styx-app-close-note">
            <span className="styx-check" aria-hidden="true">
              &#10003;
            </span>
            {t("pay.page.closeNote")}
          </p>
        </div>
      </section>
      </>
      )}
    </StyxShell>
  );
}
