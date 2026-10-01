"use client";

import type { CSSProperties, ReactElement, ReactNode } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { ChevronLeft, ChevronRight, Layers, Lock, Shield, Smartphone, Trophy } from "lucide-react";
import StyxShell from "../../_styx/StyxShell";
import StyxScene from "../../_styx/StyxScene";
import StyxVeil from "../../_styx/StyxVeil";
import { WHOLE_COVER } from "../../_styx/veil/veil";
import "./pitch.css";

/* ---------------------------------------------------------------------------
   The pitch deck, in the veil's language (2026-09-30).

   Presentation: the deck is still ten slides driven by the keyboard, with the
   same key map, the same clamped index, the same framer-motion transition and
   the same fullscreen toggle. `chrome={false}` is deliberate: the deck is a
   fixed 100vh screen. The title slide is the landing's first screen: the
   ferryman on the river of light (StyxScene) under the stepped paper veil
   (StyxVeil), the words on the veil's cells; the other nine are paper, with
   the landing's mono eyebrows, square marks and ink panels. The position in
   the deck is a row of the veil's squares.

   The copy is where the real work is. Before 2026-08-11 this deck printed an
   audit that did not exist and a security level of 124 bits that measurement contradicts;
   neither is back. Every claim is the README's (README.md at 869de581) unless
   another source is named beside it:

     · THE WEB PATH IS THE OLDER-NOTE EXCHANGE. You pay this deployment in
       public (1 SOL, a 0.3% protocol fee and a 1% operator fee); it funds a
       one-time key that deposits a new note and hands you an OLDER note from
       its stock. That note was derived from the operator's seed: the
       deployment knows which note it gave you and can spend it until you do.
     · A WEB WITHDRAWAL OR SUBSCRIPTION RUNS ON CIRCUIT 7, which publishes a
       nullifier and no commitment. Circuits 1 and 3 are the older pair of the
       paused mobile app and extension, which the web app refuses. A deposit
       carries circuit 6, merkle_update.
     · ONLY THE 1 SOL POOL TAKES DEPOSITS. Pools exist for 0.1 to 1000 SOL
       and for USDC; they are closed to deposits.
     · FOUR PROGRAMS: p01_stark_verifier, zk_shielded, p01_registry and
       p01_relayer (deployed, no node operates it since 2026-08-28), all
       executable on devnet when read with getMultipleAccounts at slot
       505,697,136 on 2026-09-29. The subscription program was deleted and
       closed on 2026-09-23; the WOTS+ vault was closed on 2026-09-13
       (docs/HISTORY.md).
     · THE MOBILE APP AND THE EXTENSION ARE PAUSED: their released builds make
       proofs the current verifier rejects.
     · THE AUDIT: an internal, AI-assisted audit, 79 confirmed findings, 1 of
       them critical; no external audit. v1 will not go to mainnet.
     · MATURITY IS NOT ENFORCED ON CHAIN (unshield_denominated_stark_v3.rs:
       "Maturity is a UX/SDK concern in V3"), and the client pins min_epoch to
       0 on every path (denominatedPool.ts, UNSHIELD_MIN_EPOCH = 0n).
   --------------------------------------------------------------------------- */

const POOL_PROGRAM_ID = "GbVM5yvetrSD194Hnn1BXnR56F8ZWNKnij7DoVP9j27c";
const REPO_URL = "https://github.com/IsSlashy/Protocol-01";
const EXPLORER_URL = `https://explorer.solana.com/address/${POOL_PROGRAM_ID}?cluster=devnet`;
const X_FOUNDER = "https://x.com/Slashy_fx";
const X_PROJECT = "https://x.com/Styx_PQ";
const DEV3PACK_URL = "https://hack.dev3pack.xyz";

/* `styx-step` ships 2rem of vertical padding and `styx-h3` a 0.7rem heel, which
   is rhythm for a page that scrolls. A slide has one viewport and no scroll, so
   the step lists in this deck tighten both. Measured on 2026-08-11 at
   1280x720, the projector case: longer steps clipped silently, because the deck
   has no scroll by design. If you lengthen a step body here, re-measure at
   720p before you commit it. */
