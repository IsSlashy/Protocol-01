"use client";

import React, { type CSSProperties } from "react";
import Link from "next/link";
import { Clock, Play } from "lucide-react";
import StyxShell from "../_styx/StyxShell";
import Reveal from "../_styx/Reveal";
import ContentMast from "../_content/ContentMast";
import { isStyxV2 } from "@/lib/pay-v2/switch";
import "./updates.css";

/**
 * /updates: the development log, in the veil's language (2026-09-30): the
 * content masthead (paper, the words first, as the interior pages of Spizz's
 * front end open) with the
 * nine weeks drawn as nine of the veil's squares, the one amber admission, then
 * one dated entry per row.
 *
 * What is load-bearing here and must not drift:
 *
 *  - `"use client"` and `React.useState<number | null>` are the page's only
 *    state: which week's video is playing. One at a time, keyed by week.
 *  - The paused card holds the muted still preview inside the button; the
 *    playing branch swaps in a `controls autoPlay` video. `autoPlay` is what
 *    makes the click start playback and `controls` is the only way to pause,
 *    so neither may be dropped. The preview deliberately carries no poster,
 *    preload or playsInline.
 *  - The `update.video ?` layout branch keeps entries without a video from
 *    rendering an empty media column.
 *  - The `status` union and both of its branches survive: nothing uses
 *    "coming-soon" today, but the branch is the data contract.
 *  - The play button's `aria-label` is its only accessible name, and the
 *    x.com href and /roadmap <Link> are kept exactly as they were.
 *  - `id="week-N"` on every entry: "Latest entry" and outside links point at it.
 *
 * Copy discipline. The entries are the founder's log of April to June 2026 and
 * stay in the past tense of that time. The corrections of 2026-08-11 stand: the 124-bit soundness figure is withdrawn,
 * the unlinked compute-unit and net-SOL numbers are gone. Where a line made a claim about TODAY
 * that has since changed, it now says what changed and when, with its source:
 *  - the pool withdrawal: from the web app it runs on circuit 7 and publishes
 *    no commitment (README.md, "What v1 does protect"); the phone still
 *    republishes it;
 *  - the relayer nodes were retired on 2026-08-28, and p01_liquidity's pool was
 *    set inactive on 2026-09-22 (drainable, audit F27; docs/CLAIMS.md K134);
 *  - the mobile app and the extension are paused: the current verifier rejects
 *    their proofs (README.md);
 *  - the audit status is "not externally audited": an internal, AI-assisted
 *    audit has run (README.md, Security status).
 *
 * Frozen literals in the copy: p01_liquidity, p01_relayer, denominated_pool_v2,
 * denominated_pool_v4, subscribe_private, specter-sdk. Never rebranded.
 *
 * No t() calls: this route has never been translated, so there is no key to
 * restore. The localised chrome comes from StyxHeader and StyxFooter.
 */
interface WeekUpdate {
  week: number;
  title: string;
  date: string;
  status: "published" | "coming-soon";
  video?: string;
  highlights: string[];
}

