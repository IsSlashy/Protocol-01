import type { Metadata } from "next";
import StyxShell from "../_styx/StyxShell";
import LegalHero from "../_legal/LegalHero";
import LegalContents from "../_legal/LegalContents";
import LegalPart from "../_legal/LegalPart";
import LegalDoors from "../_legal/LegalDoors";
/* Both licence texts are verbatim copies of files in the repository, kept in
 * ./licenseText.ts and compared with the files by
 * __tests__/pages/LicensesPage.test.tsx. */
import {
  PROJECT_LICENSE_TEXT,
  MIT_LICENSE_TEXT_BEFORE_POLYFORM,
  NTSC_RS_LICENSE_TEXT,
} from "./licenseText";

/* THE LOOK (2026-09-30, the redesign on the front end Spizz made for Styx): a
   document, as /privacy and /terms are (app/_legal). A paper hero, the words
   first, the parts and the dependency groups listed on the left,
   the licences on the right, and the other legal documents as ink doors at
   the foot. No licence text sits behind a reveal any more: Reveal starts its
   element at opacity 0 until a script runs, and a licence that is invisible
   without JavaScript is a licence the page did not show. */

export const metadata: Metadata = {
  title: "Licenses and attributions | Styx Protocol",
  description:
    "Styx Protocol, formerly Protocol 01, is source-available under the PolyForm Strict License 1.0.0. Every commit before the relicensing commit, and every npm version published before 2026-09-22, is available under the MIT License. Its dependencies keep their own licenses.",
};

/* Identifier frozen: it contains "P01_". Renaming strings of that shape is how
   this repository loses funds, so the rule is applied without exceptions, even
   to a harmless local constant. */
const P01_PACKAGES = [
  {
    name: "Styx Protocol: core protocol and applications",
    license: "PolyForm Strict 1.0.0",
    description:
      "The wallet application, browser extension, Solana programs, proof circuits and SDK sources in this repository are source-available under the PolyForm Strict License 1.0.0, with Volta Team as licensor. Anyone may read, build, run and verify them for noncommercial purposes: research, audit, replaying the benchmark. Commercial use (including production deployment by a business), changes or new works based on the code, and redistribution need a separate written license from Volta Team. Every commit before the one that replaced the MIT License with PolyForm Strict, and every npm version published before 2026-09-22, are available under the MIT License. The full texts live in LICENSE and LICENSE-MIT-BEFORE-POLYFORM at the repository root and are reproduced below, unedited.",
    url: "https://github.com/IsSlashy/Protocol-01-releases",
  },
];

/* Every row below was checked against the manifests in this repository, and the
   licence column repeats what each package's own metadata declares.
   Removed on 2026-08-11 because the claim was not true:
     - "axios (via fetch)": axios is a dependency of no workspace package.
     - "@privy-io/expo": no @privy-io package appears in any manifest any more.
     - "wasmer": appears in no Cargo.toml, and the URL 404s.
   Four URLs under a `nicola/` org that owns none of these projects were
   repointed at the repositories the packages themselves declare.
   poseidon-lite is the one row with no live upstream repository. Measured
   2026-08-11: github.com/vimwitch/poseidon-lite 301s to
   github.com/chancehudson/poseidon-lite, and that target is a 404 because the
   chancehudson account itself no longer exists. The package is a real direct
   dependency (the root package.json plus specter-sdk and apps/mobile; the
   zk-sdk, zkspl-sdk and privacy-toolkit manifests were deleted and privacy-sdk
   dropped it on 2026-09-23), so the row
   stays and points at the npm page, which is live and declares MIT. Do not
   "restore" either GitHub URL without re-measuring it. */