const STEP_TIGHT: CSSProperties = { paddingBlock: "0.85rem" };
const STEP_HEAD: CSSProperties = { marginBottom: "0.3rem" };

// ----------------------------------------------------------------------------
// Slide content
// ----------------------------------------------------------------------------

const SLIDES: Array<() => ReactElement> = [
  Slide1Title,
  Slide2Problem,
  Slide3Stack,
  Slide4Notes,
  Slide5Subscriptions,
  Slide6Quantum,
  Slide7Hardening,
  Slide8Mobile,
  Slide9LiveDemo,
  Slide10Closing,
];

// ----------------------------------------------------------------------------
// Page
// ----------------------------------------------------------------------------

export default function PitchDeck() {
  const [idx, setIdx] = useState(0);
  const total = SLIDES.length;

  const next = useCallback(() => setIdx((i) => Math.min(i + 1, total - 1)), [total]);
  const prev = useCallback(() => setIdx((i) => Math.max(i - 1, 0)), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowRight" || e.key === " " || e.key === "PageDown") {
        e.preventDefault();
        next();
      } else if (e.key === "ArrowLeft" || e.key === "PageUp") {
        e.preventDefault();
        prev();
      } else if (e.key.toLowerCase() === "f") {
        if (!document.fullscreenElement) document.documentElement.requestFullscreen();
        else document.exitFullscreen();
      } else if (e.key === "Home") {
        setIdx(0);
      } else if (e.key === "End") {
        setIdx(total - 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [next, prev, total]);

  const Slide = SLIDES[idx];

  return (
    <StyxShell chrome={false}>
      <div className="cx-deck">
        {/* Slide */}
        <AnimatePresence mode="wait">
          <motion.div
            key={idx}
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -12 }}
            transition={{ duration: 0.35, ease: "easeOut" }}
            className="cx-deck-slide"
          >
            <Slide />
          </motion.div>
        </AnimatePresence>

        {/* Controls: the label, the veil's squares for the position, the arrows.
            On a phone the label is the short one, on one line (it wrapped and
            was cut to "PROTOCOL // ...CH" at 390 px). */}
        <div className="cx-deck-controls">
          <div className="cx-deck-label">
            <span className="styx-overline cx-deck-label-long">Styx Protocol // Pitch</span>
            <span className="styx-overline cx-deck-label-short">Styx // Pitch</span>
            <span className="styx-overline cx-deck-keys">F = FULLSCREEN · ←/→ NAV</span>
          </div>
          <div className="cx-deck-nav">
            <button
              onClick={prev}
              disabled={idx === 0}
              className="styx-btn-ghost cx-deck-arrow"
              aria-label="Previous slide"
            >
              <ChevronLeft size={14} />
            </button>
            <ol
              className="styx-cells cx-deck-cells"
              aria-hidden="true"
              style={{ "--cells": total, "--cells-narrow": total } as CSSProperties}
            >
              {SLIDES.map((_, i) => (
                <li key={i} data-state={i < idx ? "done" : i === idx ? "now" : undefined} />
              ))}
            </ol>
            <span className="styx-mono cx-deck-count">
              <span className="cx-deck-count-now">{String(idx + 1).padStart(2, "0")}</span> /{" "}
              {String(total).padStart(2, "0")}
            </span>
            <button
              onClick={next}
              disabled={idx === total - 1}
              className="styx-btn-ghost cx-deck-arrow"
              aria-label="Next slide"
            >
              <ChevronRight size={14} />
            </button>
          </div>
        </div>
      </div>
    </StyxShell>
  );
}

// ----------------------------------------------------------------------------
// Reusable atoms: the Styx vocabulary, not a local palette
// ----------------------------------------------------------------------------

/** The chapter mark: the landing's mono eyebrow over a serif title. */
function SlideHead({ numeral, index, title }: { numeral: string; index: string; title: ReactNode }) {
  return (
    <div className="cx-deck-head">
      <p className="styx-eyebrow">
        <span>{numeral}</span>
        <span>{index}</span>
      </p>
      <h2 className="styx-h2">{title}</h2>
    </div>
  );
}