const updates: WeekUpdate[] = [
  {
    week: 1,
    title: "Superteam Ireland & Dublin",
    date: "April 6 - 12, 2026",
    status: "published",
    highlights: [
      "Listed as a Superteam Ireland project",
      "Entered the Colosseum Frontier hackathon, an entry and not an outcome. The event has since closed",
      "Booked five days at Dogpatch Labs in Dublin to build in person",
    ],
  },
  {
    week: 2,
    title: "Hash-Based STARK Migration",
    date: "April 13 - 19, 2026",
    status: "published",
    highlights: [
      "Moved the six circuits off Groth16 onto hash-based STARKs: Poseidon and Merkle trees, with no elliptic curves anywhere in the proof. Wallets and transaction signatures stayed Ed25519",
      "A FRI verifier running as a Solana program, with no trusted setup",
      "DEEP-ALI composition wired across the circuits. The soundness figure published here at the time was wrong: the FRI rate was later measured at one half rather than one sixteenth, and the verifier had no DEEP binding yet. The number is withdrawn, not restated",
      "Merkle-Update AIR verifying on-chain inside Solana's compute limit. The compute-unit figure once quoted here is stale and is not repeated",
      "p01_liquidity deployed on devnet as the unshield liquidity pool. It was found drainable later (audit F27), and its pool was set inactive on 2026-09-22",
      "The WASM prover, the extension and SDK v2 all ported to the new circuits. No test count is quoted here. The only on-device proving figure ever measured is circuit 3 at 1,482 ms on 2026-08-03 (docs/HISTORY.md), and a withdrawal still does not complete on a phone with the installed build, so on-device proving is unfinished rather than shipped",
    ],
  },
  {
    week: 3,
    title: "Colosseum Submitted & v0.9.9 Shipped",
    date: "April 20 - 26, 2026",
    status: "published",
    highlights: [
      "Submitted to the Colosseum Frontier hackathon, accelerator track. A submission, not a result, and the event has since closed",
      "Pitch deck and economic charter published as PDFs on the marketing site",
      "Service registry deployed on devnet with four demo service entries. Those entries were placeholders; no streaming provider is or was involved",
      "useServiceRegistry hook wired in, release APK demoed on an Android handset",
      "v0.9.9 tagged internally, denominated_pool_v2 seed bump, 13 fresh pools",
      "Merkle proof rebuild from chain events. Note recovery ran end to end on the cases tested",
      "abandonNote action added, and the destructive walletStore init wipe fixed",
      "Marketing refresh on the web app, plus a Hermes Buffer compatibility fix in specter-sdk",
    ],
  },
  {
    week: 4,
    title: "Five Days in Dublin & Proofs End-to-End",
    date: "April 27 - May 3, 2026",
    status: "published",
    highlights: [
      "Five days in Dublin with Superteam Ireland, face to face with builders, founders and investors",
      "Met Diarmuid (Superteam IE) and Alejandro Gutierrez (Lead Superteam IE / Blockchain Ireland)",
      "Pete Townsend's talk on finding product-market fit in Web3 at Buildstation re-shaped the roadmap",
      "Merkle root divergence fixed via replayMerkleProofFromEvents. The notes that had gone unrecoverable came back in the cases tested",
      "Unshield lifecycle: 5 cascading bugs closed, per-pool counter via findSafeShieldCounter",
      "V3 STARK pools deployed on devnet, v1.0.0 tagged internally",
      "Applied to CastleDAO Ireland (August 2026)",
    ],
  },
  {
    week: 5,
    title: "V3 End-to-End, Opacity Sprint & Multi-Relayer",
    date: "May 4 - May 10, 2026",
    status: "published",
    highlights: [
      "V3 STARK transfer ran end to end on devnet: send, encode, import, mature, unshield. The net SOL figure once quoted here had no signature published beside it, so it is gone",
      "The transaction-opacity sprint landed its parts: p01_relayer wired into V3 (Phase A), event scrubbing on chain (Phase B), a uniform proof size (Phase C), fee_escrow PDAs (Phase E). None of that broke the link between a deposit and its withdrawal at the time: the withdrawal republished the deposit commitment. Since then a web withdrawal runs on circuit 7 and publishes no commitment, while a phone withdrawal still republishes it. On the web path this deployment hands you an older note, so it still knows which note is yours",
      "Multi-relayer sprint: auto-rotation, a liveness filter, chunked submit_job, and lazy reputation decay against Sybils. The hosted relayer nodes were retired on 2026-08-28",
      "V4 pool seed bump (denominated_pool_v4), 13 fresh pools, leaving the un-decodable legacy events behind",
      "subscribe_private V3 fixes: Rust structs moved from V2 to V3, mobile instruction-builder placeholders, stark_proof_buffer made writable, 4 cascading bugs closed",
      "Mobile UI gained two modes (Classique and Privé) with V3 routing in subscribe.tsx and (streams)/[id].tsx, an explicit note picker, and withKeepAwake",
      "subscribe_private vault creation validated on chain. The PDA is shown truncated here (FG3DPX6SN…), so it is not something a reader can resolve from this page",
      "Quantum Wallet UX design document written as the specification for the months after judging",
    ],
  },
  {
    week: 6,
    title: "Dev3pack Placing & Demo Day",
    date: "May 11 - May 17, 2026",
    status: "published",
    highlights: [
      "Ranked second on the Solana track at the Dev3pack Global Hackathon, per the organizers' leaderboard snapshot of 11 May 2026 (hack.dev3pack.xyz)",
      "Went live on X during the Demo Day window, with a streaming-subscription demo flow as the headline. The service in that demo was ours",
      "Marketing site and pitch materials refreshed off the back of both",
    ],
  },
  {
    week: 7,
    title: "Device Builds & Hardening",
    date: "May 18 - May 24, 2026",
    status: "published",
    highlights: [
      "Android release build pipeline stabilized on Windows: worklets, then the app. That build produced an internal release APK of roughly 96 MB",
      "Device smoke-test workflow via the bundled release APK over adb",
      "Roadmap re-shaped after Pete Townsend's talk on finding product-market fit in Web3",
    ],
  },
  {
    week: 8,
    title: "Stabilization · STARK Unshield & Relayers",
    date: "May 25 - May 31, 2026",
    status: "published",
    highlights: [
      "C3 merkle_path verifier fixed on devnet. The non-trivial paths that had been failing unshielded in the cases tested",
      "Fixed a Noble shim regression that had broken transaction serialization",
      "Second relayer brought online on Fly (Frankfurt) with the dormant-node self-heal. Both hosted nodes were retired on 2026-08-28",
      "Privy recovery seed persisted offline, which killed the boot-time signing hang",
    ],
  },
  {
    week: 9,
    title: "Privy Removal & Extension Parity",
    date: "June 1 - June 7, 2026",
    status: "published",
    highlights: [
      "Removed Privy. The local wallet became the default signer, with no remote-signing dependency",
      "Extension caught up with mobile: denominated note transfer, relayer-routed private unshield, license keys that carry no account, Standard and ZK modes, scan-import device pairing, and phone-to-extension connect",
      "Shipped relayer RPC bad-slot self-healing and the live health indicator. The relayer nodes were retired on 2026-08-28, and the indicator went with them",
      "v1.0.2 and Chrome extension v0.5.0 tagged. Both are internal tags; this page does not link a download. The mobile app and the extension are paused since: the current verifier rejects their proofs",
    ],
  },
];

