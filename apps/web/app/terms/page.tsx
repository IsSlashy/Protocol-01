import type { Metadata } from "next";
import type { ReactNode } from "react";
import Link from "next/link";
import StyxShell from "../_styx/StyxShell";
import LegalHero from "../_legal/LegalHero";
import LegalContents from "../_legal/LegalContents";
import LegalPart from "../_legal/LegalPart";
import LegalDoors from "../_legal/LegalDoors";

/* Server component on purpose: this page exports `metadata`, which a
   "use client" file cannot do. There are no t() calls here today and i18n has
   no `terms` namespace, so the page stays English-only and the shell's header
   and footer keep their own keys. Adding useT() would force "use client" and
   kill the export below.

   THE LOOK (2026-09-30, the redesign on the front end Spizz made for Styx):
   a document, as /privacy and /licenses are. A paper hero, the words first,
   as Spizz's docs open (app/_legal/LegalHero.tsx), the clauses listed on the left, the
   clauses on the right, each opened by a numbered cell, and the other legal
   documents as ink doors at the foot.

   PRESENTATION ONLY. Every word of the Terms below is the text that shipped
   before this redesign, unchanged: a change to a clause is a change to the
   agreement (Clause 10 sets its notice), and that belongs to the founder and
   counsel, not to a restyle. The custody terms and the disclaimers stay static
   HTML, with no reveal state: a disclaimer that renders invisible without
   JavaScript is a disclaimer that was not given. */

export const metadata: Metadata = {
  title: "Terms of Service | Styx Protocol",
  description:
    "Terms of Service for Styx Protocol, formerly Protocol 01: the conditions governing use of the devnet wallet, browser extension, SDK packages and on-chain programs.",
};

/** The clauses, in order: the contents on the left are built from this list, so the two cannot drift. */
const CLAUSES = [
  { n: "01", title: "Acceptance of Terms" },
  { n: "02", title: "Description of Services" },
  { n: "03", title: "Eligibility" },
  { n: "04", title: "Non-Custodial Nature" },
  { n: "05", title: "Acceptable Use" },
  { n: "06", title: "Intellectual Property" },
  { n: "07", title: "Disclaimers" },
  { n: "08", title: "Limitation of Liability" },
  { n: "09", title: "Indemnification" },
  { n: "10", title: "Modifications" },
  { n: "11", title: "Termination" },
  { n: "12", title: "Governing Law" },
  { n: "13", title: "Contact" },
] as const;

type ClauseNumber = (typeof CLAUSES)[number]["n"];

/**
 * One clause: the numbered cell, then the heading. The cell is decoration
 * (aria-hidden), so the heading says "Clause 7" to a screen reader itself; the
 * number stays addressable, and no clause body cross-references a number that
 * this layout moved.
 */
function Clause({ n, children }: { n: ClauseNumber; children: ReactNode }) {
  const clause = CLAUSES.find((c) => c.n === n)!;
  return (
    <LegalPart
      id={`clause-${n}`}
      n={n}
      heading={
        <>
          <span className="styx-sr-only">Clause {Number(n)}: </span>
          {clause.title}
        </>
      }
    >
      {children}
    </LegalPart>
  );
}

function Steps({ items }: { items: ReactNode[] }) {
  return (
    <ul className="styx-steps">
      {items.map((item, i) => (
        <li className="styx-step" key={i}>
          <span className="styx-step-index">{String(i + 1).padStart(2, "0")}</span>
          <p className="styx-step-body">{item}</p>
        </li>
      ))}
    </ul>
  );
}

