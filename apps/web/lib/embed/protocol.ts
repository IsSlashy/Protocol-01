import { integratorById, isIntegratorOrigin, type Integrator } from "./integrators";

/**
 * The messages between a partner page (the SDK's loader, packages/styx-sdk) and its styx.cash frame /embed/<id>
 * (sdkv2-2026-10-17), and every check on them. Ported from the Styx button window (widget-2026-10-16), now a frame.
 *
 *  1. The frame serves ONE integrator, the one its path names (/embed/<id>, lib/embed/integratorList.mjs); the browser
 *     lets only that integrator's origins frame it (frame-ancestors), and it goes on only when it IS framed.
 *  2. It says it is ready to its parent, addressed to each of the integrator's origins in turn (postMessage's
 *     targetOrigin: a parent of any other origin hears nothing).
 *  3. It takes ONE request, only from its parent, only from one of those origins, in one of the exact shapes below.
 *  4. It answers statuses only, to that origin alone: { status } and the partner's own request id. Never a balance, a
 *     note, a key, a word, an address, a slot, an amount or a link: the link a payment makes is shown and shared
 *     inside the frame (Copy, the system share sheet), never handed to the page.
 *  5. In the loader's inline mode (sdkux-2026-10-17) it also tells its height, a whole number of px and nothing else
 *     (sizeMessage); the frame keeps that height the same whatever the user's state (components/embed/EmbedFrame.tsx).
 *  6. Before the send only, the partner may change the amount of the payment it asked for (acceptAmountUpdate,
 *     team lead 2026-10-17: a reopened frame per edit was too slow). The frame then drops its proof, shows the new
 *     amount, proves again and disarms its confirm, which wakes only a full second later (confirmGate.ts): a click in
 *     between is refused and said, never paid at either amount. During or after the send an update is ignored.
 *
 * Nothing the partner posts can confirm a payment: the frame acts on the first valid request only, and a payment
 * waits for the user's own click inside the frame (confirmGate.ts).
 */

export const EMBED_V = 2;

/**
 * link: the sender pays a claim link of `amount` SOL from this site's private balance (payLink);
 * send: the sender pays `amount` SOL to `to`, a Styx address or a Styx payment request the partner names (send;
 *   founder pick 2026-10-17: the frame shows both and the user confirms; a public Solana wallet is refused);
 * claim: the loader's claim page hands the frame the short link's secret it found after its own "#" (claimLink).
 */
export type EmbedRequest =
  | { id: string; mode: "link"; amount: string }
  | { id: string; mode: "send"; amount: string; to: string }
  | { id: string; mode: "claim"; secret: string };

/**
 * sent: the link payment landed (its link is shown in the frame); claimed: the claim landed in this site's balance;
 * cancelled: the user stopped it in the frame; refused: the request could not be served as asked; failed: it did not
 * go through; closed: the user closed the frame (the loader removes it).
 */
export type EmbedStatus = "sent" | "claimed" | "cancelled" | "refused" | "failed" | "closed";

export interface EmbedStatusMessage {
  type: "styx:status";
  v: 2;
  id: string;
  status: EmbedStatus;
}

const ID = /^[A-Za-z0-9_-]{8,64}$/;
const AMOUNT = /^(?:0|[1-9][0-9]?)(?:\.[0-9]{1,9})?$/;
/** a short link's secret: 32 bytes, 43 base64url characters (pool-core shortLink.ts readShortLink) */
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const LINK_KEYS = ["amount", "id", "mode", "type", "v"];
const CLAIM_KEYS = ["id", "mode", "secret", "type", "v"];
const SEND_KEYS = ["amount", "id", "mode", "to", "type", "v"];
const AMOUNT_KEYS = ["amount", "id", "type", "v"];
/** printable ASCII: a Styx address is 1,671 characters, its /pay link a little more */
const RECIPIENT = /^[!-~]{1,2048}$/;
const STATUSES: readonly EmbedStatus[] = ["sent", "claimed", "cancelled", "refused", "failed", "closed"];

const sameKeys = (d: Record<string, unknown>, want: string[]) => {
  const keys = Object.keys(d).sort();
  return keys.length === want.length && keys.every((k, i) => k === want[i]);
};

