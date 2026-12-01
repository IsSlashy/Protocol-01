"use client";

import { useState, type CSSProperties } from "react";
import { useT } from "@/i18n";
import { isStyxV2 } from "@/lib/pay-v2/switch";
import StyxShell from "../_styx/StyxShell";
import StyxVeilEdge from "../_styx/StyxVeilEdge";
import ContentMast from "../_content/ContentMast";
import "./roadmap.css";

/**
 * /roadmap, in the language of the front end Spizz made for Styx (styx-fe,
 * src/roadmap), 2026-09-30: the masthead on paper, with no scene, as Spizz's,
 * then
 * where each item stands as a row of the veil's squares, one per item, the
 * three phases as filters, the open phase beside its name, the invitation on
 * an ink band between two stepped edges, and the papers.
 *
 * What changed besides the look, from the redesign's claims survey (G1 to
 * G28), with the sources it names:
 *  - every shipped item carries its state: in use, built and paused (the
 *    mobile app, the extension, the hosted relayer nodes), or retired
 *    (removed, closed, deleted or disabled). The old "85%, 46 / 54 shipped"
 *    counted removed and closed work as shipped (G28); the squares and the
 *    counts are read off the list below and never typed in;
 *  - the stealth airdrops, the compliance module and the fiat on-ramp left the
 *    list: nothing in the repository backs them (G11, G12, G22);
 *  - the one-way subscriptions moved to shipped, since they are live (G25), v2
 *    leads what is in progress, since it is the work (G26), and the iOS build
 *    moved to planned, since the mobile app is paused;
 *  - every description is printed: the ones this page used to withhold were
 *    rewritten in both dictionaries the same day, so the old WITHHELD_DESC
 *    list is gone;
 *  - with the v2 switch on, since 2026-11-30 (founder decision D73): V1 fixed
 *    envelopes lead Privacy Core as what runs on devnet, and v2 leaves the
 *    in-progress phase for the shipped list, marked parked. Parked work is
 *    counted with paused work, never as in use. The switch off renders the
 *    lists as before.
 *
 * Load-bearing, kept: one h1 (the masthead's), the phases as buttons whose
 * names hold SHIPPED / IN PROGRESS / PLANNED, "Next" open on mount, the six
 * categories as buttons whose names start with the category, Privacy Core
 * open on mount, the current focus row, the GitHub and Discord links.
 */

type PhaseStatus = "shipped" | "next" | "future";
type ItemState = "done" | "paused" | "parked" | "retired";

type CategoryKey = "privacyCore" | "poolsNotes" | "payments" | "infrastructure" | "appsSdk" | "ecosystem";

const CATEGORY_ORDER: CategoryKey[] = [
  "privacyCore",
  "poolsNotes",
  "payments",
  "infrastructure",
  "appsSdk",
  "ecosystem",
];

interface ShippedItem {
  stem: string;
  category: CategoryKey;
  state: ItemState;
}

/**
 * Shipped, in list order. `state` is where the item stands today:
 *  - done: in use on devnet, or a completed change (a migration, a release);
 *  - paused: built, and it lives in the mobile app, the extension or the
 *    hosted relayer nodes, which are paused or retired (README);
 *  - parked: built and still open, set aside by a decision (v2, 2026-11-30,
 *    D73); counted with paused work;
 *  - retired: removed, closed on devnet, deleted or disabled.
 */
