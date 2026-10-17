import { integratorById, type Integrator } from "./integrators";

/**
 * How a partner site's frame gets its private balance (sdkv2-2026-10-17, founder pick of that day: "a styx.cash tab,
 * once"), with no wallet in the frame (Phantom injects into no iframe) and never the 24 words in a partner page:
 *
 *  1. The frame /embed/<id> opens one light styx.cash tab on the user's click: /embed/pair#pair=<id>.<nonce>, first
 *     party, one screen: the user's wallet connects and signs once, which opens the user's own private balance as
 *     /app does (the same store, the same signature).
 *  2. The tab derives the partner balance's words from the user's own (pool-core partnerBalanceWords) and posts them
 *     to its opener, addressed to styx.cash's origin alone. The opener is the frame (a styx.cash document): a partner
 *     page, its scripts and any other site cannot receive that message.
 *  3. The frame takes them only from the tab it opened, from its own origin, for its own integrator and nonce, opens the
 *     balance from those words (sealed in its partitioned storage, never shown) and says "paired".
 *  4. The same tab funds: once the frame knows what it lacks, it asks the tab to pay an open request of the partner
 *     balance, at least that much, from the user's own balance (a private pool payment); the user chooses the amount
 *     in the tab (sdkux-2026-10-17), never below the shortfall. Or the frame says nothing is needed; the tab then
 *     closes itself.
 *
 * The user's 24 words at styx.cash bring every partner balance back: a wiped partition pairs again to the same one.
 */

export const PAIR_V = 1;

const NONCE = /^[0-9a-f]{32}$/;
const WORD = /^[a-z]{3,8}$/;
const PAIR_KEYS = ["integrator", "nonce", "type", "v", "words"];
const PAIRED_KEYS = ["nonce", "type", "v"];
const FUND_KEYS = ["min", "nonce", "request", "type", "v"];
/** the smallest amount the tab may add, in lamports: at most the per-note cap (10 SOL) */
const MIN = /^[1-9][0-9]{0,10}$/;
const NOTE_CAP = 10_000_000_000n;
/** a Styx payment request's text (lib/pay-v2/amount.ts parseRecipient) */
const REQUEST = /^[A-Za-z0-9_-]{311}$/;

export interface PairAsk {
  integrator: Integrator;
  nonce: string;
}

export function newNonce(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** The tab the frame opens: the light page /embed/pair, the ask after the "#", never in a query a server would log. */
export function pairUrl(origin: string, integratorId: string, nonce: string): string {
  return `${origin}/embed/pair#pair=${integratorId}.${nonce}`;
}

/** The tab's side: the ask in its fragment, for a known integrator only; null for anything else. */
export function readPairFragment(hash: string, csv?: string): PairAsk | null {
  const m = /^#?pair=([a-z0-9-]{2,32})\.([0-9a-f]{32})$/.exec(hash);
  if (!m) return null;
  const integrator = integratorById(m[1], csv);
  return integrator ? { integrator, nonce: m[2] } : null;
}

const sameKeys = (d: Record<string, unknown>, want: string[]) => {
  const keys = Object.keys(d).sort();
  return keys.length === want.length && keys.every((k, i) => k === want[i]);
};

/** The tab's message to the frame that asked: built field by field. */
export function pairMessage(ask: PairAsk, words: string[]) {
  return { type: "styx:pair" as const, v: PAIR_V, integrator: ask.integrator.id, nonce: ask.nonce, words: [...words] };
}

export function pairedMessage(nonce: string) {
  return { type: "styx:paired" as const, v: PAIR_V, nonce };
}

/**
 * The frame's ask to the same tab: pay this open request at least `min` lamports (what the frame lacks), or null:
 * nothing, close.
 */
export function fundMessage(nonce: string, ask: { request: string; min: bigint } | null) {
  return { type: "styx:fund" as const, v: PAIR_V, nonce, request: ask ? ask.request : null, min: ask ? ask.min.toString() : null };
}

export interface PairIncoming {
  origin: string;
  source: unknown;
  data: unknown;
}

/**
 * The frame's side: the words, only from the tab it opened, from its own origin, for its own integrator and this
 * pairing's nonce, in the exact shape; null for anything else.
 */
export function acceptPair(e: PairIncoming, ctx: { tab: unknown; origin: string; integratorId: string; nonce: string }): string[] | null {
  if (!ctx.tab || e.source !== ctx.tab || e.origin !== ctx.origin) return null;
  const d = e.data as Record<string, unknown> | null;
  if (!d || typeof d !== "object" || Array.isArray(d) || !sameKeys(d, PAIR_KEYS)) return null;
  if (d.type !== "styx:pair" || d.v !== PAIR_V || d.integrator !== ctx.integratorId) return null;
  if (typeof d.nonce !== "string" || !NONCE.test(d.nonce) || d.nonce !== ctx.nonce) return null;
  const w = d.words;
  if (!Array.isArray(w) || w.length !== 24 || !w.every((x) => typeof x === "string" && WORD.test(x))) return null;
  return [...(w as string[])];
}

const fromOpener = (e: PairIncoming, ctx: { opener: unknown; origin: string }) => !!ctx.opener && e.source === ctx.opener && e.origin === ctx.origin;

/** The tab's side: the frame's "paired", only from its opener, from its own origin, for this nonce. */
export function acceptPaired(e: PairIncoming, ctx: { opener: unknown; origin: string; nonce: string }): boolean {
  if (!fromOpener(e, ctx)) return false;
  const d = e.data as Record<string, unknown> | null;
  if (!d || typeof d !== "object" || Array.isArray(d) || !sameKeys(d, PAIRED_KEYS)) return false;
  return d.type === "styx:paired" && d.v === PAIR_V && d.nonce === ctx.nonce;
}

/**
 * The tab's side: the frame's funding ask, same checks; { request, min } (the open request and the least to add), or
 * null (nothing to pay), or undefined.
 */
export function acceptFund(e: PairIncoming, ctx: { opener: unknown; origin: string; nonce: string }): { request: string; min: bigint } | null | undefined {
  if (!fromOpener(e, ctx)) return undefined;
  const d = e.data as Record<string, unknown> | null;
  if (!d || typeof d !== "object" || Array.isArray(d) || !sameKeys(d, FUND_KEYS)) return undefined;
  if (d.type !== "styx:fund" || d.v !== PAIR_V || d.nonce !== ctx.nonce) return undefined;
  if (d.request === null) return d.min === null ? null : undefined;
  if (typeof d.request !== "string" || !REQUEST.test(d.request) || typeof d.min !== "string" || !MIN.test(d.min)) return undefined;
  const min = BigInt(d.min);
  return min <= NOTE_CAP ? { request: d.request, min } : undefined;
}
