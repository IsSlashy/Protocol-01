import { ImageResponse } from "next/og";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * The card a /claim link unfurls as in Telegram, Discord, X and anything reading Open Graph (founder 2026-10-04). It
 * is the same for every link, built once: no amount, no address, nothing from the payment (which stays in the URL's
 * fragment and never reaches the crawler). Same family as the site card and the white paper card: the ink ground
 * and the river, the Styx wordmark, and a SOL coin with the Solana mark, large enough to read when a chat app crops
 * the card to a square or a thumbnail. A row of paper cells along the bottom is the veil's edge.
 */
export const cardSize = { width: 1200, height: 630 };
export const cardAlt = "Styx: a SOL payment link. Open it to claim the SOL with your wallet.";

const PAPER = "#eae7df";
const INK = "#070709";

/** The Solana mark, three bars in its purple-to-green gradient. */
const SOLANA_MARK = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 80"><defs><linearGradient id="g" x1="0" y1="80" x2="100" y2="0" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#9945FF"/><stop offset="1" stop-color="#14F195"/></linearGradient></defs><path fill="url(#g)" d="M18 10h78l-14 14H4z"/><path fill="url(#g)" d="M4 34h78l14 14H18z"/><path fill="url(#g)" d="M18 58h78l-14 14H4z"/></svg>`;

/** The veil's edge: how much paper each bottom cell shows, a ragged run like the site's cover. */
const EDGE = [1, 1, 0.8, 1, 0.55, 1, 1, 0.8, 0.3, 1, 0.8, 1, 1, 0.55, 1, 0.8, 1, 1, 0.3, 0.8, 1, 1, 0.55, 1, 0.8, 1, 1, 0.55, 1, 1];

export async function renderClaimCard(): Promise<ImageResponse> {
  const river = await readFile(join(process.cwd(), "public", "styx", "share.jpg"));
  const riverUrl = `data:image/jpeg;base64,${river.toString("base64")}`;
  const markUrl = `data:image/svg+xml;base64,${Buffer.from(SOLANA_MARK).toString("base64")}`;
  const cell = 1200 / EDGE.length;

  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", background: INK, color: PAPER, position: "relative" }}>
        <img
          src={riverUrl}
          alt=""
          width={1200}
          height={675}
          style={{ position: "absolute", left: 0, top: -22, width: 1200, height: 675, opacity: 0.5, objectFit: "cover" }}
        />
        {/* The wordmark top left, the address bottom right, the coin dead centre: a square or thumbnail crop
            (Telegram, Discord) still shows the whole coin. */}
        <div style={{ position: "absolute", left: 72, top: 56, display: "flex", alignItems: "flex-end", gap: 18 }}>
          <div style={{ fontSize: 76, fontWeight: 500, letterSpacing: "-0.02em" }}>Styx</div>
          <div style={{ marginBottom: 16, fontSize: 18, letterSpacing: "0.28em", color: "rgba(234,231,223,0.45)" }}>PROTOCOL</div>
        </div>
        <div
          style={{
            position: "absolute",
            right: 72,
            bottom: 76,
            display: "flex",
            padding: "10px 22px",
            border: "1px solid rgba(234,231,223,0.24)",
            borderRadius: 999,
            fontSize: 22,
            letterSpacing: "0.16em",
            color: "rgba(234,231,223,0.75)",
          }}
        >
          STYX.CASH
        </div>
        {/* The coin: ink, a paper rim, the Solana mark and SOL. */}
        <div
          style={{
            position: "absolute",
            left: 600 - 185,
            top: 295 - 185,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            width: 370,
            height: 370,
            borderRadius: 999,
            background: INK,
            border: `12px solid ${PAPER}`,
            boxShadow: "0 0 0 2px rgba(234,231,223,0.25), 0 30px 80px rgba(0,0,0,0.6)",
          }}
        >
          <img src={markUrl} alt="" width={180} height={144} style={{ width: 180, height: 144 }} />
          <div style={{ marginTop: 20, fontSize: 58, fontWeight: 600, letterSpacing: "0.08em" }}>SOL</div>
        </div>
        <div style={{ position: "absolute", left: 0, bottom: 0, display: "flex", width: 1200, height: 40 }}>
          {EDGE.map((paper, i) => (
            <div key={i} style={{ width: cell, height: 40, background: PAPER, opacity: paper }} />
          ))}
        </div>
      </div>
    ),
    cardSize,
  );
}
