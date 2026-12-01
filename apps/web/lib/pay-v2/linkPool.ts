/**
 * Which pool a shared payment belongs to (review F7, 2026-11-30), read from its first byte, here in the browser:
 * the fragment never reaches a server. The envelope wallet writes its own byte since 2026-11-30: claim links format 3
 * (sealed claims "styx-sealed-claim:" are envelope only), Styx addresses and requests version 2. The classic wallet
 * reads the old bytes only (claim format 2, version 1), which both wallets wrote before: a link with an old byte is
 * classic by default, as every link was before, and the claim page offers the envelope wallet as a second choice.
 * `?pool=envelope` on /app says the same for a link whose pool its bytes cannot show.
 */
export type LinkPool = "envelope" | "classic";

const CLAIM = "styx-claim:";
const SEALED_CLAIM = "styx-sealed-claim:";

function firstByte(b64url: string): number | null {
  const head = b64url.trim().slice(0, 4).replace(/-/g, "+").replace(/_/g, "/");
  if (head.length < 2) return null;
  try {
    return atob(head + "=".repeat((4 - (head.length % 4)) % 4)).charCodeAt(0);
  } catch {
    return null;
  }
}

/** The pool of a claim link's text ("styx-claim:..." or "styx-sealed-claim:..."); null when it is neither. */
export function claimLinkPool(text: string): LinkPool | null {
  const s = text.trim();
  if (s.startsWith(SEALED_CLAIM)) return "envelope";
  if (!s.startsWith(CLAIM)) return null;
  return firstByte(s.slice(CLAIM.length)) === 3 ? "envelope" : "classic";
}

/** The pool of a Styx address or request text: version 2 is the envelope wallet's. */
export function payTextPool(text: string): LinkPool | null {
  const b = firstByte(text);
  return b === null ? null : b === 2 ? "envelope" : "classic";
}

/**
 * The pool of a payment fragment: "#claim=", "#request=", "#address=", "#intent=" (partner intents are classic), or
 * the /claim page's bare "#styx-claim:..." form; null when the fragment carries no payment.
 */
export function fragmentPool(hash: string): LinkPool | null {
  let text = hash.replace(/^#/, "");
  try {
    text = decodeURIComponent(text);
  } catch {
    // read it as it is
  }
  const m = /^(claim|request|address|intent)=(.*)$/.exec(text);
  if (!m) return claimLinkPool(text);
  if (m[1] === "intent") return "classic";
  if (m[1] === "claim") return claimLinkPool(m[2]);
  return payTextPool(m[2]);
}
