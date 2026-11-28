import { HOLD_FORCE_ACK, requestFunding } from "@protocol-01/pool-core";
import type { ForceHeld, HoldEstimate, HoldView, PaymentPlan } from "./core";

/**
 * The hold on money just added (finding F12; founder D39, D42 to D50, D63, D64), as the web screens may show it. Pure: no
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
 *
 * D54 (founder 2026-11-19): by default a screen says "held" and no number. The count "N of at most 40" is in
 * holdWords' `count`, which a screen draws only once the user unfolds the detail, with the warning not to share it
 * right after it (`countNote`). The reason: the count beside the time of a screenshot lets a receiver find the
 * deposit, so a screenshot of the default state must give nothing beyond "held".
 * No date, no wait, no rate. Nothing here is written to a URL, a log, an analytics event or a message to another page.
 */
export type HoldShown =
  | { kind: "none" }
  | { kind: "held"; n: number; of: number; old?: true; summed?: true }
  | { kind: "after-request" };

const NONE: HoldShown = { kind: "none" };

/** a whole number at least 0, else null */
function count(x: unknown): number | null {
  return typeof x === "number" && Number.isInteger(x) && x >= 0 ? x : null;
}

/**
 * D65 (founder 2026-11-28, OPEN): the screens' one question about a request paid with money added after it, before
 * the deposit (`addsMoney`: the Send card's one go, the frame's funding tab) or once made (`afterRequest`: the hold's
 * view says so). The answer is pool-core's requestFunding (hold.ts, over constants.HOLD_MONEY_AFTER_REQUEST), the one
 * decision point: today 'refuse' (the interim, reading (a)): no queue, no deposit for it, and the screen says that to
 * pay a request privately the money must already be in the balance before the request. No screen decides this alone.
 * `request`: the payment answers a request this device was shown; a move between the user's own balances is not one.
 */
export function requestRefused(x: { request: boolean; addsMoney?: boolean; afterRequest?: boolean }): boolean {
  return requestFunding(x).verdict === "refuse";
}

/** D65: the hold's view says money in play came after the request, and the decision point refuses that request */
export function refusedRequest(view: HoldView | null | undefined): boolean {
  return !!view && view.state === "held" && view.afterRequest === true && requestRefused({ request: true, afterRequest: true });
}

/** What a screen shows of a hold. A view that cannot be read shows nothing (and the guard still holds the payment). */
export function holdShown(view: HoldView | null | undefined): HoldShown {
  if (!view || view.state !== "held") return NONE;
  if (refusedRequest(view)) return { kind: "after-request" };
  const of = count(view.of);
  const others = count(view.others);
  if (of === null || of === 0 || others === null) return NONE;
  // D59: old money (every deposit past the whole time range): the amount is what holds it; said, never a figure
  return { kind: "held", n: Math.min(others, of), of, ...(view.oldMoney === true ? { old: true as const } : {}), ...(view.summed === true ? { summed: true as const } : {}) };
}

/**
 * The hold of a planned payment when the hold is what stops it: verdict 'hold' with a held HoldView. null for a
 * payment that may leave, and for a payout that only the exit guard holds (money past its hold: it keeps the screen
 * of point 84). Since D50 (founder 2026-11-19) every payout carries a HoldView, the withdrawal to the connected
 * wallet or to an own deposit wallet included: the held block and the dialog apply to it as to any payment.
 */
export function moneyHeld(plan: PaymentPlan | null | undefined): HoldView | null {
  const g = plan?.guard;
  if (!g || g.verdict !== "hold" || g.forced) return null;
  return g.hold && g.hold.state === "held" ? g.hold : null;
}

/**
 * Where a forced send was confirmed: kept in the device's own record beside the plan's id (pool-core hold log).
 * D64 (founder 2026-11-28): only the user's own money is forced, from "Take it back now" (an own withdrawal, on the
 * Send card or while it is queued) or "Move it now" (a move between own balances), each inside the unfolded detail.
 * The partner pair page's funding pays a request the partner page handed over: it is never forced (no `pair` here).
 */
export const FORCE_REASON = {
  send: "web /app, Send: the user unfolded the detail, pressed Take it back now, ticked the sentence and confirmed",
  scheduled: "web /app, queued withdrawal: the user unfolded the detail, pressed Take it back now, ticked the sentence and confirmed",
  move: "web /app, bring in a balance: the user unfolded the detail, pressed Move it now, ticked the sentence and confirmed",
  sweep: "web /app, partner balance moved in: the user unfolded the detail, pressed Move it now, ticked the sentence and confirmed",
} as const;
export type ForceWhere = keyof typeof FORCE_REASON;

/** the sentence the user confirms, exactly as pool-core checks it */
export const FORCE_SENTENCE = HOLD_FORCE_ACK;

