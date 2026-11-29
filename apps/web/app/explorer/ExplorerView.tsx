"use client";

import { useEffect, useState, type CSSProperties } from "react";
import { useT } from "@/i18n";
import type { NetworkMetrics } from "@/lib/metrics/types";
import type { V2Metrics } from "@/lib/metrics/v2";
import { STARK_CIRCUIT_LIST } from "@/lib/metrics/types";
import { isStyxV2 } from "@/lib/pay-v2/switch";
import StyxShell from "../_styx/StyxShell";
import { statusKey } from "../_content/status";
import Reveal from "../_styx/Reveal";
import ContentMast from "../_content/ContentMast";
import { ChapterHead, Fact, Facts, InkBand } from "../_content/Chapter";
import ObserverTest from "./_components/ObserverTest";
import ObserverTestV2 from "./_components/ObserverTestV2";
import "./explorer.css";

/**
 * /explorer, the aggregate and public state of the shielded pool, in the veil's
 * language (2026-09-30): the content masthead (paper, the words first, as the
 * interior pages of Spizz's front end open), the four figures on an ink band
 * with the source and the
 * time of the snapshot they come from, then the observer test, the pools as
 * squares (one per note, the veil's cell as a count), the circuits, and the
 * network line.
 *
 * Behaviour is untouched: both polls, their `cache: "no-store"`, the 30s
 * interval, the `alive` guard, the empty catch blocks (a failed poll must keep
 * the last snapshot rather than blank the page) and every `??` fallback are as
 * they were. It stays a client component because useT() is a context hook and
 * the page polls. Its tab title comes from app/explorer/layout.tsx.
 *
 * COPY, corrected on 2026-09-30 against README.md at 869de581 (every sentence
 * is a t() call, en and fr):
 *  - the verifier accepts EIGHT circuits (C0 to C7), not seven; the list says
 *    which ones the web app proves on, which only the paused clients used, and
 *    which have had no caller since 2026-09-23;
 *  - the observer test shows the web path as it is: a public payment to this
 *    deployment, then a spend of an older note on circuit 7 with no commitment
 *    (see _components/ObserverTest.tsx);
 *  - the pool section says the count includes spent notes, and that against
 *    this deployment the crowd of a note it issued is one;
 *  - "post-quantum" is gone from the captions: the proofs are hash-based, the
 *    wallet and its signatures are Ed25519.
 *
 * Nothing on this page invents a number: every figure is read from
 * /api/metrics (a snapshot cached for at most 60 s, app/api/metrics/route.ts),
 * except the eight circuits, which are the static list the verifier accepts,
 * and except the illustrative payment in the Observer Test, labelled DEMO.
 *
 * v2 (founder point 52, 2026-10-06): with the v2 switch on, the page opens on
 * the v2 counter, read from /api/metrics/v2 (the v2 pool accounts, the same
 * 60 s snapshot, app/api/metrics/v2/route.ts): the notes of the ONE v2 crowd,
 * the pool transactions, the SOL held, the last checkpoint and the deposits
 * per size; then the v2 observer test and the v2 proof, then everything above
 * under "v1 (fallback)", unchanged but for its chapter numbers. Each v2 figure
 * is a number or null, and null prints "n/a". With the switch off the page is
 * the v1 page it was.
 */

const EXPLORER_BASE = "https://explorer.solana.com";
const cluster = "?cluster=devnet";

/**
 * The program id behind t("explorer.net.program"): the deployed declare_id of
 * zk_shielded (Anchor.toml [programs.devnet], README.md Architecture), the
 * account lib/metrics/onchain.ts enumerates DenominatedPool accounts from.
 * Printed in full under the link so the account is copyable.
 */
const SHIELDED_PROGRAM_ID = "GbVM5yvetrSD194Hnn1BXnR56F8ZWNKnij7DoVP9j27c";

/** p01_stark_verifier_v2 (docs/WHITEPAPER-v2.md section 4.2; packages/pool-core/src/chain/ix.ts VERIFIER_V2). */
const VERIFIER_V2_ID = "DpqfTShwGBKQVe21EDHpg6rxkWsMYVVmbMUuK33nnAJN";

/**
 * Who proves on each circuit today (README.md at 869de581, "Circuits the
 * product uses"): the web app on C0 (pause, resume), C6 (the deposit) and C7
 * (the spend); C1 and C3 are the older withdrawal pair of the paused mobile app
 * and extension, which the web app refuses; C2, C4 and C5 have no caller since
 * 2026-09-23 and stay in the verifier until the v2 redeploy.
 */