/** Zero-padded week number. */
function weekNumeral(week: number) {
  return String(week).padStart(2, "0");
}

export default function UpdatesPage() {
  const [playingVideo, setPlayingVideo] = React.useState<number | null>(null);
  const last = updates[updates.length - 1];

  return (
    <StyxShell>
      <ContentMast
        waves="corner"
        overline={<>Styx Protocol &middot; Formerly Protocol 01 &middot; Building in public</>}
        title={
          <>
            {/* The page's whole text-gleam budget, spent on one word. */}
            Nine weeks, <em className="styx-em styx-gleam-strong">logged</em>.
          </>
        }
        lede={
          <>
            A record of what was built, what broke, and which claims did not survive being
            measured. Where an entry once carried a number this page could not stand behind, the
            number is gone and the correction is in the entry.
          </>
        }
        aside={
          <div className="cx-updates-range">
            {/* One of the veil's squares per logged week: the log as a count. */}
            <ol
              className="styx-cells cx-updates-cells"
              aria-hidden="true"
              style={{ "--cells": updates.length, "--cells-narrow": updates.length } as CSSProperties}
            >
              {updates.map((u) => (
                <li key={u.week} data-state={u.status === "published" ? "done" : undefined} />
              ))}
            </ol>
            <p className="cx-mast-note">
              {/* {" "} is load-bearing: SWC drops the leading space of a text
                  node that runs onto the next line. */}
              {`Weeks 01 to ${weekNumeral(last.week)}`}
              {" · April 6 to June 7, 2026"}
            </p>
          </div>
        }
        actions={
          <a className="styx-btn-ghost" href={`#week-${last.week}`}>
            Latest entry
          </a>
        }
        note={
          <span className="cx-status">
            <span className="cx-status-tag">Devnet only</span>
            Styx has had no external audit, and there is no mainnet deployment.
          </span>
        }
        wideAside
      />

      {/* ── The one admission ──────────────────────────────────────────── */}
      <section className="styx-container cx-updates-admission" aria-label="Current state of this log">
        <div className="styx-admission">
          <p className="styx-admission-title">The log stops at week 9</p>
          <p className="styx-admission-body">
            The last entry covers June 1 to 7, 2026, and nothing has been added since. Read this as
            a record of nine weeks in spring 2026, not as the current state of the software, and
            not as a promise of a weekly cadence. The standing facts have not changed: devnet only,
            no external audit, no mainnet deployment.
          </p>
          {/* v2 switch on (docs essentials, 2026-10-07): the one dated fact since the log stopped. */}
          {isStyxV2() ? (
            <p className="styx-admission-body" data-testid="updates-v2">
              Since 2026-10-07, Styx v2 runs on Solana devnet at styx.cash. What it changes since v1, line by line
              with the test or the devnet log behind each, is in the{" "}
              <a href="/changelog" className="styx-link">
                v2 changelog
              </a>
              .
            </p>
          ) : null}
        </div>
      </section>

      {/* ── The log ────────────────────────────────────────────────────── */}
      <section className="styx-section cx-open" aria-label="Weekly entries">
        <div className="styx-container">
          <ol className="cx-log">
            {updates.map((update) => {
              const numeral = weekNumeral(update.week);
              return (
                <li key={update.week} id={`week-${update.week}`} className="cx-log-entry">
                  <div className="cx-log-when">
                    <strong>Week {numeral}</strong>
                    <span>{update.date}</span>
                    <span>
                      {update.status === "published" ? (
                        <span className="styx-chip">
                          <span className="styx-dot" aria-hidden="true" />
                          Shipped
                        </span>
                      ) : (
                        <span className="styx-chip">
                          <Clock size={11} aria-hidden="true" />
                          Not written yet
                        </span>
                      )}
                    </span>
                  </div>

                  <div className="cx-updates-body">
                    <h2 className="cx-log-title">{update.title}</h2>

                    {update.status === "published" && (
                      <div className={update.video ? "cx-updates-media" : undefined}>
                        {update.video && (
                          <Reveal className="styx-panel styx-reveal">
                            <div className="cx-updates-video">
                              {playingVideo === update.week ? (
                                <video src={update.video} controls autoPlay />
                              ) : (
                                <button
                                  onClick={() => setPlayingVideo(update.week)}
                                  className="cx-updates-play"
                                  aria-label={`Play video, Week ${update.week}: ${update.title}`}
                                >
                                  <video src={update.video} muted />
                                  <span className="styx-btn">
                                    <Play size={13} aria-hidden="true" />
                                    Play
                                  </span>
                                </button>
                              )}
                            </div>
                          </Reveal>
                        )}

                        <Reveal className="styx-reveal">
                          <ul className="styx-points cx-updates-points">
                            {update.highlights.map((h, j) => (
                              <li key={j}>{h}</li>
                            ))}
                          </ul>
                        </Reveal>
                      </div>
                    )}

                    {update.status === "coming-soon" && (
                      <p className="styx-mono">This entry is not written yet.</p>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
      </section>

      {/* ── Follow along ───────────────────────────────────────────────── */}
      <section className="styx-section">
        <div className="styx-container styx-section-grid">
          <div className="styx-section-label cx-chapter-head">
            <p className="styx-eyebrow">
              <span>10</span>
              <span>Follow along</span>
            </p>
            <h2 className="styx-h2 cx-chapter-title">The next entry gets written the same way.</h2>
          </div>
          <div>
            <p className="styx-lede">
              Where a number could not be checked, it was removed or marked as internal, and where
              the old version guessed, the entry now says so. Several entries above still rest on
              records only the founder or the event organizers hold, and they are labelled that way.
            </p>
            <div className="styx-btn-row" style={{ marginTop: "2rem" }}>
              <a
                className="styx-btn"
                href="https://x.com/Slashy_fx"
                target="_blank"
                rel="noopener noreferrer"
              >
                Follow on X
              </a>
              <Link className="styx-btn-ghost" href="/roadmap">
                View roadmap
              </Link>
            </div>
            <p className="styx-note" style={{ marginTop: "1.5rem" }}>
              That X account is the founder&apos;s personal one, which is where these updates were
              posted. The project account is linked in the footer.
            </p>
          </div>
        </div>
      </section>
    </StyxShell>
  );
}
