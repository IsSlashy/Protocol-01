import { HOLD_FORCE_ACK } from "@protocol-01/pool-core";
import type { ForceHeld, HoldView, PaymentPlan } from "./core";

/**
 * The hold on money just added (finding F12; founder D39 and D42 to D49), as the web screens may show it. Pure: no
 * state, no storage, no network, no log. Everything a screen says about a hold goes through this file, so that what
 * the page can reveal is decided in one place.
 *
 * What comes in is pool-core's HoldView alone: the state, the PUBLIC count `others` (anyone counts it on chain), the
 * most the hold can ask for `of`, and whether money was added after the request. The secret draws are not in it.
 *
 * What goes out (HoldShown) is a function of those fields and nothing else:
 * - 'none' whenever the state is not 'held': a hold that ended shows nothing, never the count it ended at;
 * - 'held' with the public count, the same sentence whatever the count, so the screen never says which of the two
 *   conditions is missing (the sentence itself says that the hold ends at a secret number and after a secret time,
 *   so "N of at most 40" is not read as progress toward 40);
 * - 'after-request' with NO count: waiting never helps for that request, and a count would read as progress.
 * No date, no wait, no rate. Nothing here is written to a URL, a log, an analytics event or a message to another page.
 */
export type HoldShown =
  | { kind: "none" }
  | { kind: "held"; n: number; of: number }
  | { kind: "after-request" };

const NONE: HoldShown = { kind: "none" };

/** a whole number at least 0, else null */
function count(x: unknown): number | null {
  return typeof x === "number" && Number.isInteger(x) && x >= 0 ? x : null;
}

/** What a screen shows of a hold. A view that cannot be read shows nothing (and the guard still holds the payment). */
export function holdShown(view: HoldView | null | undefined): HoldShown {
  if (!view || view.state !== "held") return NONE;
  if (view.afterRequest) return { kind: "after-request" };
  const of = count(view.of);
  const others = count(view.others);
  if (of === null || of === 0 || others === null) return NONE;
  return { kind: "held", n: Math.min(others, of), of };
}

/**
 * The hold of a planned payment when the hold is what stops it: verdict 'hold' with a held HoldView. null for a
 * payment that may leave, and for a withdrawal to the connected wallet or to an own deposit wallet (its verdict carries
 * no HoldView; it keeps its own screen). A payout to an address paid before, or to a funder, carries one like any
 * payment to someone else (pool-core, security review H1).
 */
export function moneyHeld(plan: PaymentPlan | null | undefined): HoldView | null {
  const g = plan?.guard;
  if (!g || g.verdict !== "hold" || g.forced) return null;
  return g.hold && g.hold.state === "held" ? g.hold : null;
}

/** Where a forced send was confirmed: kept in the device's own record beside the plan's id (pool-core hold log). */
export const FORCE_REASON = {
  send: "web /app, Send: the user ticked the sentence in the dialog and pressed Send now",
  scheduled: "web /app, scheduled send: the user ticked the sentence in the dialog and pressed Send now",
  pair: "web /embed/pair, funding: the user ticked the sentence in the dialog and pressed Send now",
} as const;
export type ForceWhere = keyof typeof FORCE_REASON;

/** the sentence the user confirms, exactly as pool-core checks it */
export const FORCE_SENTENCE = HOLD_FORCE_ACK;

/**
 * What prepare takes to send a held payment now. Built ONLY from a confirmation the dialog returned (`confirmed` is
 * the sentence the user ticked): any other value gives null and nothing is forced. The id is this plan's.
 */
export function forceHeldFor(plan: PaymentPlan, confirmed: string | null | undefined, where: ForceWhere): ForceHeld | null {
  if (confirmed !== HOLD_FORCE_ACK) return null;
  if (!moneyHeld(plan)) return null;
  return { ack: HOLD_FORCE_ACK, planId: plan.id, reason: FORCE_REASON[where] };
}

/** The dialog's own rule: Send now is live only once the sentence is ticked and nothing is being sent. */
export function canForce(o: { ticked: boolean; busy: boolean }): boolean {
  return o.ticked && !o.busy;
}

type T = (key: string) => string;

/**
 * The hold line's words. `n` and `of` are the only figures, both read from the HoldView. `folded`: the notes go under
 * a fold. Not in the request case (copy review M8): its one note is the only way on, so it is shown.
 */
export function holdWords(t: T, shown: HoldShown): { line: string; notes: string[]; folded: boolean } | null {
  if (shown.kind === "none") return null;
  if (shown.kind === "after-request") return { line: t("hold.line.afterRequest"), notes: [t("hold.line.afterRequestWays")], folded: false };
  return {
    line: t("hold.line.held").replace("{n}", String(shown.n)).replace("{of}", String(shown.of)),
    notes: [t("hold.line.secret"), t("hold.line.notPeople"), t("hold.line.share")],
    folded: true,
  };
}