const DEPENDENCIES = [
  {
    category: "Blockchain and cryptography",
    packages: [
      { name: "@solana/web3.js", license: "MIT", url: "https://github.com/solana-labs/solana-web3.js" },
      { name: "@solana/spl-token", license: "Apache-2.0", url: "https://github.com/solana-labs/solana-program-library" },
      { name: "Anchor Framework", license: "Apache-2.0", url: "https://github.com/coral-xyz/anchor" },
      { name: "winterfell", license: "MIT", url: "https://github.com/novifinancial/winterfell" },
      { name: "sha2", license: "MIT / Apache-2.0", url: "https://github.com/RustCrypto/hashes" },
      { name: "poseidon-lite", license: "MIT", url: "https://www.npmjs.com/package/poseidon-lite" },
      { name: "@noble/hashes", license: "MIT", url: "https://github.com/paulmillr/noble-hashes" },
      { name: "@noble/post-quantum", license: "MIT", url: "https://github.com/paulmillr/noble-post-quantum" },
      { name: "tweetnacl", license: "Unlicense", url: "https://github.com/dchest/tweetnacl-js" },
    ],
  },
  {
    category: "Mobile and UI framework",
    packages: [
      { name: "React Native", license: "MIT", url: "https://github.com/facebook/react-native" },
      { name: "Expo", license: "MIT", url: "https://github.com/expo/expo" },
      { name: "expo-router", license: "MIT", url: "https://github.com/expo/expo" },
      { name: "expo-blur", license: "MIT", url: "https://github.com/expo/expo" },
      { name: "expo-linear-gradient", license: "MIT", url: "https://github.com/expo/expo" },
      { name: "expo-haptics", license: "MIT", url: "https://github.com/expo/expo" },
      { name: "expo-secure-store", license: "MIT", url: "https://github.com/expo/expo" },
      { name: "react-native-reanimated", license: "MIT", url: "https://github.com/software-mansion/react-native-reanimated" },
      { name: "react-native-safe-area-context", license: "MIT", url: "https://github.com/th3rdwave/react-native-safe-area-context" },
    ],
  },
  {
    category: "Keys and encoding",
    packages: [
      { name: "@scure/bip39", license: "MIT", url: "https://github.com/paulmillr/scure-bip39" },
      { name: "bs58", license: "MIT", url: "https://github.com/cryptocoinjs/bs58" },
    ],
  },
  {
    category: "State management",
    packages: [
      { name: "zustand", license: "MIT", url: "https://github.com/pmndrs/zustand" },
    ],
  },
  {
    category: "Web and build tools",
    packages: [
      { name: "Next.js", license: "MIT", url: "https://github.com/vercel/next.js" },
      { name: "Tailwind CSS", license: "MIT", url: "https://github.com/tailwindlabs/tailwindcss" },
      { name: "TypeScript", license: "Apache-2.0", url: "https://github.com/microsoft/TypeScript" },
      { name: "Vite", license: "MIT", url: "https://github.com/vitejs/vite" },
      { name: "ntsc-rs (the landing's picture filter, /styx/ntsc.wasm)", license: "MIT (offered as MIT OR ISC OR Apache-2.0)", url: "https://github.com/ntsc-rs/ntsc-rs" },
    ],
  },
  {
    category: "Rust backend, prover service",
    packages: [
      { name: "axum", license: "MIT", url: "https://github.com/tokio-rs/axum" },
      { name: "tokio", license: "MIT", url: "https://github.com/tokio-rs/tokio" },
      { name: "ark-bn254", license: "MIT / Apache-2.0", url: "https://github.com/arkworks-rs/curves" },
    ],
  },
];

/* Counted, never typed. A hand-written total on a licences page is a claim that
   silently rots the next time a row is added or removed. */
const DEPENDENCY_COUNT = DEPENDENCIES.reduce(
  (total, group) => total + group.packages.length,
  0,
);

/** The anchor of a dependency group, for the contents on the left. */
function groupId(category: string) {
  return `deps-${category.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "")}`;
}