const SHIPPED: ShippedItem[] = [
  { stem: "stealthAddresses", category: "privacyCore", state: "done" },
  { stem: "zkShieldedPool", category: "privacyCore", state: "done" },
  { stem: "instantZk", category: "privacyCore", state: "done" },
  { stem: "advancedPrivacy", category: "privacyCore", state: "paused" },
  { stem: "starkMigration", category: "privacyCore", state: "done" },
  { stem: "stealthMetaAddresses", category: "privacyCore", state: "done" },
  { stem: "autoShieldReceive", category: "privacyCore", state: "paused" },
  { stem: "multiHopRouter", category: "privacyCore", state: "paused" },
  { stem: "fullStealthUnshield", category: "privacyCore", state: "paused" },
  { stem: "deterministicStealth", category: "privacyCore", state: "paused" },
  { stem: "v3StarkE2E", category: "privacyCore", state: "done" },
  { stem: "uniformStarkProofs", category: "privacyCore", state: "paused" },

  { stem: "denominatedPools", category: "poolsNotes", state: "done" },
  { stem: "perWalletNotes", category: "poolsNotes", state: "done" },
  { stem: "poolV2Migration", category: "poolsNotes", state: "done" },
  { stem: "poolV4Migration", category: "poolsNotes", state: "done" },
  { stem: "p2pNoteSharing", category: "poolsNotes", state: "paused" },
  { stem: "crossPoolSplitting", category: "poolsNotes", state: "paused" },
  { stem: "confidentialBalances", category: "poolsNotes", state: "retired" },

  { stem: "subscriptionVaults", category: "payments", state: "done" },
  { stem: "subscribePrivateV3", category: "payments", state: "done" },
  { stem: "subscriptionOneWay", category: "payments", state: "done" },
  { stem: "paymentStreams", category: "payments", state: "retired" },

  { stem: "onChainContracts", category: "infrastructure", state: "done" },
  { stem: "onChainRegistry", category: "infrastructure", state: "done" },
  { stem: "rpcFallback", category: "infrastructure", state: "done" },
  { stem: "multiLayoutDecoder", category: "infrastructure", state: "done" },
  { stem: "txOpacityEvents", category: "infrastructure", state: "done" },
  { stem: "onChainRelayer", category: "infrastructure", state: "paused" },
  { stem: "securityHardening", category: "infrastructure", state: "paused" },
  { stem: "instantUnshield", category: "infrastructure", state: "retired" },
  { stem: "txOpacityRelayer", category: "infrastructure", state: "retired" },
  { stem: "multiRelayerRotation", category: "infrastructure", state: "retired" },

  { stem: "privacySdkNpm", category: "appsSdk", state: "done" },
  { stem: "mobileApp", category: "appsSdk", state: "paused" },
  { stem: "jupiterSwap", category: "appsSdk", state: "paused" },
  { stem: "aiAgent", category: "appsSdk", state: "retired" },

  { stem: "colosseumFrontier", category: "ecosystem", state: "done" },
  { stem: "licenseKeys", category: "ecosystem", state: "done" },
  { stem: "leafInsertedCanonical", category: "ecosystem", state: "done" },
  { stem: "privyRemoval", category: "ecosystem", state: "paused" },
  { stem: "extensionParity", category: "ecosystem", state: "paused" },
  { stem: "v102Release", category: "ecosystem", state: "paused" },
  { stem: "relayerHealth", category: "ecosystem", state: "retired" },
];

/** In progress, the current focus first. */
const NEXT: string[] = ["v2", "securityAudit", "mainnetLaunch", "networkMapping"];

/**
 * The v2 switch on, since 2026-11-30 (D73): V1 fixed envelopes run on devnet
 * (deployed 2026-11-29, master 472113ff), and v2 is parked in these pages while
 * its app stays open. Both rows lead Privacy Core, which is open on mount.
 */
const V2_SHIPPED: ShippedItem[] = [
  { stem: "v1Envelopes", category: "privacyCore", state: "done" },
  { stem: "v2", category: "privacyCore", state: "parked" },
];
const shippedItems = (): ShippedItem[] => (isStyxV2() ? [...V2_SHIPPED, ...SHIPPED] : SHIPPED);
const nextItems = (): string[] => (isStyxV2() ? NEXT.filter((stem) => stem !== "v2") : NEXT);

/** Planned. */
const FUTURE: string[] = ["coverTraffic", "iosBuild", "desktopApp", "cliTool"];

