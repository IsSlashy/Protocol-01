/**
 * What a payee can read from a link payment before claiming it, decoded here the way lib/pay-v2/amount.ts reads a
 * request: the screens import no @protocol-01/pool-core file. The layout is the core's encodeClaimLink
 * (packages/pool-core/src/claim.ts on v2-wp9core): 'styx-claim:' then base64url of
 * format | v u64le | psi 64 | r 64 | oRef 32 | tExp u64le | key 32 | cm 32 | rho 32 (273 bytes). This wallet writes
 * format 3, the envelope pool's (review F7, 2026-11-30: the classic wallet reads format 2 only, so it refuses an
 * envelope link), and still reads format 2, the links of both pools shared before.
 * WP10e point 63: a bearer link. `key` is the one-time key the payer's wallet drew; whoever holds the link can claim
 * it. Format 1 (bound to a payee's wallet) is no longer made and is not read.
 */

const PREFIX = "styx-claim:";
export const RECIPIENT_CLAIM_PREFIX = "styx-sealed-claim:";
export function isRecipientClaimFragment(text: string): boolean {
  return text.startsWith(RECIPIENT_CLAIM_PREFIX);
}
const LINK_BYTES = 1 + 8 + 64 + 64 + 32 + 8 + 32 + 32 + 32;
const AT_V = 1;
const AT_TEXP = 1 + 8 + 64 + 64 + 32;
const FORMATS = [2, 3];

export interface ClaimLinkInfo {
  text: string;
  amount: bigint;
  /** the last slot it can be claimed in */
  tExp: bigint;
}

export function readClaimLink(raw: string): ClaimLinkInfo | null {
  let text = raw.trim();
  // its https form (https://<site>/claim#styx-claim:...) pasted whole: the link is the fragment
  if (/^https?:\/\//i.test(text)) {
    const at = text.indexOf("#");
    text = (at < 0 ? null : claimLinkFromFragment(text.slice(at))) ?? "";
  }
  if (!text.startsWith(PREFIX)) return null;
  let b: Uint8Array;
  try {
    const b64 = text.slice(PREFIX.length).replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    b = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
  if (b.length !== LINK_BYTES || !FORMATS.includes(b[0])) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return {
    text,
    amount: dv.getBigUint64(AT_V, true),
    tExp: dv.getBigUint64(AT_TEXP, true),
  };
}

/** A link opened as /app#claim=styx-claim:...; the fragment never reaches a server. */
export function claimLinkFromHash(hash: string): string | null {
  const m = /^#claim=(.+)$/.exec(hash);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return null;
  }
}

/**
 * The link to hand to a payee: the site's /claim page with the payment after the "#". A fragment never leaves the
 * browser, so a chat app's crawler fetching the URL to draw its preview gets /claim alone, the same for every link.
 */
export function claimShareUrl(link: string, origin: string): string {
  return `${origin}/claim#${link}`;
}

/** The ready message the payer shares (founder 2026-10-04): the URL only, never the amount. */
export function claimShareMessage(template: string, url: string): string {
  return template.replace("{url}", url);
}

/** The link in a /claim fragment ("#styx-claim:..." or "#claim=styx-claim:..."); null when there is none. */
export function claimLinkFromFragment(hash: string): string | null {
  let text = hash.replace(/^#/, "");
  try {
    text = decodeURIComponent(text);
  } catch {
    // Not percent-encoded as expected: read it as it is.
  }
  text = text.replace(/^claim=/, "").trim();
  return text ? text : null;
}

/** Slots as seconds, at Solana's 400 ms slot. */
export function slotsToSeconds(slots: bigint): number {
  return Number(slots > 0n ? slots : 0n) * 0.4;
}