export default function Licenses() {
  return (
    <StyxShell>
      <LegalHero
        overline={<>Styx Protocol &middot; Legal &middot; Licenses</>}
        title={
          <>
            Licenses and <em className="styx-em">attributions</em>.
          </>
        }
        meta={
          <div className="styx-legal-chips">
            <span className="styx-chip">
              <span className="styx-dot" aria-hidden="true" />
              This repository: PolyForm Strict 1.0.0
            </span>
            <span className="styx-chip">{DEPENDENCY_COUNT} packages listed</span>
          </div>
        }
      />

      <div className="styx-container styx-legal-body">
        <aside className="styx-legal-aside">
          <LegalContents
            label="Contents"
            items={[
              { id: "our-license", n: "01", title: "Our license" },
              {
                id: "third-party",
                n: "02",
                title: "Third party",
                sub: [
                  ...DEPENDENCIES.map((group) => ({
                    id: groupId(group.category),
                    title: group.category,
                  })),
                  { id: "ntsc-rs", title: "The ntsc-rs notice" },
                ],
              },
              { id: "notice", n: "03", title: "Notice" },
            ]}
          />
        </aside>

        <article className="styx-legal-doc">
          <div className="styx-legal-intro">
            <p className="styx-legal-lede">
              Styx Protocol, formerly Protocol 01, is assembled out of other
              people&apos;s work. This page names that work, states the licence it
              arrives under, and links to the project itself. Rows that named a
              package this repository does not use were deleted rather than
              reworded. Upstream repositories still get renamed, transferred and
              deleted, so a link here can go stale between edits; where a
              project&apos;s own repository has disappeared, the row points at the
              registry the dependency is installed from.
            </p>
          </div>

          {/* ── 01 · Our license ─────────────────────────────────────── */}
          <LegalPart
            id="our-license"
            n="01"
            label="Our license"
            heading="This repository is source-available."
          >
            <div className="styx-legal-stack">
              {P01_PACKAGES.map((pkg) => (
                <div key={pkg.name} className="styx-legal-card styx-legal-card-wide">
                  <h3 className="styx-h3">{pkg.name}</h3>
                  <div
                    className="styx-btn-row"
                    style={{ alignItems: "center", gap: "1.25rem", margin: "0.4rem 0 1rem" }}
                  >
                    <span className="styx-chip">{pkg.license}</span>
                    <a
                      className="styx-link styx-mono"
                      href={pkg.url}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      View source
                    </a>
                  </div>
                  <div className="styx-prose">
                    <p>{pkg.description}</p>
                  </div>
                </div>
              ))}

              <div className="styx-admission">
                <p className="styx-admission-title">Commercial licenses</p>
                <p className="styx-admission-body">
                  Noncommercial use needs no permission beyond the license below:
                  read the code, build it, run it, verify a proof, replay the
                  benchmark. Commercial use (including production deployment by a
                  business), changes or new works based on the code, and
                  redistribution need a separate written license from Volta Team,
                  the licensor. This page is where
                  those requests start: write to the address in the notice below.
                </p>
              </div>

              <div className="styx-prose">
                <p>
                  What was already published stays published under MIT. Every
                  commit of this repository before the one that replaced the MIT
                  License with PolyForm Strict, and every @protocol-01 npm version
                  published before 2026-09-22, are available under the MIT
                  License: a license already granted is not withdrawn. The
                  relicensing commit and later ones, and npm versions published
                  from 2026-09-22 on, ship under PolyForm Strict 1.0.0.
                </p>
              </div>

              <div className="styx-code-panel">
                <div className="styx-code-head">
                  <span>PolyForm Strict License 1.0.0 &middot; /LICENSE</span>
                  <span>Verbatim</span>
                </div>
                <pre className="styx-code">
                  <code>{PROJECT_LICENSE_TEXT}</code>
                </pre>
              </div>

              <div className="styx-code-panel">
                <div className="styx-code-head">
                  <span>MIT License &middot; every commit before the relicense</span>
                  <span>Verbatim</span>
                </div>
                <pre className="styx-code">
                  <code>{MIT_LICENSE_TEXT_BEFORE_POLYFORM}</code>
                </pre>
              </div>
            </div>
          </LegalPart>

          {/* ── 02 · Third party ─────────────────────────────────────── */}
          <LegalPart
            id="third-party"
            n="02"
            label="Third party"
            heading={`${DEPENDENCY_COUNT} packages we did not write.`}
          >
            <div className="styx-legal-stack">
              <div className="styx-prose">
                <p>
                  These are the direct dependencies of the wallet, the extension,
                  the web app, the Solana programs and the prover service. Each
                  row repeats the licence that project declares in its own package
                  metadata, and links to the project&apos;s repository, or to its
                  registry page where that repository no longer exists.
                </p>
                <p>
                  The proof stack is hash-based: winterfell, SHA-256 and
                  Poseidon, with no elliptic curve anywhere in the proof. The
                  older Groth16 tooling (circom, snarkjs) is no longer a
                  dependency: the last root test scripts that installed it were
                  removed on 2026-09-23.
                </p>
              </div>

              {DEPENDENCIES.map((group) => (
                <div key={group.category} id={groupId(group.category)}>
                  <h3 className="styx-legal-group-title">{group.category}</h3>
                  <div className="styx-table-wrap">
                    <table className="styx-table">
                      <thead>
                        <tr>
                          <th>Package</th>
                          <th>License</th>
                        </tr>
                      </thead>
                      <tbody>
                        {group.packages.map((pkg) => (
                          <tr key={pkg.name}>
                            <td>
                              <a
                                className="styx-link"
                                href={pkg.url}
                                target="_blank"
                                rel="noopener noreferrer"
                              >
                                {pkg.name}
                              </a>
                            </td>
                            <td>
                              <span className="styx-mono">{pkg.license}</span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ))}

              {/* ntsc-rs is not a package the build installs: it ships as a
                  compiled module, public/styx/ntsc.wasm, the NTSC filter over
                  the landing's scene (added 2026-09-29 with Spizz's front end).
                  Its licence asks for its notice to go with it, so the notice
                  is printed here, verbatim, and served beside the module. */}
              <div className="styx-code-panel" id="ntsc-rs">
                <div className="styx-code-head">
                  <span>MIT License &middot; ntsc-rs, compiled to /styx/ntsc.wasm</span>
                  <span>Verbatim</span>
                </div>
                <pre className="styx-code">
                  <code>{NTSC_RS_LICENSE_TEXT}</code>
                </pre>
              </div>
            </div>
          </LegalPart>

          {/* ── 03 · Notice ──────────────────────────────────────────── */}
          <LegalPart
            id="notice"
            n="03"
            label="Notice"
            heading="This list is not exhaustive."
          >
            <div className="styx-legal-stack">
              <div className="styx-prose">
                <p>
                  Only direct dependencies are named. A build resolves far more
                  than this, and the count changes with every lockfile. Read the
                  tables as an honest map of what the project chose, not as a
                  complete bill of materials.
                </p>
                <p>
                  The authoritative licence for any package is the text in that
                  package&apos;s own repository, not the identifier in our table.
                  If an attribution here is missing or wrong, write to{" "}
                  <a className="styx-link" href="mailto:legal@protocol-01.com">
                    legal@protocol-01.com
                  </a>
                  .
                </p>
              </div>

              <div className="styx-admission">
                <p className="styx-admission-title">
                  Read this before you rely on it
                </p>
                <p className="styx-admission-body">
                  Two things a reader must not miss. Every package above carries
                  transitive dependencies under their own terms, which this page
                  does not enumerate, so a legal review cannot stop here. And the
                  warranty disclaimer in the licence above is meant literally:
                  this is unaudited devnet software, with no mainnet deployment.
                </p>
              </div>
            </div>
          </LegalPart>
        </article>
      </div>

      {/* ── The other documents ────────────────────────────────────────── */}
      <LegalDoors
        doors={[
          { href: "/privacy", title: "Privacy policy" },
          { href: "/terms", title: "Terms of service" },
          { href: "/", title: "Home" },
        ]}
      />
    </StyxShell>
  );
}
