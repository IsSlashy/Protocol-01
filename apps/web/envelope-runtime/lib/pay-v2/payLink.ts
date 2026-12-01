import { decodeRequest, decodeStatic } from "@protocol-01/pool-core/envelope";

/**
 * Clickable links for a payment request and a Styx address (founder 2026-10-07 16:10): https://<site>/pay#request=...
 * and https://<site>/pay#address=..., the payload after the "#" only. A fragment is not sent in a request nor in a
 * Referer, so the server, its logs, a CDN and a chat app's preview fetcher all get /pay alone, the same for every link.
 * The payload is read back with the core's own decoders (decodeRequest, decodeStatic) behind the base64url alphabet
 * check, never a pattern alone. Claim links keep their own page, /claim#styx-claim:... (lib/pay-v2/claimLink.ts).
 */

export type PayLinkKind = "request" | "address";

export interface PayLink {
  kind: PayLinkKind;
  /** the raw text the core reads: the 311-character request or the Styx address */
  text: string;
  /** what a request asks for, in lamports; 0 = the payer chooses (and always 0 for an address) */
  amount: bigint;
  /** a request's expiry in unix seconds; 0 = none */
  expiry: bigint;
}

const FRAGMENT = /^#?(request|address)=(.+)$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** The link to share: the site's own origin (production or a preview), /pay, then the payload after the "#". */
export function payShareUrl(kind: PayLinkKind, text: string, origin: string): string {
  // review F7 (2026-11-30): the envelope entrance, where the payer picks Phantom or the words; ?pool=envelope keeps
  // the payment out of the previous wallet even for an address of before 2026-11-30, which carries no pool byte
  return `${origin}/app?pool=envelope#${kind}=${text}`;
}

/** The fragment of a /pay or /app link as the payment it carries; null when it is not one the core reads. */
export function readPayFragment(hash: string): PayLink | null {
  const m = FRAGMENT.exec(hash.trim());
  if (!m) return null;
  let text = m[2];
  try {
    text = decodeURIComponent(text);
  } catch {
    // Not percent-encoded as expected: read it as it is.
  }
  text = text.trim();
  if (!BASE64URL.test(text)) return null;
  try {
    if (m[1] === "request") {
      const q = decodeRequest(text);
      return { kind: "request", text, amount: q.amount, expiry: q.expiry };
    }
    decodeStatic(text);
    return { kind: "address", text, amount: 0n, expiry: 0n };
  } catch {
    return null;
  }
}

/** A pasted https link to /pay (any origin: production, a preview, a local server) as its payment; null otherwise. */
export function payLinkFromUrl(text: string): PayLink | null {
  const s = text.trim();
  if (!/^https?:\/\//i.test(s)) return null;
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return null;
  }
  // /app?pool=envelope is the link this wallet shares since review F7 (2026-11-30); /app?wallet=styx the one before
  const app = url.pathname === "/app" && (url.searchParams.get("pool") === "envelope" || url.searchParams.get("wallet") === "styx");
  if (!/^\/pay\/?$/.test(url.pathname) && !app) return null;
  return readPayFragment(url.hash);
}

/** Where the landing sends the payer: /app, with the payment in the fragment again (AppV2 reads it, then drops it). */
export function appPayPath(link: Pick<PayLink, "kind" | "text">): string {
  return `/app#${link.kind}=${link.text}`;
}

/** A request whose expiry has passed (an expiry of 0 never passes). */
export function payLinkExpired(link: PayLink, nowSeconds: number): boolean {
  return link.expiry > 0n && BigInt(Math.floor(nowSeconds)) > link.expiry;
}