/** The three request shapes, nothing more: an unknown key, a type or a format out of line refuses the whole message. */
export function parseRequest(data: unknown): EmbedRequest | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  if (d.type !== "styx:open" || d.v !== EMBED_V) return null;
  if (typeof d.id !== "string" || !ID.test(d.id)) return null;
  if (d.mode === "link") {
    if (!sameKeys(d, LINK_KEYS)) return null;
    if (typeof d.amount !== "string" || !AMOUNT.test(d.amount) || !/[1-9]/.test(d.amount)) return null;
    return { id: d.id, mode: "link", amount: d.amount };
  }
  if (d.mode === "send") {
    if (!sameKeys(d, SEND_KEYS)) return null;
    if (typeof d.amount !== "string" || !AMOUNT.test(d.amount) || !/[1-9]/.test(d.amount)) return null;
    if (typeof d.to !== "string" || !RECIPIENT.test(d.to)) return null;
    return { id: d.id, mode: "send", amount: d.amount, to: d.to };
  }
  if (d.mode === "claim") {
    if (!sameKeys(d, CLAIM_KEYS)) return null;
    if (typeof d.secret !== "string" || !SECRET.test(d.secret)) return null;
    return { id: d.id, mode: "claim", secret: d.secret };
  }
  return null;
}

/**
 * The partner's amount update for the request `id` the frame took: exactly { type: "styx:amount", v, id, amount }, the
 * amount held to the request's own rules (checkAmount below, then the frame's minimum and cap as at mount); null for
 * anything else.
 */
export function parseAmountUpdate(data: unknown, id: string): string | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  if (d.type !== "styx:amount" || d.v !== EMBED_V || d.id !== id || !sameKeys(d, AMOUNT_KEYS)) return null;
  return typeof d.amount === "string" && AMOUNT.test(d.amount) && /[1-9]/.test(d.amount) ? d.amount : null;
}

/** An amount update is taken only from the parent window and the very origin whose request the frame took. */
export function acceptAmountUpdate(e: Incoming, ctx: { parent: unknown; partner: string | null; request: EmbedRequest | null }): string | null {
  if (!ctx.parent || e.source !== ctx.parent || !ctx.partner || e.origin !== ctx.partner) return null;
  if (!ctx.request || ctx.request.mode === "claim") return null;
  return parseAmountUpdate(e.data, ctx.request.id);
}

/** The integrator this frame serves: the one its path names, when its own window is a frame. */
export function frameIntegrator(o: { id: string; framed: boolean }, csv?: string): Integrator | null {
  if (!o.framed) return null;
  return integratorById(o.id, csv);
}

/**
 * Where the browser says the frame's parent is (location.ancestorOrigins: Chromium and WebKit; Firefox has none).
 * Known and not one of the integrator's origins: the frame refuses, even before any message. Unknown: frame-ancestors
 * and the message checks below still hold.
 */
export function parentAllowed(integrator: Integrator, ancestors: readonly string[] | null): boolean {
  if (!ancestors || ancestors.length === 0) return true;
  return integrator.origins.includes(ancestors[0]);
}

export interface Incoming {
  origin: string;
  source: unknown;
  data: unknown;
}

/** A request is taken only when all hold: from the parent window, from one of the integrator's origins, exact shape. */
export function acceptRequest(e: Incoming, ctx: { parent: unknown; integrator: Integrator | null }): EmbedRequest | null {
  if (!ctx.parent || e.source !== ctx.parent) return null;
  if (!ctx.integrator || !isIntegratorOrigin(ctx.integrator, e.origin)) return null;
  return parseRequest(e.data);
}

export function readyMessage(): { type: "styx:ready"; v: 2 } {
  return { type: "styx:ready", v: EMBED_V };
}

/** The tallest the inline frame says it is, in px. */
export const MAX_FRAME_HEIGHT = 2_000;

/** The inline frame's height message: built here, a whole number of px from 0 to MAX_FRAME_HEIGHT, nothing else. */
export function sizeMessage(height: number): { type: "styx:size"; v: 2; height: number } {
  const h = Number.isFinite(height) ? Math.min(MAX_FRAME_HEIGHT, Math.max(0, Math.ceil(height))) : 0;
  return { type: "styx:size", v: EMBED_V, height: h };
}

/** The whole status message: built here field by field, so nothing else can ride along. */
export function statusMessage(id: string, status: EmbedStatus): EmbedStatusMessage {
  return { type: "styx:status", v: EMBED_V, id, status: STATUSES.includes(status) ? status : "failed" };
}