export default function TermsOfService() {
  return (
    <StyxShell>
      <LegalHero
        overline={<>Styx Protocol &middot; Legal</>}
        title="Terms of Service"
        meta={
          <>
            <p className="styx-legal-date">
              <span>Last updated:</span>September 22, 2026
            </p>
            <div className="styx-legal-chips">
              <span className="styx-chip">
                <span className="styx-dot" aria-hidden="true" />
                Devnet
              </span>
              <span className="styx-chip">Not audited</span>
            </div>
          </>
        }
      />

      <div className="styx-container styx-legal-body">
        <aside className="styx-legal-aside">
          <LegalContents
            label="Clauses"
            items={CLAUSES.map((c) => ({ id: `clause-${c.n}`, n: c.n, title: c.title }))}
          />
        </aside>

        <article className="styx-legal-doc">
          <div className="styx-legal-intro">
            <p className="styx-legal-lede">
              These Terms govern use of Styx Protocol, formerly Protocol 01: the
              wallet application, the browser extension, the SDK packages
              published to npm, and the programs deployed on Solana devnet.{" "}
              <strong>The software runs on devnet and has not been audited.</strong>
            </p>
            <p className="styx-note">
              First published February 23, 2026. Revised on the date above:
              renamed from Protocol 01 to Styx Protocol, and in the same pass
              the clauses that described the software more generously than it
              behaves were corrected. Clauses 2, 4, 6.2, 7, 10 and 11 changed.
              This note is the record of that revision.
            </p>
            <div className="styx-admission">
              <p className="styx-admission-title">Read this first</p>
              <p className="styx-admission-body">
                Styx Protocol is experimental software deployed on Solana devnet. It
                has not been audited, there is no mainnet deployment, and a
                transaction confirmed on Solana cannot be reversed by us or by
                anyone else. You hold your own keys, which means nobody can restore
                them for you.
              </p>
            </div>
          </div>

          {/* ── 1 ──────────────────────────────────────────────────────── */}
          <Clause n="01">
            <div className="styx-prose">
              <p>
                By accessing or using Styx Protocol (&quot;Styx&quot;, formerly
                Protocol 01), including the mobile application, browser extension,
                SDK packages, smart contracts, and any related services
                (collectively, the &quot;Services&quot;), you agree to be bound by
                these Terms of Service (&quot;Terms&quot;). If you do not agree to
                these Terms, do not use the Services.
              </p>
              <p>
                These Terms constitute a legally binding agreement between you and
                the Styx Protocol team (&quot;we&quot;, &quot;us&quot;, or
                &quot;our&quot;).
              </p>
            </div>
          </Clause>

          {/* ── 2 ──────────────────────────────────────────────────────── */}
          <Clause n="02">
            <div className="styx-prose">
              <p>
                Styx Protocol is a non-custodial Solana wallet and privacy protocol.
                Everything listed below is deployed on Solana devnet only. The
                Services provide:
              </p>
            </div>
            <Steps
              items={[
                "Non-custodial wallet creation and management on Solana.",
                "Shielded transfers through one shielded pool on Solana devnet. Movements are authorized by hash-based STARK proofs built from Poseidon hashes and Merkle trees, with no elliptic curves in the proof. Recipients can be paid at one-time stealth addresses sealed with hybrid X25519 and ML-KEM-768 key encapsulation, the lattice half standardized in FIPS 203. Transaction signatures are Ed25519 and remain classical.",
                "Token transfers, swaps, payment streams, and subscriptions. These run on devnet, and any individual feature may be incomplete, disabled, or withdrawn.",
                "An AI assistant that presents market data for analysis and portfolio review. It is informational only.",
                "SDK packages for developers to integrate Styx privacy features into their applications, published to npm under the @protocol-01 scope.",
              ]}
            />
            <p className="styx-note" style={{ marginTop: "1.5rem" }}>
              This clause describes the Services. It is not a warranty that a
              feature exists, works, or keeps working; Clause 7 governs that.
            </p>
          </Clause>

          {/* ── 3 ──────────────────────────────────────────────────────── */}
          <Clause n="03">
            <div className="styx-prose">
              <p>
                You must be at least 18 years old (or the age of majority in your
                jurisdiction) to use the Services. By using the Services, you
                represent and warrant that you meet this requirement and that you
                are not subject to sanctions or located in a jurisdiction where use
                of cryptocurrency services is prohibited.
              </p>
            </div>
          </Clause>

          {/* ── 4 ──────────────────────────────────────────────────────── */}
          <Clause n="04">
            <div className="styx-prose" style={{ marginBottom: "1.5rem" }}>
              <p>
                Styx Protocol is a <strong>non-custodial</strong> service. This
                means:
              </p>
            </div>
            <div className="styx-legal-cards styx-legal-cards-3">
              <div className="styx-legal-card">
                <p className="styx-card-value">You control your keys.</p>
                <p className="styx-card-note">
                  Your private keys and seed phrases are generated and stored
                  exclusively on your device. We never have access to them.
                </p>
              </div>
              <div className="styx-legal-card">
                <p className="styx-card-value">You are responsible for security.</p>
                <p className="styx-card-note">
                  If you lose your seed phrase, we cannot recover your wallet or
                  your funds. There is no password reset and no account recovery of
                  any kind: every wallet is generated locally, and we hold nothing
                  that could restore one.
                </p>
              </div>
              <div className="styx-legal-card">
                <p className="styx-card-value">Transactions are irreversible.</p>
                <p className="styx-card-note">
                  Once a transaction is confirmed on the Solana blockchain, it
                  cannot be reversed, cancelled, or refunded by us.
                </p>
              </div>
            </div>
          </Clause>

          {/* ── 5 ──────────────────────────────────────────────────────── */}
          <Clause n="05">
            <div className="styx-prose">
              <p>
                You agree to use the Services only for lawful purposes. You shall
                not:
              </p>
            </div>
            <Steps
              items={[
                "Use the Services to launder money, finance terrorism, or engage in any activity that violates applicable laws or regulations.",
                "Attempt to exploit, reverse-engineer, or compromise the security of the smart contracts, relayer, or any component of the protocol outside of authorized security research.",
                "Use the Services to harass, defraud, or harm other users.",
                "Misrepresent your identity or affiliation with Styx Protocol.",
                "Use automated systems (bots, scrapers) to interact with the Services in a manner that degrades performance for other users.",
              ]}
            />
          </Clause>

          {/* ── 6 ──────────────────────────────────────────────────────── */}
          <Clause n="06">
            <div className="styx-prose">
              <h3 className="styx-h3">6.1 Styx Protocol Rights</h3>
              <p>
                All intellectual property rights in the Services, including but not
                limited to the source code, smart contracts, STARK circuits, SDK,
                user interface designs, branding, trademarks, and documentation, are
                owned by or licensed to the Styx Protocol team.
              </p>

              <h3 className="styx-h3">6.2 Current License</h3>
              <p>
                Styx Protocol is source-available under the{" "}
                <strong>PolyForm Strict License 1.0.0</strong>, with Volta Team as
                licensor. It covers the repository from the commit that replaced
                the MIT License with it onward, and every @protocol-01 npm version
                published from September 22, 2026 on. You may read, build, run and
                verify the software for noncommercial purposes, such as research,
                audit or replaying the benchmark, and for the other permitted
                purposes the license defines. Commercial use (including production
                deployment by a business), changes or new works based on the
                software, and distribution need a separate written license from
                Volta Team; see{" "}
                <Link href="/licenses" className="styx-link">
                  https://styx.cash/licenses
                </Link>
                . PolyForm Strict 1.0.0 is not an open-source license.
              </p>

              <h3 className="styx-h3">6.3 License Transition</h3>
              <p>
                Every commit of the Styx Protocol repository before the commit that
                replaced the MIT License with PolyForm Strict 1.0.0, and every
                @protocol-01 npm package version published before September 22,
                2026, is available under the MIT License, with the rights that
                license grants. That grant is not revocable and it is not
                withdrawn. Where one of those published packages omits a license field
                in its metadata, that omission is a packaging defect and not a
                license withheld: the MIT terms govern that version too. Versions
                published from September 22, 2026 on ship under PolyForm Strict
                1.0.0. We reserve the right to change the licensing terms of future
                releases; no particular license is guaranteed for versions not yet
                published.
              </p>

              <h3 className="styx-h3">6.4 User Content</h3>
              <p>
                You retain all rights to any content you create or transmit through
                the Services (e.g., transaction data, messages). We do not claim
                ownership of your on-chain data.
              </p>
            </div>
          </Clause>

          {/* ── 7 ──────────────────────────────────────────────────────── */}
          <Clause n="07">
            <div className="styx-legal-stack">
              {/* The warranty disclaimer, set apart on ink: the site's notice. */}
              <div className="styx-notice">
                <p>
                  THE SERVICES ARE PROVIDED &quot;AS IS&quot; AND &quot;AS
                  AVAILABLE&quot; WITHOUT WARRANTIES OF ANY KIND, WHETHER EXPRESS OR
                  IMPLIED, INCLUDING BUT NOT LIMITED TO WARRANTIES OF
                  MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, AND
                  NON-INFRINGEMENT.
                </p>
                <p>
                  WE DO NOT WARRANT THAT THE SERVICES WILL BE UNINTERRUPTED,
                  ERROR-FREE, SECURE, OR FREE FROM VIRUSES OR OTHER HARMFUL
                  COMPONENTS. YOU USE THE SERVICES AT YOUR OWN RISK.
                </p>
              </div>

              <div className="styx-legal-cards styx-legal-cards-2">
                <div className="styx-legal-card">
                  <p className="styx-card-value">No financial advice.</p>
                  <p className="styx-card-note">
                    Nothing in the Services constitutes financial, investment, legal,
                    or tax advice. The AI assistant provides market data for
                    informational purposes only.
                  </p>
                </div>
                <div className="styx-legal-card">
                  <p className="styx-card-value">Blockchain risks.</p>
                  <p className="styx-card-note">
                    Cryptocurrency and DeFi protocols carry inherent risks including
                    but not limited to smart contract vulnerabilities, network
                    congestion, validator downtime, and market volatility. The
                    programs behind the Services have not been audited.
                  </p>
                </div>
                <div className="styx-legal-card styx-legal-card-wide">
                  <p className="styx-card-value">Privacy limitations.</p>
                  <p className="styx-card-note">
                    Styx uses hash-based STARK proofs and stealth addresses. Neither
                    makes you anonymous. On the circuit-7 path this build takes by
                    default, a spend publishes no deposit commitment, so it cannot be
                    matched to its deposit that way. Three things remain, and each is
                    enough on its own: every Solana transaction has a fee payer whose
                    own funding history is public, the pool holds too few participants
                    to hide a payment in a crowd, and a note the newer circuit cannot
                    prove falls back to an older pair that does republish the
                    commitment, which links it to its deposit for anyone reading the
                    chain. On-chain metadata, amounts, transaction timing, and future
                    advances in cryptanalysis reduce what is concealed further. Do not
                    rely on the Services to keep an activity secret.
                  </p>
                </div>
              </div>
            </div>
          </Clause>

          {/* ── 8 ──────────────────────────────────────────────────────── */}
          <Clause n="08">
            <div className="styx-prose">
              <p>
                TO THE MAXIMUM EXTENT PERMITTED BY APPLICABLE LAW, IN NO EVENT SHALL
                THE STYX PROTOCOL TEAM, ITS CONTRIBUTORS, OR AFFILIATES BE LIABLE
                FOR ANY INDIRECT, INCIDENTAL, SPECIAL, CONSEQUENTIAL, OR PUNITIVE
                DAMAGES, INCLUDING BUT NOT LIMITED TO:
              </p>
            </div>
            <Steps
              items={[
                "Loss of funds due to smart contract vulnerabilities.",
                "Loss of access to your wallet due to lost seed phrases.",
                "Unauthorized access to your device or wallet.",
                "Losses arising from blockchain network issues.",
                "Losses arising from reliance on information provided by the AI assistant.",
                "Any damages arising from third-party service failures.",
              ]}
            />
          </Clause>

          {/* ── 9 ──────────────────────────────────────────────────────── */}
          <Clause n="09">
            <div className="styx-prose">
              <p>
                You agree to indemnify, defend, and hold harmless the Styx Protocol
                team and its contributors from any claims, losses, damages,
                liabilities, and expenses (including reasonable legal fees) arising
                from your use of the Services, your violation of these Terms, or
                your violation of any applicable law.
              </p>
            </div>
          </Clause>

          {/* ── 10 ─────────────────────────────────────────────────────── */}
          <Clause n="10">
            <div className="styx-prose">
              <p>
                We reserve the right to modify these Terms at any time. Material
                changes will be communicated through the application or on this site
                with at least 14 days&apos; notice. Your continued use of the
                Services after the effective date of any changes constitutes
                acceptance of the revised Terms.
              </p>
              <p>
                The record of a change lives at the top of this page: the &quot;Last
                updated&quot; date states when this document last changed, and the
                note beside it states which clauses changed. The August 2026
                revision recorded there corrected how this document described the
                software, and it was published without 14 days&apos; advance notice.
              </p>
            </div>
          </Clause>

          {/* ── 11 ─────────────────────────────────────────────────────── */}
          <Clause n="11">
            <div className="styx-prose">
              <p>
                You may stop using the Services at any time by uninstalling the
                application and ceasing all use. We may restrict access to certain
                features or services at our discretion.
              </p>
              <p>
                Because Styx Protocol is non-custodial, your seed phrase keeps
                control of unshielded SOL and SPL token balances held at your own
                addresses, and those balances remain reachable through any
                compatible Solana wallet. Value inside the shielded pool is
                different. Spending a pool note requires the note records the Styx
                client keeps on your device as well as your seed phrase, and a note
                another user sent you exists only in that local store.{" "}
                <strong>
                  No third-party Solana wallet can spend a pool note, and losing the
                  local store can mean losing access to shielded value even when the
                  seed phrase survives.
                </strong>{" "}
                Withdraw anything you need to keep portable before you stop using
                the Services.
              </p>
            </div>
          </Clause>

          {/* ── 12 ─────────────────────────────────────────────────────── */}
          <Clause n="12">
            <div className="styx-prose">
              <p>
                These Terms shall be governed by and construed in accordance with
                the laws of France, without regard to its conflict of law
                provisions. Any disputes arising under these Terms shall be resolved
                in the courts of Paris, France.
              </p>
            </div>
          </Clause>

          {/* ── 13 ─────────────────────────────────────────────────────── */}
          <Clause n="13">
            <div className="styx-prose" style={{ marginBottom: "1.5rem" }}>
              <p>For questions about these Terms, contact us at:</p>
            </div>
            <div className="styx-legal-card">
              <div className="styx-row">
                <span className="styx-row-key">email</span>
                <span className="styx-row-leader" />
                <span className="styx-row-value">
                  <a href="mailto:legal@protocol-01.com" className="styx-link">
                    legal@protocol-01.com
                  </a>
                </span>
              </div>
            </div>
          </Clause>
        </article>
      </div>

      {/* ── The other documents ────────────────────────────────────────── */}
      <LegalDoors
        doors={[
          { href: "/privacy", title: "Privacy Policy" },
          { href: "/licenses", title: "Licenses" },
          { href: "/", title: "Home" },
        ]}
      />
    </StyxShell>
  );
}