function ChipRow({ items, center = false, style }: { items: string[]; center?: boolean; style?: CSSProperties }) {
  return (
    <div
      className="styx-btn-row"
      style={{ alignItems: "center", gap: "0.5rem", justifyContent: center ? "center" : undefined, ...style }}
    >
      {items.map((it) => (
        <span className="styx-chip" key={it}>
          {it}
        </span>
      ))}
    </div>
  );
}

// ----------------------------------------------------------------------------
// Slides
// ----------------------------------------------------------------------------

/**
 * The title: the landing's first screen. The ferryman on the river under the
 * veil, which covers the head and the admission and clears around the boat.
 * Until the veil is drawn the slide is paper with the words on it.
 */
/** The screens where the title stacks around a band of scene instead (pitch.css). */
const STACKED = "(max-width: 1139px), (max-aspect-ratio: 29/20)";

function Slide1Title() {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const sceneRef = useRef<HTMLDivElement | null>(null);
  const [veiled, setVeiled] = useState(false);
  const onVeil = useCallback(() => setVeiled(true), []);
  // Stacked, the band is a window: the paper covers the slide but for it, and
  // opens inside it in steps around a core and the boat. Known once the screen
  // is (the core is not rendered at all otherwise: a hidden box would still be
  // measured, at the corner, as a clearing).
  const [stacked, setStacked] = useState(false);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query: MediaQueryList | undefined = window.matchMedia(STACKED);
    if (!query) return;
    const update = () => setStacked(query.matches === true);
    update();
    query.addEventListener?.("change", update);
    return () => query.removeEventListener?.("change", update);
  }, []);

  return (
    <div className="cx-deck-title" data-veil={veiled ? "drawn" : "paper"}>
      <div ref={stageRef} className="cx-deck-title-stage">
        {/* The whole slide on a wide screen; on a phone or a square screen, the
            band between the words and the admission, so the boat is sized to
            the room it has and stays whole in its window (pitch.css). */}
        <div ref={sceneRef} className="cx-deck-title-scene">
          <StyxScene label="A hooded ferryman poles a boat across a river of light." />
          {stacked ? <div className="cx-deck-title-core" data-veil-clear="" aria-hidden="true" /> : null}
        </div>
        {/* Two blocks of cover, not one: the name is wide and stands above the
            ferryman, the lead is narrow and stands left of him, so neither
            block's box reaches into the boat's clearing (pitch.css). */}
        <div className="cx-deck-title-head">
          <div className="cx-deck-title-name" data-veil-anchor="block">
            <p className="styx-overline">Private payments on Solana &middot; Devnet &middot; Formerly Protocol 01</p>
            <h1 className="styx-h1 cx-deck-h1">
              <span className="styx-gleam-strong">Styx</span> Protocol
            </h1>
          </div>
          <div className="cx-deck-title-lead" data-veil-anchor="block">
            <p className="cx-deck-lede">
              A solo build since January 2026. A shielded pool on Solana, proofs made of hashes alone,
              and one-time addresses sealed with hybrid X25519 + ML-KEM-768 key encapsulation, keyed
              from an Ed25519 wallet. <strong>It runs on devnet.</strong>
            </p>
            <ChipRow items={["Devnet", "No external audit", "No mainnet"]} style={{ marginTop: "1.1rem" }} />
          </div>
        </div>
        <div className="cx-deck-title-aside" data-veil-anchor="block">
          <div className="styx-admission cx-deck-admission">
            <p className="styx-admission-title">Read this before the other nine</p>
            <p className="styx-admission-body">
              Styx runs on Solana devnet, with test SOL. It has had an internal, AI-assisted audit
              and no external one, and v1 will not go to mainnet. You pay this deployment in public;
              the note you later spend is an older one, so a chain reader cannot match the spend to
              your payment by its fingerprint. The deployment knows which note it gave you, and on a
              quiet pool the timing can pair them. Every slide after this one is written to that
              standard: nothing here that a stranger cannot check.
            </p>
          </div>
          <p className="styx-mono cx-deck-trophy">
            <Trophy size={14} aria-hidden="true" className="cx-icon" />
            <span>
              Second on the Dev3pack Solana track, leaderboard snapshot of 11 May 2026 (
              <a className="styx-link" href={DEV3PACK_URL} target="_blank" rel="noopener noreferrer">
                hack.dev3pack.xyz
              </a>
              ).
            </span>
          </p>
        </div>
      </div>
      <StyxVeil
        stageRef={stageRef}
        sceneRef={sceneRef}
        withinRef={stacked ? sceneRef : undefined}
        base={stacked ? WHOLE_COVER : 0}
        boat
        reveal
        onDrawn={onVeil}
      />
    </div>
  );
}

