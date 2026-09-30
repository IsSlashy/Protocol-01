"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import QRCode from "react-qr-code";
import StyxShell from "../_styx/StyxShell";
import StyxVeil from "../_styx/StyxVeil";
import ContentRiver from "../_content/ContentRiver";
import "../_content/content.css";
import "./card.css";

/**
 * /card, the handed-out contact card, in the veil's language (2026-09-30).
 *
 * One screen: the river at rest (ContentRiver) behind, and the card as a sheet
 * of paper the stepped veil frames with its ragged cells (StyxVeil, frame
 * only, no fields), with its label row above and its URL line below. Until the
 * veil is drawn the page is plain paper with the card on it.
 *
 * Shape note: a one-screen vertical card, not a chapters page. It runs under
 * `chrome={false}` because it supplies its own frame, it is noindexed by
 * layout.tsx, and nothing on the site links to it.
 *
 * Everything load-bearing is preserved verbatim: the session-storage key, the
 * 600 ms auto-download, both download hrefs, the four outbound links, the QR
 * payload and the QR's own colours. The payload's NOTE still says "Not
 * audited" because the payload must match the handed-out /slashy.vcf and PDF
 * byte for byte; the visible chip says "no external audit" (an internal,
 * AI-assisted audit has run, README.md Security status).
 */

/* The payload the reader's phone saves. Field values are load-bearing: the URL
   lines in particular are the live domain, not brand copy, so they stay. */
const VCARD = `BEGIN:VCARD
VERSION:3.0
N:Chatbi;Ramy;;;
FN:Ramy Chatbi (Slashy)
NICKNAME:Slashy
ORG:Styx Protocol
TITLE:Founder / Solo Dev
ROLE:Private payments on Solana
EMAIL;TYPE=INTERNET,PREF:amirramy.chatbi@gmail.com
URL;TYPE=WORK:https://protocol-01.dev
URL;TYPE=GitHub:https://github.com/IsSlashy
URL;TYPE=Twitter:https://x.com/Slashy_fx
NOTE:Private payments on Solana. Devnet. Not audited.
END:VCARD`;

const links = [
  {
    label: "GitHub",
    href: "https://github.com/IsSlashy",
    handle: "@IsSlashy",
    icon: (
      <svg viewBox="0 0 24 24" fill="currentColor" width={16} height={16}>
        <path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z" />
      </svg>
    ),
  },
  {
    label: "Twitter / X",
    href: "https://x.com/Slashy_fx",
    handle: "@Slashy_fx",
    icon: (
      <svg viewBox="0 0 24 24" fill="currentColor" width={16} height={16}>
        <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
      </svg>
    ),
  },
  {
    label: "Email",
    href: "mailto:amirramy.chatbi@gmail.com",
    handle: "amirramy.chatbi@gmail.com",
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width={16} height={16}>
        <rect x="3" y="5" width="18" height="14" rx="2" />
        <path d="m3 7 9 6 9-6" />
      </svg>
    ),
  },
  {
    label: "Website",
    href: "https://protocol-01.dev",
    handle: "protocol-01.dev",
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width={16} height={16}>
        <circle cx="12" cy="12" r="10" />
        <path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
      </svg>
    ),
  },
];