const CIRCUIT_USE: Record<number, "web" | "paused" | "none"> = {
  0: "web",
  1: "paused",
  2: "none",
  3: "paused",
  4: "none",
  5: "none",
  6: "web",
  7: "web",
};

const USE_KEY = { web: "explorer.circuits.useWeb", paused: "explorer.circuits.usePaused", none: "explorer.circuits.useNone" } as const;

/** A render budget for the squares of one pool: a pool can hold dozens of notes. */
const CROWD_CAP = 64;

function fmt(n: number, max = 2): string {
  return n.toLocaleString("en-US", { maximumFractionDigits: max });
}

/**
 * The notes of one denomination pool as the veil's cells, one square per note
 * (up to the cap), the newest in the seal's colour. A pool SIZE, not a
 * delivered anonymity set: the count includes spent notes, and the section's
 * lede says so. Hidden from assistive technology: the count beside it says the
 * same thing in words.
 */
function PoolCrowd({ count }: { count: number }) {
  const shown = Math.min(count, CROWD_CAP);
  return (
    <div className="cx-explorer-crowd">
      <ol
        className="styx-cells cx-explorer-cells"
        aria-hidden="true"
        style={{ "--cells": 16, "--cells-narrow": 16 } as CSSProperties}
      >
        {Array.from({ length: shown }).map((_, i) => (
          <li key={i} data-state="done" className={i === shown - 1 ? "cx-cell-seal" : undefined} />
        ))}
      </ol>
      {count > CROWD_CAP ? <span className="styx-note">+{fmt(count - CROWD_CAP, 0)}</span> : null}
    </div>
  );
}

/** A v2 figure: null (a failed read, or no snapshot yet) prints "n/a", never 0. */
function figure(n: number | null | undefined, max = 0): string {
  return n === null || n === undefined ? "n/a" : fmt(n, max);
}

/** An explorer link to an account, the address printed in full below it. */
function AccountRow({ label, address }: { label: string; address: string | null }) {
  return (
    <>
      <div className="styx-row">
        <span className="styx-row-key">{label}</span>
        <span className="styx-row-leader" aria-hidden="true" />
        {address ? (
          <a className="styx-link" href={`${EXPLORER_BASE}/address/${address}${cluster}`} target="_blank" rel="noopener noreferrer">
            explorer.solana.com
          </a>
        ) : (
          <span className="styx-row-value">n/a</span>
        )}
      </div>
      {address ? (
        <p className="styx-mono" style={{ margin: "0.2rem 0 0.9rem", wordBreak: "break-all" }}>
          {address}
        </p>
      ) : null}
    </>
  );
}