function Slide2Problem() {
  const lines = [
    { label: "Sender address", note: "Every wallet you have ever paid stays readable, by anyone, permanently." },
    { label: "Amount", note: "In plain view in the instruction, and correlatable across chains." },
    { label: "Subscription cadence", note: "A recurring charge publishes the day it starts and the day it stops." },
    { label: "Recipient", note: "An address anyone can watch, cluster and label at their leisure." },
  ];
  return (
    <div className="styx-container styx-section-grid cx-deck-page">
      <SlideHead numeral="01" index="The problem" title="A public ledger is a public record." />
      <div>
        <ul className="cx-list cx-deck-rows">
          {lines.map((l) => (
            <li key={l.label}>
              <span className="cx-deck-row-label">{l.label}</span>
              <span className="cx-deck-row-note">{l.note}</span>
            </li>
          ))}
        </ul>
        <p className="styx-note" style={{ marginTop: "1.5rem" }}>
          None of this requires an attacker. It only requires a reader. And any proof system built on
          elliptic curves inherits whatever Shor&apos;s algorithm eventually does to curves.
        </p>
      </div>
    </div>
  );
}

function Slide3Stack() {
  const layers = [
    {
      title: "Application",
      icon: <Smartphone size={15} />,
      items: ["web (Next.js 16)", "mobile (Expo), paused", "extension (Chrome MV3), paused"],
    },
    {
      title: "SDKs",
      icon: <Layers size={15} />,
      items: ["stark-prover", "specter-sdk", "merchant-sdk", "p01-js"],
    },
    {
      title: "Cryptography",
      icon: <Lock size={15} />,
      items: ["Winterfell STARK", "Poseidon over Goldilocks", "X25519 + ML-KEM-768", "Ed25519 signatures, classical"],
    },
    {
      title: "Solana programs",
      icon: <Shield size={15} />,
      items: ["p01_stark_verifier", "zk_shielded", "p01_registry", "p01_relayer, not operated"],
    },
  ];
  return (
    <div className="styx-container cx-deck-page">
      <SlideHead numeral="02" index="The stack" title="Four layers, one standard." />
      <div className="styx-table-wrap" style={{ marginTop: "1.75rem" }}>
        <table className="styx-table">
          <thead>
            <tr>
              <th>Layer</th>
              <th>Components</th>
            </tr>
          </thead>
          <tbody>
            {layers.map((l) => (
              <tr key={l.title}>
                <td>
                  <span className="cx-deck-layer">
                    <span aria-hidden="true" className="cx-deck-layer-icon">
                      {l.icon}
                    </span>
                    {l.title}
                  </span>
                </td>
                <td>
                  <ChipRow items={l.items} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="styx-note" style={{ marginTop: "1.1rem" }}>
        Four programs, all executable on devnet when read with getMultipleAccounts at slot 505,697,136
        on 2026-09-29. Their ids are in the README&apos;s Architecture table; the pool&apos;s is on{" "}
        <a className="styx-link" href="/explorer">
          /explorer
        </a>
        , cluster devnet.
      </p>
    </div>
  );
}

function Slide4Notes() {
  return (
    <div className="styx-container cx-deck-page cx-deck-split">
      <div>
        <SlideHead numeral="03" index="Shielded notes" title="1 SOL notes, and the admissions." />
        <div className="styx-prose" style={{ marginTop: "1.35rem" }}>
          <p>
            Every note in the pool is worth 1 SOL, so inside the pool the amount you move adds no
            signal of its own. Only the 1 SOL pool takes deposits; the other pools are closed to them.
          </p>
          <p>
            <strong>
              From this web app, the note you spend is an older one this deployment hands you, and it
              is withdrawn on circuit 7, which publishes no commitment: on chain, only the
              note&apos;s 63-bit blinding (docs/SECURITY-LEVELS.md) and the clock stand between
              the withdrawal and its deposit.
            </strong>{" "}
            The deployment derived that note and knows which one it gave you. The phone still
            republishes the commitment the deposit inserted into the tree, and so does any note
            deposited before the blinding was randomised: those withdrawals can be paired with their
            deposit by anyone.
          </p>
        </div>
        <ChipRow
          items={["1 SOL · open to deposits", "0.1 to 1000 SOL · closed", "USDC · closed"]}
          style={{ marginTop: "1.25rem" }}
        />
      </div>
      <div className="styx-code-panel">
        <div className="styx-code-head">
          <span>zk_shielded</span>
          <span>What the chain holds</span>
        </div>
        <div className="cx-deck-panel-body">
          <div className="styx-row">
            <span className="styx-row-key">Hash</span>
            <span className="styx-row-leader" />
            <span className="styx-row-value">Poseidon over Goldilocks</span>
          </div>
          <div className="styx-row">
            <span className="styx-row-key">Tree</span>
            <span className="styx-row-leader" />
            <span className="styx-row-value">depth 15, 32,768 leaves</span>
          </div>
          <div className="styx-row">
            <span className="styx-row-key">Proof</span>
            <span className="styx-row-leader" />
            <span className="styx-row-value">STARK, circuit 7 on the web</span>
          </div>
          <div className="styx-row">
            <span className="styx-row-key">Verifier</span>
            <span className="styx-row-leader" />
            <span className="styx-row-value">on-chain, p01_stark_verifier</span>
          </div>
          <div className="styx-row">
            <span className="styx-row-key">Pools</span>
            <span className="styx-row-leader" />
            <span className="styx-row-value">
              <a className="styx-link" href={EXPLORER_URL} target="_blank" rel="noopener noreferrer">
                read the ids
              </a>
            </span>
          </div>
          <p className="styx-note" style={{ marginTop: "1rem" }}>
            Circuit 7 is the web withdrawal and subscription; circuits 1 and 3 are the older pair of the
            paused phone app, which the web app refuses; a deposit carries circuit 6, merkle_update. A
            circuit-7 proof from the shipped prover was accepted on devnet on 2026-09-23 at 1,083,301
            compute units for the transaction (packages/stark-prover/deployed-verifier.json). The tree
            depth is MERKLE_DEPTH in lib/privacy/pool/denominatedPool.ts.
          </p>
        </div>
      </div>
    </div>
  );
}

function Slide5Subscriptions() {
  return (
    <div className="styx-container cx-deck-page">
      <SlideHead numeral="04" index="Subscriptions" title="Recurring payments on a one-way vault." />
      <div className="styx-grid styx-grid-2" style={{ marginTop: "1.75rem" }}>
        <div className="styx-card">
          <p className="styx-card-label">Subscriber</p>
          <p className="styx-card-value">Opens the vault from a note</p>
          <p className="styx-card-note">
            The vault is opened from a note already in the pool and keyed by a commitment, never the
            wallet. Pause and resume take a circuit-0 proof built in the browser. Devnet v1: a copied
            pause or resume proof can be replayed by another key (audit F25).
          </p>
        </div>
        <div className="styx-card">
          <p className="styx-card-label">Retailer</p>
          <p className="styx-card-value">Named when the vault is made</p>
          <p className="styx-card-note">
            Anyone may send claim_period, and the funds can only reach the retailer the vault names.
            No instruction reads the registry, so a merchant checks a vault against its registry entry
            off chain; the merchant SDK does.
          </p>
        </div>
      </div>
      <ChipRow
        items={["STARK circuit 0 · subscriber_ownership", "claim_period · no cancel, no refund"]}
        center
        style={{ marginTop: "1.5rem" }}
      />
      <p className="styx-note" style={{ marginTop: "1.1rem", textAlign: "center" }}>
        A subscription is one-way by ruling, not by omission: there is no cancellation and no refund
        leg. A web subscription spends its note on circuit 7, with no commitment published; a note
        this deployment issued is still known to it.
      </p>
    </div>
  );
}

function Slide6Quantum() {
  return (
    <div className="styx-container cx-deck-page">
      <SlideHead
        numeral="05"
        index="The quantum line"
        title="Hash-based where we control it. Classical where the chain decides."
      />
      <ul className="styx-steps">
        <li className="styx-step" style={STEP_TIGHT}>
          <span className="styx-step-index">01</span>
          <div>
            <h3 className="styx-h3" style={STEP_HEAD}>
              Proof system
            </h3>
            <p className="styx-step-body">
              <span className="styx-check" aria-hidden="true">
                &#10003;
              </span>
              The STARK is Poseidon hashes and Merkle trees. No elliptic curves and no pairings in it,
              so no known quantum shortcut applies to the proof.
            </p>
          </div>
        </li>
        <li className="styx-step" style={STEP_TIGHT}>
          <span className="styx-step-index">02</span>
          <div>
            <h3 className="styx-h3" style={STEP_HEAD}>
              Stealth addresses
            </h3>
            <p className="styx-step-body">
              One-time addresses, sealed with hybrid key encapsulation: X25519 <em>plus</em> ML-KEM-768,
              the lattice KEM of FIPS 203. Break one half of the key exchange and the other still
              holds; both keys still come from the Ed25519 wallet signature, so a quantum computer that
              breaks that key can recompute them.
            </p>
          </div>
        </li>
        <li className="styx-step" style={STEP_TIGHT}>
          <span className="styx-step-index">03</span>
          <div>
            <h3 className="styx-h3" style={STEP_HEAD}>
              Transaction signature
            </h3>
            <p className="styx-step-body">
              Ed25519, and it stays Ed25519. Solana verifies nothing else, so every transaction Styx
              sends is signed with a curve and stays classical. That holds for every protocol on Solana
              today.
            </p>
          </div>
        </li>
      </ul>
      <p className="styx-note" style={{ marginTop: "1rem" }}>
        No figure in bits appears on this slide. Every soundness figure, with its regime, is generated
        in docs/SECURITY-LEVELS.md.
      </p>
    </div>
  );
}

function Slide7Hardening() {
  const phases = [
    {
      id: "A",
      label: "Relayer wired",
      note: "Shipped, then retired 28 Aug: 10 relay jobs in 45 days. It moved the fee payer one hop, while the user's own wallet funded the ephemeral, so it never removed the payer.",
      state: "Retired",
      done: false,
    },
    { id: "B", label: "Event scrub", note: "Three leaky events removed: Shield, Unshield, Transfer V3.", state: "Shipped", done: true },
    {
      id: "C",
      label: "Uniform proof buffers",
      note: "145 KB buffers. Length leaks permanently: trailing-zero boundary, circuit_id at raw offset 40, archived write_proof_chunk data.",
      state: "Shipped, leak open",
      done: false,
    },
    { id: "D", label: "Confidential relay", note: "Instruction scaffolded. Not deployed.", state: "In design", done: false },
    {
      id: "E",
      label: "Multi-relayer rotation",
      note: "Both hosted nodes retired 28 Aug. The refund keeper they ran targets an instruction that no longer exists on chain.",
      state: "Retired",
      done: false,
    },
    {
      id: "F",
      label: "Hash-based vault signatures",
      note: "The WOTS+ vault ran on devnet and was closed on 13 Sep 2026 (docs/HISTORY.md).",
      state: "Closed",
      done: false,
    },
  ];
  return (
    <div className="styx-container cx-deck-page">
      <SlideHead numeral="06" index="Transaction opacity" title="What is closed, and what is still open." />
      <div className="styx-table-wrap" style={{ marginTop: "1rem" }}>
        <table className="styx-table">
          <thead>
            <tr>
              <th>Phase</th>
              <th>What</th>
              <th>State</th>
            </tr>
          </thead>
          <tbody>
            {phases.map((p) => (
              <tr key={p.id}>
                <td className="cx-deck-phase">{p.id}</td>
                <td>
                  <span className="cx-deck-phase-label">{p.label}</span>
                  <span className="cx-deck-phase-note">{p.note}</span>
                </td>
                <td className="cx-deck-phase-state">
                  {p.done ? (
                    <span className="styx-check" aria-hidden="true">
                      &#10003;
                    </span>
                  ) : null}
                  {p.state}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="styx-note" style={{ marginTop: "0.75rem" }}>
        Our own read of our own code. Styx has had an internal, AI-assisted audit (79 confirmed
        findings, 1 critical) and no external one. One more measured leak, on no list: the
        instruction-data length of verify_uniform at 28, 36, 52 or 60 bytes.
      </p>
    </div>
  );
}

function Slide8Mobile() {
  /* Illustrative rows with a real denomination: 1 SOL, the one pool open to
     deposits. No minimum age is enforced on chain, so age is shown as the
     local label it is. */
  const notes = [
    { d: "1 SOL", s: "unspent" },
    { d: "1 SOL", s: "unspent · 2 epochs old" },
    { d: "1 SOL", s: "spent" },
  ];
  return (
    <div className="styx-container cx-deck-page cx-deck-split">
      <div>
        <SlideHead numeral="07" index="Mobile, paused" title="The prover runs on the device." />
        <div className="styx-prose" style={{ marginTop: "1.35rem" }}>
          <p>
            The Winterfell prover runs inside a WebView on the phone, so the proof is built where the
            secrets already are. <strong>No timing figure appears here:</strong> the one datapoint we
            hold is a single circuit on a single handset, which is an observation and not a benchmark.
          </p>
          <p>
            The spending key is held in the device keystore. Two known defects belong on the same
            slide: a viewing key currently derives the spending key, so the two are not separable
            today, and{" "}
            <strong>
              the released mobile build carries a prover older than the deployed verifier, so its
              proofs are rejected. The mobile app is paused.
            </strong>
          </p>
        </div>
        <ChipRow
          items={["WebView prover", "Local keypair signer", "Stealth scanner local", "Expo 54 / RN 0.81"]}
          style={{ marginTop: "1.25rem" }}
        />
      </div>
      <div className="cx-deck-phone">
        <div className="styx-panel">
          <div className="styx-panel-head cx-deck-phone-head">
            <p className="styx-overline">Shielded &middot; illustration</p>
            <Smartphone size={14} aria-hidden="true" className="cx-icon" style={{ color: "var(--styx-faint)" }} />
          </div>
          <div className="styx-panel-body">
            {notes.map((n) => (
              <div className="styx-row" key={`${n.d}-${n.s}`}>
                <span className="styx-row-key">{n.d}</span>
                <span className="styx-row-leader" />
                <span className="styx-row-value">{n.s}</span>
              </div>
            ))}
            <div className="styx-row">
              <span className="styx-row-key">total</span>
              <span className="styx-row-leader" />
              <span className="styx-row-value styx-redacted">known only locally</span>
            </div>
            <button
              type="button"
              className="styx-btn-ghost"
              disabled
              aria-disabled="true"
              style={{ marginTop: "1.5rem", width: "100%" }}
            >
              Unshield
            </button>
          </div>
        </div>
        <p className="styx-note" style={{ marginTop: "0.75rem" }}>
          An illustration of the data model, not a live wallet. The control above is inert. Age is a
          local label: the chain enforces no minimum.
        </p>
      </div>
    </div>
  );
}

function Slide9LiveDemo() {
  return (
    <div className="styx-container cx-deck-page">
      <div className="cx-deck-demo-head">
        <SlideHead numeral="08" index="Demo" title="Three moves, on devnet, in front of you." />
        <span className="styx-chip" style={{ flex: "none" }}>
          <span className="styx-dot" aria-hidden="true" />
          Devnet
        </span>
      </div>
      <ul className="styx-steps">
        <li className="styx-step" style={STEP_TIGHT}>
          <span className="styx-step-index">01</span>
          <div>
            <h3 className="styx-h3" style={STEP_HEAD}>
              Shield 1 SOL
            </h3>
            <p className="styx-step-body">
              You pay this deployment 1 SOL in public, with its fees. It funds a one-time key that
              deposits a new note, and hands you an older note from its stock.
            </p>
          </div>
        </li>
        <li className="styx-step" style={STEP_TIGHT}>
          <span className="styx-step-index">02</span>
          <div>
            <h3 className="styx-h3" style={STEP_HEAD}>
              Wait before spending
            </h3>
            <p className="styx-step-body">
              Presenter etiquette, not a chain rule: the V3 unshield has no maturity check, its own
              comment calls maturity a UX concern, and the client pins min_epoch to 0 on every path.
            </p>
          </div>
        </li>
        <li className="styx-step" style={STEP_TIGHT}>
          <span className="styx-step-index">03</span>
          <div>
            <h3 className="styx-h3" style={STEP_HEAD}>
              Withdraw to a payout address made for that note
            </h3>
            <p className="styx-step-body">
              One circuit-7 proof, verified on chain, with no commitment published.{" "}
              <strong>
                What is not hidden: your payment to this deployment and the payout address are public;
                the deployment knows which older note it gave you and can spend it until you do; and
                on a quiet pool the minutes between the two can pair them.
              </strong>
            </p>
          </div>
        </li>
      </ul>
      <div className="styx-btn-row" style={{ alignItems: "center", gap: "0.5rem", justifyContent: "center", marginTop: "0.9rem" }}>
        <span className="styx-chip">STARK · Winterfell · Goldilocks</span>
        <a className="styx-chip" href={EXPLORER_URL} target="_blank" rel="noopener noreferrer" style={{ textDecoration: "none" }}>
          <span className="styx-dot" aria-hidden="true" />
          pool program · GbVM5y…j27c
        </a>
      </div>
    </div>
  );
}

function Slide10Closing() {
  return (
    <div className="styx-container-narrow styx-center cx-deck-page">
      <p className="styx-overline">Closing</p>
      <h2 className="styx-h2" style={{ marginTop: "1.25rem" }}>
        Test it on devnet, with <em className="styx-em">test</em> SOL.
      </h2>
      <p className="styx-lede" style={{ marginInline: "auto", marginTop: "1.5rem" }}>
        That is the honest offer a devnet can make. Shield, pay, withdraw, then read the programs that
        did it.
      </p>
      <div className="styx-btn-row" style={{ justifyContent: "center", marginTop: "2.25rem" }}>
        <a className="styx-btn" href="/app">
          Open the devnet app
        </a>
        <a className="styx-btn-ghost" href={REPO_URL} target="_blank" rel="noopener noreferrer">
          Read the programs
        </a>
      </div>
      <div className="styx-mono" style={{ display: "grid", gap: "0.45rem", marginTop: "2.25rem" }}>
        <span>
          <a className="styx-link" href={REPO_URL} target="_blank" rel="noopener noreferrer">
            github.com/IsSlashy/Protocol-01
          </a>
        </span>
        <span>
          <a className="styx-link" href={X_FOUNDER} target="_blank" rel="noopener noreferrer">
            x.com/Slashy_fx
          </a>
          {" · "}
          <a className="styx-link" href={X_PROJECT} target="_blank" rel="noopener noreferrer">
            x.com/Styx_PQ
          </a>
        </span>
      </div>
      <p className="styx-note" style={{ marginTop: "1.75rem" }}>
        Thank you for listening. Devnet only, not externally audited, and v1 will not go to mainnet.
      </p>
    </div>
  );
}