export default function CardPage() {
  const [downloaded, setDownloaded] = useState(false);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [veiled, setVeiled] = useState(false);
  const onVeil = useCallback(() => setVeiled(true), []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (sessionStorage.getItem("p01_card_pdf_downloaded") === "1") {
      setDownloaded(true);
      return;
    }
    const timer = setTimeout(() => {
      const a = document.createElement("a");
      a.href = "/slashy-card.pdf";
      a.download = "slashy-protocol01.pdf";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      sessionStorage.setItem("p01_card_pdf_downloaded", "1");
      setDownloaded(true);
    }, 600);
    return () => clearTimeout(timer);
  }, []);

  return (
    <StyxShell chrome={false}>
      {/* The root layout already provides the <main> landmark. */}
      <section className="cx-card" data-veil={veiled ? "drawn" : "paper"}>
        <div className="cx-card-stage">
          {/* The box the veil lays its grid on: the stage rounded up to a
              whole pixel (.cx-mast-fold in app/_content/content.css), so no
              hairline of the river shows between two rows of cover. */}
          <div ref={stageRef} className="cx-mast-fold" aria-hidden="true" />
          <ContentRiver />
          <div className="cx-card-column">
            {/* ── Label row ─────────────────────────────────────────────── */}
            <div className="cx-card-top" data-veil-anchor="block">
              {/* The design system's own type lockup, not /icon.png (the
                  Protocol 01 app icon, glow and rounded corners baked into its
                  pixels). Not a link: the page is handed out on its own and has
                  no site chrome to navigate back into. */}
              <span className="styx-wordmark">
                <span className="styx-wordmark-name">Styx</span>
                <span className="styx-wordmark-suffix">Protocol</span>
              </span>
              <span className="styx-overline">vCard</span>
            </div>

            {/* ── The card: a sheet of paper on the river ─────────────────── */}
            <div className="styx-panel cx-card-panel" data-veil-anchor="block">
              <div className="styx-panel-head">
                <div className="cx-card-id">
                  <span className="cx-card-portrait">
                    <img src="/images/founder-slashy.png" alt="Slashy" width={80} height={80} />
                  </span>
                  <div className="cx-card-name">
                    {/* The page's one gleam. */}
                    <h1 className="styx-h2 styx-gleam-strong" style={{ margin: 0 }}>
                      Slashy
                    </h1>
                    <p className="styx-card-label" style={{ margin: "0.45rem 0 0" }}>
                      Founder &middot; Solo dev
                    </p>
                    <p className="styx-note" style={{ marginTop: "0.35rem" }}>
                      Private payments on Solana.
                    </p>
                  </div>
                </div>
                <span className="styx-chip cx-card-chip">
                  <span className="styx-dot" aria-hidden="true" />
                  Devnet &middot; no external audit
                </span>
              </div>

              {/* ── QR ─────────────────────────────────────────────────── */}
              <div className="styx-panel-body">
                {/* The white plate, its padding and the QRCode's own bgColor /
                    fgColor are FUNCTIONAL, not decoration: a scanner needs the
                    light ground and the quiet zone around the modules. Do not
                    swap #ffffff for a Styx token and do not remove the padding.
                    size and level are tuned to this payload's length. */}
                <div className="cx-card-qr" style={{ backgroundColor: "#ffffff" }}>
                  <QRCode
                    value={VCARD}
                    size={256}
                    level="M"
                    className="cx-card-qr-code"
                    bgColor="#ffffff"
                    fgColor="#0a0e12"
                  />
                </div>
                <p className="styx-card-label styx-center" style={{ margin: "1rem 0 0" }}>
                  Scan to save contact
                </p>
              </div>

              {/* ── Links and actions ────────────────────────────────────── */}
              <div className="styx-panel-body cx-card-links">
                <div>
                  {links.map((l) => (
                    <a
                      key={l.label}
                      href={l.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="styx-row cx-card-row"
                    >
                      <span className="cx-icon" aria-hidden="true">
                        {l.icon}
                      </span>
                      <span className="styx-row-key" style={{ minWidth: "11ch" }}>
                        {l.label}
                      </span>
                      <span className="styx-row-leader" />
                      <span className="styx-row-value styx-link" style={{ minWidth: 0 }}>
                        {l.handle}
                      </span>
                    </a>
                  ))}
                </div>

                <div className="cx-card-actions">
                  <a href="/slashy.vcf" download="slashy-protocol01.vcf" className="styx-btn">
                    Save contact
                  </a>
                  {/* The effect only knows it fired a synthetic click, not that
                      the browser accepted it, so the second state says "again"
                      rather than claiming the file arrived. */}
                  <a href="/slashy-card.pdf" download="slashy-protocol01.pdf" className="styx-btn-ghost">
                    {downloaded ? "Download again" : "Download PDF"}
                  </a>
                </div>
              </div>
            </div>

            {/* ── URL line ───────────────────────────────────────────────── */}
            {/* protocol-01.dev is the domain that actually resolves. */}
            <p className="styx-mono cx-card-url" data-veil-anchor="block">
              protocol-01.dev/card
            </p>
          </div>
        </div>
        <StyxVeil stageRef={stageRef} fields={false} reveal onDrawn={onVeil} />
      </section>
    </StyxShell>
  );
}