const PHASES: { status: PhaseStatus; labelKey: string; titleKey: string; subKey: string }[] = [
  // The shipped phase's own subtitle key, `roadmap.currentSub`, is not
  // printed: `roadmap.builtFromScratch` has always stood in its place, and the
  // counts say what is in use.
  { status: "shipped", labelKey: "roadmap.shipped", titleKey: "roadmap.current", subKey: "roadmap.builtFromScratch" },
  { status: "next", labelKey: "roadmap.inProgress", titleKey: "roadmap.next", subKey: "roadmap.nextSub" },
  { status: "future", labelKey: "roadmap.planned", titleKey: "roadmap.future", subKey: "roadmap.futureSub" },
];

/** The envelopes row exists only with the switch on, so its title needs no switch of its own. */
const V2_TITLE: Record<string, string> = { v1Envelopes: "v2site.roadmap.envelopesTitle" };
const title = (stem: string) => V2_TITLE[stem] ?? `roadmap.items.${stem}.title`;
/** With the v2 switch on, the rows about the envelopes, v2 and mainnet say where they stand now. */
const V2_DESC: Record<string, string> = {
  v1Envelopes: "v2site.roadmap.envelopesDesc",
  v2: "v2site.roadmap.v2Desc",
  mainnetLaunch: "v2site.roadmap.mainnetDesc",
};
const desc = (stem: string) => (isStyxV2() && V2_DESC[stem]) || `roadmap.items.${stem}.desc`;

/**
 * The old identity prefixed its overlines with a terminal chevron ("> BUILD
 * WITH US"). Strip it rather than drop the translated string: the prefix is the
 * same in every locale, so this keeps French intact.
 */
const stripChevron = (s: string): string => s.replace(/^>\s*/, "");

/** One square per item: in use, paused, retired, in progress, planned, in that order. */
type CellState = "done" | "paused" | "gone" | "now" | "planned";
const CELL_ORDER: CellState[] = ["done", "paused", "gone", "now", "planned"];

function cellsOf(): CellState[] {
  const shipped = shippedItems();
  const count = (s: ItemState) => shipped.filter((it) => it.state === s).length;
  const n: Record<CellState, number> = {
    done: count("done"),
    paused: count("paused") + count("parked"),
    gone: count("retired"),
    now: nextItems().length,
    planned: FUTURE.length,
  };
  return CELL_ORDER.flatMap((state) => Array.from({ length: n[state] }, () => state));
}