/**
 * D64: the payment is the user's own money in the sense of the core's forced send. A move (`where` 'move' or 'sweep':
 * the caller's own request, planned with ownRequest) or a withdrawal to an address the core names the user's own
 * ('own': the connected wallet, an own deposit wallet). Never an address paid before or a funder ('linked'), a
 * payment to someone else's address, a request or a link. The core decides it again (pool-core mayForce).
 */
export function ownMoney(plan: PaymentPlan | null | undefined, where: ForceWhere): boolean {
  if (!plan) return false;
  if (where === "move" || where === "sweep") return plan.to.kind === "request";
  return plan.to.kind === "address" && plan.guard.ownExit === "own";
}

/**
 * What prepare takes to send a held payment now. Built ONLY from a confirmation the dialog returned (`confirmed` is
 * the sentence the user ticked), and only for the user's own money (D64): any other value gives null and nothing is
 * forced. The id is this plan's.
 */
export function forceHeldFor(plan: PaymentPlan, confirmed: string | null | undefined, where: ForceWhere): ForceHeld | null {
  if (confirmed !== HOLD_FORCE_ACK) return null;
  if (!moneyHeld(plan)) return null;
  if (!ownMoney(plan, where)) return null;
  return { ack: HOLD_FORCE_ACK, planId: plan.id, reason: FORCE_REASON[where] };
}

/**
 * D63 (founder 2026-11-28): the words of a queued payment. `line` and `open` are what shows by default: queued, it
 * leaves by itself, and only while Styx is open on this device (a browser wallet cannot send while closed). `estimate`
 * is the arrival estimate (pool-core holdEstimate: public data that does not depend on the user, never the deposit's
 * time, the count since it or a draw): "within about N days", or no estimate. `how` says what the estimate is made of;
 * it goes under the fold with the count. null for a payment that waiting cannot make ready (the request case).
 */
export function queueWords(t: T, view: HoldView | null | undefined, estimate: HoldEstimate | null | undefined, o: { move?: boolean } = {}): { line: string; estimate: string; open: string; how: string } | null {
  const shown = holdShown(view);
  if (shown.kind !== "held") return null;
  const days = estimate && typeof estimate.days === "number" && Number.isInteger(estimate.days) && estimate.days > 0 ? estimate.days : null;
  return {
    line: t(o.move ? "hold.queue.lineMove" : "hold.queue.line"),
    estimate: days === null ? t("hold.queue.noEstimate") : t("hold.queue.estimate").replace("{days}", String(days)),
    open: t("hold.queue.open"),
    how: t("hold.queue.how"),
  };
}

/** The dialog's own rule: Send now is live only once the sentence is ticked and nothing is being sent. */
export function canForce(o: { ticked: boolean; busy: boolean }): boolean {
  return o.ticked && !o.busy;
}

type T = (key: string) => string;

/**
 * The hold line's words. `line` is what shows by default and carries NO figure (D54). `count` is the one sentence with
 * figures, `n` and `of`, both read from the HoldView; with `countNote` (do not share it) it belongs under the fold and
 * nowhere else. `folded`: the notes go under a fold. Not in the request case (copy review M8): its one note is the
 * only way on, so it is shown, and it has no count at all.
 * `payment` (D53's wording): the line is beside a payment of a known amount, so the detail says that the count is of
 * wallets that could pay that amount; without it (the balance card) it says the count shown is the one of a small
 * payment.
 * Review F1 (part 5): for a payout to an address this balance paid before (the view's `summed`) the detail says that
 * the count is of wallets that could pay the TOTAL sent to that address. `alone`: the payment goes to a request or by
 * a link, which the wallet cannot add up: the detail states that limit (a payment in parts is counted part by part).
 */
export function holdWords(t: T, shown: HoldShown, o: { payment?: boolean; alone?: boolean } = {}): { line: string; count: string | null; countNote: string | null; notes: string[]; folded: boolean } | null {
  if (shown.kind === "none") return null;
  if (shown.kind === "after-request") return { line: t("hold.line.afterRequest"), count: null, countNote: null, notes: [t("hold.line.afterRequestWays")], folded: false };
  return {
    // D59: beside a payment from old money the default line says that the amount is what holds it (no figure either)
    line: t(shown.old && o.payment ? "hold.line.heldOld" : "hold.line.held"),
    count: t("hold.line.count").replace("{n}", String(shown.n)).replace("{of}", String(shown.of)),
    countNote: t("hold.line.share"),
    notes: [
      t(!o.payment ? "hold.line.amountBalance" : shown.summed ? "hold.line.amountSummed" : "hold.line.amountPayment"),
      ...(o.payment && o.alone && !shown.summed ? [t("hold.line.partsAlone")] : []),
      t("hold.line.secret"),
      t("hold.line.notPeople"),
    ],
    folded: true,
  };
}