export default function ExplorerPage() {
  const t = useT();
  const v2On = isStyxV2();
  const [m, setM] = useState<NetworkMetrics | null>(null);
  const [v2, setV2] = useState<V2Metrics | null>(null);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch("/api/metrics", { cache: "no-store" });
        const data = (await res.json()) as NetworkMetrics;
        if (alive) setM(data);
      } catch {
        /* keep last snapshot */
      }
    };
    load();
    const id = setInterval(load, 30_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  // The v2 counter, polled like the v1 figures; only with the switch on.
  useEffect(() => {
    if (!v2On) return;
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch("/api/metrics/v2", { cache: "no-store" });
        const data = (await res.json()) as V2Metrics;
        if (alive) setV2(data);
      } catch {
        /* keep last snapshot */
      }
    };
    load();
    const id = setInterval(load, 30_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [v2On]);

  const tvlSol = m?.tvlByToken.SOL ?? 0;
  const notes = m?.totalNotes ?? 0;
  const pools = m?.activePools ?? 0;
  const live = m?.live ?? false;
  // m is null on the server render, so this branch is the one that hydrates.
  // Keep the null guard or the times diverge.
  const snapshot = m?.snapshotAt ? new Date(m.snapshotAt).toLocaleTimeString() : null;
  const v2Snapshot = v2?.snapshotAt ? new Date(v2.snapshotAt).toLocaleTimeString() : null;
  const v2t = (key: string) => t(`v2site.explorer.${key}`);
  const age = v2?.checkpointAgeSec;
  const ageText =
    age === null || age === undefined
      ? "n/a"
      : age < 60
        ? v2t("stat.ageUnderMinute")
        : v2t("stat.ageMinutes").replace("{n}", String(Math.floor(age / 60)));
  // With v2 on, the v1 chapters follow the three v2 ones.
  const v1n = (n: number) => String(v2On ? n + 3 : n).padStart(2, "0");
  // The four v1 figures and their source line: on ink when the page is v1's, on paper in the v1 chapter under v2.
  const v1Facts = (size: "figure" | "text") => (
    <>
      <Facts size={size}>
        {/* Before a snapshot (the server render, no script, a failed
            /api/metrics) there is no reading: "n/a", never a 0 that would
            read as one. */}
        <Fact label={t("explorer.stat.tvl")} value={m ? `${fmt(tvlSol)} SOL` : "n/a"} note={t("explorer.stat.tvlHint")} />
        <Fact label={t("explorer.stat.anonSet")} value={m ? fmt(notes, 0) : "n/a"} note={t("explorer.stat.anonSetHint")} />
        <Fact label={t("explorer.stat.pools")} value={m ? fmt(pools, 0) : "n/a"} note={t("explorer.stat.poolsHint")} />
        <Fact
          label={t("explorer.stat.circuits")}
          value={String(STARK_CIRCUIT_LIST.length)}
          note={t("explorer.stat.circuitsHint")}
        />
      </Facts>
      <p className="cx-facts-source" aria-live="polite">
        {snapshot ? (
          <>
            {t("explorer.sourceLine")} {snapshot}
          </>
        ) : (
          t("explorer.sourceWaiting")
        )}
      </p>
    </>
  );

  return (
    <StyxShell className="cx-explorer">
      {/* The paper masthead, with no waves and no rule since 2026-10-19 (it had the corner waves; the paper masthead is
          every page's since 2026-10-20, content.css). */}
      <ContentMast
        // The live chip sits on the overline's line, after "Network explorer" (2026-10-19; it had a line of its own
        // under it). explorer.css lays the line out as a row.
        overline={
          <>
            <span>{t("explorer.badge")}</span>
            <span className="styx-chip">
              <span
                className="styx-dot"
                aria-hidden="true"
                style={{ background: live ? "var(--styx-accent)" : "var(--styx-faint)" }}
              />
              {live ? t("explorer.statusLive") : t("explorer.statusOffline")}
              <span style={{ color: "var(--styx-faint)" }}>&middot; {m?.network ?? "devnet"}</span>
            </span>
          </>
        }
        title={
          <>
            {t("explorer.title")} <span className="styx-gleam-strong">{t("explorer.titleAccent")}</span>
          </>
        }
        lede={<span className="cx-explorer-lede">{t("explorer.subtitle")}</span>}
        note={
          <span className="cx-status">
            <span className="cx-status-tag">{t(statusKey("tag"))}</span>
            {t(statusKey("body"))}
          </span>
        }
        wideAside
      />

      {v2On ? (
        <>
          {/* ── v2: the counter, on ink, with its source and time ──────── */}
          <InkBand seed={53} label={v2t("badge")}>
            <div className="styx-container" data-testid="explorer-v2-counter">
              <Facts>
                <Fact label={v2t("stat.notes")} value={figure(v2?.notes)} note={v2t("stat.notesHint")} />
                <Fact label={v2t("stat.poolTxs")} value={figure(v2?.poolTxs)} note={v2t("stat.poolTxsHint")} />
                <Fact
                  label={v2t("stat.held")}
                  value={v2?.solHeld === null || v2?.solHeld === undefined ? "n/a" : `${fmt(v2.solHeld)} SOL`}
                  note={v2t("stat.heldHint")}
                />
                <Fact
                  label={v2t("stat.checkpoint")}
                  value={ageText}
                  note={v2t("stat.checkpointHint").replace("{n}", figure(v2?.checkpoints))}
                />
              </Facts>
              <p className="cx-facts-source" aria-live="polite">
                {v2Snapshot ? (
                  <>
                    {v2t("sourceLine")} {v2Snapshot}
                  </>
                ) : (
                  v2t("sourceWaiting")
                )}
              </p>
            </div>
          </InkBand>

          {/* ── 01 · The one v2 crowd, and the deposits per size ────────── */}
          <section className="styx-section cx-open">
            <div className="styx-container styx-section-grid">
              <ChapterHead n="01" label={v2t("crowd.badge")} title={v2t("crowd.title")} />
              <div>
                <p className="styx-lede" style={{ marginBottom: "2rem" }}>
                  {v2t("crowd.subtitle")}
                </p>
                {/* Two cards side by side, as the v1 pools below and on Spizz's explorer: the one crowd, then the
                    deposits per size (2026-10-20; the deposits had a heading of their own over a grey panel). */}
                <div className="cx-explorer-pools">
                  <div className="styx-card-line cx-explorer-pool" data-testid="explorer-v2-crowd">
                    <span className="cx-explorer-pool-name">SOL</span>
                    <span className="styx-mono">
                      {figure(v2?.notes)} {v2t("crowd.notes")}
                    </span>
                    {v2?.notes != null ? <PoolCrowd count={v2.notes} /> : null}
                  </div>
                  <div className="styx-card-line cx-explorer-pool">
                    <h3 className="cx-explorer-pool-name">{v2t("crowd.doorsTitle")}</h3>
                    <p className="styx-note">{v2t("crowd.doorsLede")}</p>
                    <div className="cx-explorer-doors" data-testid="explorer-v2-doors">
                    {v2 && v2.doors.length > 0 ? (
                      <>
                        {v2.doors.map((d) => (
                          <div className="styx-row" key={d.sol}>
                            <span className="styx-row-key">{fmt(d.sol, 3)} SOL</span>
                            <span className="styx-row-leader" aria-hidden="true" />
                            <span className="styx-row-value">
                              {d.deposits === null ? "n/a" : `${fmt(d.deposits, 0)} ${v2t("crowd.deposits")}`}
                            </span>
                          </div>
                        ))}
                        <div className="styx-row cx-explorer-doors-total">
                          <span className="styx-row-key">{v2t("crowd.total")}</span>
                          <span className="styx-row-leader" aria-hidden="true" />
                          <span className="styx-row-value">
                            {v2.deposits === null ? "n/a" : `${fmt(v2.deposits, 0)} ${v2t("crowd.deposits")}`}
                          </span>
                        </div>
                        {v2.deposits === null ? <p className="styx-note">{v2t("crowd.doorsCounting")}</p> : null}
                      </>
                    ) : (
                      <p className="styx-mono">n/a</p>
                    )}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </section>

          {/* ── 02 · The observer test, v2 ──────────────────────────────── */}
          <section className="styx-section">
            <div className="styx-container">
              <div className="styx-section-grid">
                <ChapterHead n="02" label={v2t("observer.badge")} title={v2t("observer.title")} />
                <p className="styx-lede cx-explorer-sublede">{v2t("observer.subtitle")}</p>
              </div>
              <div className="cx-explorer-wide">
                <ObserverTestV2 />
              </div>
            </div>
          </section>

          {/* ── 03 · The v2 proof, as the white paper states it ─────────── */}
          <section className="styx-section">
            <div className="styx-container styx-section-grid">
              <ChapterHead n="03" label={v2t("proof.badge")} title={v2t("proof.title")} />
              <div>
                <p className="styx-lede" style={{ marginBottom: "2rem" }}>
                  {v2t("proof.subtitle")}
                </p>
                <div className="styx-panel">
                  <div className="styx-panel-body">
                    <dl className="cx-explorer-facts">
                      {(["system", "circuit", "size", "check", "records", "wallet"] as const).map((f) => (
                        <div key={f}>
                          <dt className="styx-mono">{v2t(`proof.${f}Key`)}</dt>
                          <dd>{v2t(`proof.${f}Value`)}</dd>
                        </div>
                      ))}
                    </dl>
                    <p className="styx-note cx-explorer-scope">{v2t("proof.scope")}</p>
                  </div>
                </div>
                <div className="styx-panel" style={{ marginTop: "1.5rem" }}>
                  <div className="styx-panel-body">
                    <AccountRow label={v2t("proof.program")} address={SHIELDED_PROGRAM_ID} />
                    <AccountRow label={v2t("proof.verifier")} address={VERIFIER_V2_ID} />
                    <AccountRow label={v2t("proof.vault")} address={v2?.vault ?? null} />
                  </div>
                </div>
              </div>
            </div>
          </section>

          {/* ── v1 (fallback): everything below, as it was ──────────────── */}
          {/* Its four figures sit here on paper, smaller, under the v1 lede (2026-10-20): the page has one ink band,
              v2's, as Spizz's explorer has one; a second band made v1 read as a second page. */}
          <section className="styx-section" data-testid="explorer-v1-head">
            <div className="styx-container styx-section-grid">
              <ChapterHead label={v2t("v1.badge")} title={v2t("v1.title")} />
              <div>
                <p className="styx-lede" style={{ marginBottom: "2rem" }}>
                  {v2t("v1.lede")}
                </p>
                <div className="cx-explorer-v1facts">{v1Facts("text")}</div>
              </div>
            </div>
          </section>
        </>
      ) : (
        // ── The four figures, on ink, with their source and time (v2 switch off: the page is v1's) ──
        <InkBand seed={41} label={t("explorer.badge")}>
          <div className="styx-container">{v1Facts("figure")}</div>
        </InkBand>
      )}

      {/* ── 01 · The observer test ─────────────────────────────────────── */}
      <section className={v2On ? "styx-section" : "styx-section cx-open"}>
        <div className="styx-container">
          <div className="styx-section-grid">
            <ChapterHead n={v1n(1)} label={t("explorer.observer.badge")} title={t("explorer.observer.title")} />
            <p className="styx-lede cx-explorer-sublede">{t("explorer.observer.subtitle")}</p>
          </div>
          <div className="cx-explorer-wide">
            <ObserverTest />
          </div>
        </div>
      </section>

      {/* ── 02 · Pool sizes ───────────────────────────────────────────── */}
      <section className="styx-section">
        <div className="styx-container styx-section-grid">
          <ChapterHead n={v1n(2)} label={t("explorer.anon.badge")} title={t("explorer.anon.title")} />
          <div>
            <p className="styx-lede" style={{ marginBottom: "2rem" }}>
              {t("explorer.anon.subtitle")}
            </p>

            {m && m.pools.length > 0 ? (
              <div className="cx-explorer-pools">
                {m.pools.map((p) => (
                  <a
                    key={p.address}
                    href={`${EXPLORER_BASE}/address/${p.address}${cluster}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="styx-card-line cx-explorer-pool"
                  >
                    <span className="cx-explorer-pool-name">
                      {p.denomination} {p.token}
                    </span>
                    <span className="styx-mono">
                      {fmt(p.noteCount, 0)} {t("explorer.anon.notes")}
                    </span>
                    <PoolCrowd count={p.noteCount} />
                  </a>
                ))}
              </div>
            ) : (
              <div className="styx-panel">
                <div className="styx-panel-body">
                  <p className="styx-mono">
                    {live ? t("explorer.anon.empty") : t("explorer.anon.loading")}
                  </p>
                </div>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* ── 03 · Proof system ─────────────────────────────────────────── */}
      <section className="styx-section">
        <div className="styx-container styx-section-grid">
          <ChapterHead n={v1n(3)} label={t("explorer.circuits.badge")} title={t("explorer.circuits.title")} />
          <div>
            {/* The hash-based, no-trusted-setup fact is said once, here, in
                words, with which client proves on which circuit. */}
            <p className="styx-lede" style={{ marginBottom: "2rem" }}>
              {t("explorer.circuits.subtitle")}
            </p>
            <Reveal className="styx-code-panel styx-reveal">
              <div className="styx-code-head">
                <span>p01_stark_verifier</span>
                <span>DGY37k…fWQvs</span>
              </div>
              <div className="cx-explorer-circuits">
                {/* The static list, not m.circuits: this section renders before
                    the first poll resolves. */}
                {STARK_CIRCUIT_LIST.map((c) => {
                  const use = CIRCUIT_USE[c.id] ?? "none";
                  return (
                    <div className="styx-row" key={c.id} data-use={use}>
                      <span className="styx-row-key">C{c.id}</span>
                      <span className="cx-explorer-circuit-name">{c.name}</span>
                      <span className="styx-row-leader" aria-hidden="true" />
                      <span className="styx-row-value">{t(USE_KEY[use])}</span>
                    </div>
                  );
                })}
              </div>
            </Reveal>
          </div>
        </div>
      </section>

      {/* ── The network line ──────────────────────────────────────────── */}
      <section className="styx-section">
        <div className="styx-container">
          <div className="styx-panel">
            <div className="styx-panel-body">
              {/* The relayer traffic-light lived here until 2026-08-28. Both
                  hosted p01_relayer nodes were retired that day, so the row
                  could only ever report red. */}
              <div className="styx-row">
                <span className="styx-row-key">{t("explorer.net.snapshot")}</span>
                <span className="styx-row-leader" aria-hidden="true" />
                <span className="styx-row-value">{snapshot ?? "n/a"}</span>
              </div>
              <div className="styx-row">
                <span className="styx-row-key">{t("explorer.net.program")}</span>
                <span className="styx-row-leader" aria-hidden="true" />
                <a
                  className="styx-link"
                  href={`${EXPLORER_BASE}/address/${SHIELDED_PROGRAM_ID}${cluster}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  explorer.solana.com
                </a>
              </div>
              {/* Printed so the account is copyable, and so nobody has to click
                  a link to learn which one it is. */}
              <p className="styx-mono" style={{ marginTop: "0.9rem", wordBreak: "break-all" }}>
                {SHIELDED_PROGRAM_ID}
              </p>
            </div>
          </div>
        </div>
      </section>
    </StyxShell>
  );
}