function ShippedList({ t }: { t: (k: string) => string }) {
  const [open, setOpen] = useState<Record<string, boolean>>({ privacyCore: true });
  const stateLabel: Partial<Record<ItemState, string>> = {
    paused: t("roadmap.statusPaused"),
    parked: t("v2site.roadmap.parked"),
    retired: t("roadmap.statusRetired"),
  };
  const shipped = shippedItems();
  return (
    <div className="styx-roadmap-categories">
      {CATEGORY_ORDER.map((cat) => {
        const items = shipped.filter((it) => it.category === cat);
        const isOpen = !!open[cat];
        return (
          <div key={cat} className="styx-roadmap-category" data-open={isOpen ? "true" : "false"}>
            {/* The accordion pattern: a heading holding the button, so the
                button's name is the category and its count. */}
            <h3 className="styx-roadmap-category-heading">
              <button
                type="button"
                className="styx-roadmap-category-head"
                aria-expanded={isOpen}
                onClick={() => setOpen((p) => ({ ...p, [cat]: !p[cat] }))}
              >
                <span className="styx-roadmap-category-name">{t(`roadmap.categories.${cat}`)}</span>
                <span className="styx-chip">{items.length}</span>
              </button>
            </h3>
            {isOpen ? (
              <ul className="styx-roadmap-shipped">
                {items.map((it) => (
                  <li key={it.stem} data-state={it.state}>
                    <p className="styx-roadmap-item-title">
                      <span>{t(title(it.stem))}</span>
                      {stateLabel[it.state] ? (
                        <span className="styx-chip styx-roadmap-item-state">{stateLabel[it.state]}</span>
                      ) : null}
                    </p>
                    <p className="styx-roadmap-item-note">{t(desc(it.stem))}</p>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function StepList({ stems, t }: { stems: string[]; t: (k: string) => string }) {
  return (
    <ol className="styx-roadmap-steps">
      {stems.map((stem, index) => (
        <li key={stem}>
          <span className="styx-roadmap-step-n" aria-hidden="true">
            {String(index + 1).padStart(2, "0")}
          </span>
          <div>
            <h3>{t(title(stem))}</h3>
            <p>{t(desc(stem))}</p>
          </div>
        </li>
      ))}
    </ol>
  );
}

export default function RoadmapPage() {
  const t = useT();
  const [activeTab, setActiveTab] = useState<PhaseStatus>("next");

  const cells = cellsOf();
  const shipped = shippedItems();
  const next = nextItems();
  const counts = {
    done: shipped.filter((it) => it.state === "done").length,
    paused: shipped.filter((it) => it.state === "paused" || it.state === "parked").length,
    retired: shipped.filter((it) => it.state === "retired").length,
    next: next.length,
    future: FUTURE.length,
  };
  const active = PHASES.find((p) => p.status === activeTab)!;
  const legend: { state: CellState; count: number; labelKey: string }[] = [
    { state: "done", count: counts.done, labelKey: "roadmap.countInUse" },
    { state: "paused", count: counts.paused, labelKey: "roadmap.countPaused" },
    { state: "gone", count: counts.retired, labelKey: "roadmap.countRetired" },
    { state: "now", count: counts.next, labelKey: "roadmap.countNext" },
    { state: "planned", count: counts.future, labelKey: "roadmap.countPlanned" },
  ];

  return (
    <StyxShell>
      {/* The paper masthead, with no waves and no rule since 2026-10-19 (it had the corner waves; the paper masthead is
          every page's since 2026-10-20, content.css). */}
      <ContentMast
        overline={stripChevron(t("roadmap.heroSubtitle"))}
        title={
          <>
            {t("roadmap.heroTitle")} <span className="styx-gleam-strong">{t("roadmap.heroTitleAccent")}</span>
          </>
        }
        lede={t("roadmap.heroDesc")}
        aside={
          <div className="styx-admission">
            <p className="styx-admission-title">{t("roadmap.devnetOnly")}</p>
            <p className="styx-admission-body">{t("roadmap.admissionBody")}</p>
          </div>
        }
      />

      {/* ── Where things stand: one square per item, then the phases ──── */}
      <section className="styx-roadmap-progress" aria-labelledby="styx-roadmap-progress-title">
        <div className="styx-container">
          <h2 id="styx-roadmap-progress-title" className="styx-overline">
            {t("roadmap.overallProgress")}
          </h2>
          <ul className="styx-roadmap-legend">
            {legend.map(({ state, count, labelKey }) => (
              <li key={state} data-state={state}>
                <span className="styx-roadmap-legend-count">{count}</span>
                <span className="styx-roadmap-legend-label">{t(labelKey)}</span>
              </li>
            ))}
          </ul>
          {/* One row across the page, or three on a phone; the counts come
              from the lists, so it grows with them. */}
          <ol
            className="styx-cells styx-roadmap-cells"
            aria-hidden="true"
            style={{ "--cells": cells.length, "--cells-narrow": Math.ceil(cells.length / 3) } as CSSProperties}
          >
            {cells.map((state, index) => (
              <li key={index} data-state={state} />
            ))}
          </ol>
          <p className="styx-note styx-roadmap-cells-note">{t("roadmap.cellsNote")}</p>

          {/* The phases as filters, and only that: the counts are the row
              above, once. A count here repeated it, and the shipped tile's 44
              (in use, paused and retired together) contradicted the row's 22
              and the note under the squares (review, 2026-09-30). */}
          <div className="styx-roadmap-filters" role="group" aria-label={t("roadmap.phasesLabel")}>
            {PHASES.map((phase) => (
              <button
                key={phase.status}
                type="button"
                aria-pressed={activeTab === phase.status}
                onClick={() => setActiveTab(phase.status)}
              >
                <span className={`styx-roadmap-mark styx-roadmap-mark-${phase.status}`}>{t(phase.labelKey)}</span>
              </button>
            ))}
          </div>
          {/* A "Current focus" line named the first in-progress item here until 2026-10-19. */}
        </div>
      </section>

      {/* ── The open phase: its name down the side, its items beside it ─── */}
      <section className="styx-section styx-roadmap-phase" aria-labelledby="styx-roadmap-phase-title">
        <div className="styx-container styx-section-grid">
          <div className="styx-section-label">
            <span className="styx-roadmap-numeral" aria-hidden="true">
              {String(PHASES.indexOf(active) + 1).padStart(2, "0")}
            </span>
            <h2 id="styx-roadmap-phase-title" className="styx-h2 styx-roadmap-phase-title">
              {t(active.titleKey)}
            </h2>
            <p className="styx-note styx-roadmap-phase-note">{t(active.subKey)}</p>
            {activeTab === "shipped" ? (
              <p className="styx-roadmap-paused-note">{t("roadmap.pausedNote")}</p>
            ) : null}
          </div>
          <div>
            {activeTab === "shipped" ? (
              <ShippedList t={t} />
            ) : (
              <StepList stems={activeTab === "next" ? next : FUTURE} t={t} />
            )}
          </div>
        </div>
      </section>

      {/* ── Build with us, on an ink band between two stepped edges ─────── */}
      <StyxVeilEdge into="ink" solid={2} ragged={3} seed={5} />
      <section className="styx-band styx-ink styx-roadmap-join" aria-labelledby="styx-roadmap-join-title">
        <div className="styx-container styx-center">
          <p className="styx-overline">{stripChevron(t("roadmap.buildWithUs"))}</p>
          <h2 id="styx-roadmap-join-title" className="styx-h2">
            {t("roadmap.shapeFuture")}
          </h2>
          <p className="styx-lede styx-roadmap-join-lede">{t("roadmap.joinCommunity")}</p>
          <div className="styx-btn-row styx-roadmap-join-actions">
            <a
              className="styx-btn"
              href="https://discord.gg/EfqnVmb2dV"
              target="_blank"
              rel="noopener noreferrer"
            >
              Discord
            </a>
          </div>
        </div>
      </section>
      <StyxVeilEdge into="paper" solid={2} ragged={3} seed={13} />

      {/* ── The papers. The href and the asset name keep "protocol-01": the
             file at public/protocol-01-design-document.pdf is a frozen path.
             Its line is dated by the day it was re-rendered (its PDF metadata
             and commit 8a102467), no longer by a revision month nobody could
             check (claims survey F45). ─────────────────────────────────── */}
      <section className="styx-band styx-roadmap-papers" aria-labelledby="styx-roadmap-papers-title">
        <div className="styx-container">
          <h2 id="styx-roadmap-papers-title" className="styx-overline">
            {t("roadmap.papersTitle")}
          </h2>
          <ul>
            <li>
              <a href="/whitepaper">
                <span className="styx-roadmap-papers-title">{t("docs.whitepaper")}</span>
                <span className="styx-roadmap-papers-note">{t("docs.whitepaperMeta")}</span>
              </a>
            </li>
            <li>
              <a href="/protocol-01-design-document.pdf" download>
                <span className="styx-roadmap-papers-title">{t("roadmap.designDoc")}</span>
                <span className="styx-roadmap-papers-note">{t("roadmap.lastRevision")}</span>
              </a>
            </li>
          </ul>
        </div>
      </section>
    </StyxShell>
  );
}
