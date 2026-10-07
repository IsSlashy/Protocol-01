import { ImageResponse } from "next/og";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * The card every shared link shows, generated at build time.
 *
 * This replaces /01-miku.png. Until now, pasting a link to this site into X,
 * LinkedIn or Slack produced a 512 by 512 crop of fan-art from another
 * franchise, next to the title "PROTOCOL-01" and a description promising
 * "anonymous interactions", which the protocol does not deliver. All three are
 * gone.
 *
 * Deliberately typographic and geometric rather than illustrated: `next/og` only
 * ships a default sans, so leaning on a display serif here would silently fall
 * back and look accidental. Wide tracking, hairlines and one cyan seal read as
 * chosen at any size, and the card states the two things a stranger should know
 * before clicking.
 */
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";
export const alt = "Styx: pay anyone on Solana, privately. A river of light with one cyan note crossing it.";

export default async function OpengraphImage() {
  // [VISUALS 2026-09-12] The river of light generated for the home page, as
  // the card's ground. Read from disk at build time and inlined, because
  // `next/og` renders in isolation and cannot fetch a relative /public URL.
  const river = await readFile(join(process.cwd(), "public", "styx", "share.jpg"));
  const riverUrl = `data:image/jpeg;base64,${river.toString("base64")}`;
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          background: "#070709",
          color: "#eae7df",
          padding: "72px 80px",
          position: "relative",
        }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={riverUrl}
          alt=""
          width={1200}
          height={675}
          style={{ position: "absolute", left: 0, top: -22, width: 1200, height: 675, opacity: 0.6, objectFit: "cover" }}
        />
        {/* The note crossing: one cyan light on the river, as on the home page */}
        <div
          style={{
            position: "absolute",
            left: 842,
            top: 404,
            width: 14,
            height: 14,
            borderRadius: 999,
            background: "#00ffe5",
            boxShadow: "0 0 18px 6px rgba(0,255,229,0.55), 0 0 60px 22px rgba(57,197,187,0.28)",
          }}
        />
        {/* Wordmark */}
        <div style={{ display: "flex", alignItems: "baseline", gap: 20 }}>
          <div style={{ fontSize: 46, fontWeight: 500, letterSpacing: "-0.01em" }}>Styx</div>
          <div style={{ fontSize: 16, letterSpacing: "0.28em", color: "rgba(234,231,223,0.4)" }}>PROTOCOL</div>
        </div>

        {/* Statement: what Styx is, in its own voice; no status chips (founder 2026-10-07) */}
        <div style={{ display: "flex", flexDirection: "column" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 18, fontSize: 17, letterSpacing: "0.2em", color: "rgba(234,231,223,0.45)" }}>
            <div style={{ width: 34, height: 1, background: "#39c5bb" }} />
            PRIVATE PAYMENTS ON SOLANA
          </div>
          <div style={{ marginTop: 26, fontSize: 84, lineHeight: 1.04, letterSpacing: "-0.03em", maxWidth: 820 }}>
            Pay anyone. Privately.
          </div>
          <div style={{ marginTop: 22, fontSize: 28, lineHeight: 1.3, color: "rgba(234,231,223,0.6)", maxWidth: 760 }}>
            Any amount. Your wallet stays out of the payment.
          </div>
        </div>

        {/* Address, quiet */}
        <div style={{ display: "flex", alignItems: "center", gap: 12, fontSize: 20, letterSpacing: "0.16em", color: "rgba(234,231,223,0.55)" }}>
          <div style={{ width: 7, height: 7, borderRadius: 999, background: "#39c5bb" }} />
          STYX.CASH
        </div>
      </div>
    ),
    size,
  );
}
