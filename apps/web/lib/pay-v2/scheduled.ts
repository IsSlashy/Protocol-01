import type { DepositSigner, ForceHeld, HoldEstimate, HoldView, Payee, StyxWalletView } from "./core";
import { forceHeldFor, moneyHeld, requestRefused, type ForceWhere } from "./hold";
import { stageError } from "./errors";
import { seeRequest } from "./requestSight";

/**
 * The scheduled send of /app with the v2 switch on (founder 2026-10-04 point 21): when the private balance does not
 * cover a payment, the send deposits the missing doors from the connected wallet, then leaves by itself as soon as the
 * wallet guard allows (maturity and crowd). It is built only from the core's names in wp9core-api.md: planDeposit,
 * deposit, planPayment and its guard verdict (waitSeconds), prepare, send, on. The guard is never bypassed: a 'hold'
 * verdict waits, a 'discreet' one sends in discreet mode, and only 'send' or 'discreet' ever reaches wallet.send.
 *
 * The hold on money just added (founder D39 to D50): the deposit this send makes is held like any deposit, so the send
 * waits for the hold, for as long as it lasts, and says so with the hold's public view (state 'waiting', reason
 * 'hold'). It asks the core again at the same pace as any waiting send and sends nothing meanwhile.
 * D63 (founder 2026-11-28): this is the QUEUE. A held payment is handed to it with one click and no dialog; it keeps
 * the payment (the saved copy survives a reload and a closed tab) and sends it at the first look the hold allows,
 * while the app is open. A browser wallet cannot send while closed: the screens say so in one line. Each held look
 * carries the arrival estimate (pool-core holdEstimate, public data only, `estimate`).
 * D64: the one way out before the hold ends is `forceNow`, for the user's OWN money only (an own withdrawal, a move),
 * called with the sentence the user ticked in the dialog: the core's forced send (prepare's forceHeld), never a bypass,
 * and for the send's next look only. For any other payment it forces nothing (lib/pay-v2/hold.ts forceHeldFor gives
 * null, and the core refuses it too). A request is told to the wallet BEFORE the deposit (requestSeen), so the
 * deposit counts as made after it (D47) whenever the send is planned, also after a reload hours later.
 * D65 (founder 2026-11-28, OPEN; the interim, reading (a)): a request that money added after it would pay can never
 * leave (D47, D64), so the queue does not keep it. It asks pool-core requestFunding (through lib/pay-v2/hold.ts
 * requestRefused), the one decision point: a send that would deposit for a request, from a wallet that holds money
 * just added (moneyHold, the screens' own ground), stops before anything is seen, deposited or planned, and a queued
 * request whose hold says money came after it stops at that look. Both end as
 * 'failed' with the code 'money-after-request', whose line says that the money must already be in the balance before
 * the request; nothing was sent, and the saved copy goes with the run.
 *
 * It runs while the page is open. Surviving a reload (the deposit done, the send still waiting) is the integration's
 * part: it can resume a schedule by calling scheduleSend with no pieces left to deposit.
 */

/** The smallest door (0.005 SOL): what a deposit is rounded up to. */
export const DOOR_STEP = 5_000_000n;
/** How often a waiting send asks the guard again when no event of the core wakes it first. */
const RECHECK_MS = 30_000;

export type ScheduleState =
  // nextInSeconds (WP10f item 2): the wait drawn before door n, when it is not the first
  | { phase: "depositing"; n: number; count: number; nextInSeconds?: number }
  // reason (point 82): 'deposit', the next checkpoint must hold the deposit (protocol); 'crowd', an own withdrawal held
  // waitMinSeconds (fix/maturity-display 2026-10-15): the earliest case, when the wallet shows the wait as a range
  // reason 'hold' (D39 to D49): the money just added is held; `hold` is what a screen may show of it, waitSeconds is
  // null (the wallet gives no wait on purpose) and hold.afterRequest says that waiting never helps for this request
  // ownExit, exitHeld (part 5, review F3): the held plan's own class and whether the exit guard holds it too, as the
  // core gave them at this look: the "Send now" dialog of a send left to wait reads them here (no other plan exists
  // while a schedule runs), so a withdrawal is not confirmed with the words of a payment
  // estimate (D63): the arrival estimate of the queued payment at this look (public data only), when the hold holds it
  | { phase: "waiting"; waitSeconds: number | null; waitMinSeconds?: number; reason?: "deposit" | "crowd" | "hold"; hold?: HoldView; ownExit?: "own" | "linked"; exitHeld?: boolean; estimate?: HoldEstimate | null }
  | { phase: "leaving" }
  | { phase: "sent"; slot: bigint; claimLink?: string }
  // deposits: how many doors were deposited before it stopped (they stay in the private balance)
  | { phase: "cancelled"; deposited: boolean; deposits?: number }
  | { phase: "failed"; error: unknown; deposited: boolean; deposits?: number };

/**
 * What must be deposited before a payment can leave: the amount and its fee, less what is ready and what is still
 * maturing, rounded up to the smallest door. 0 when what is maturing already covers it.
 */
export function missingFor(o: { amount: bigint; fee: bigint; ready: bigint; maturing: bigint }): bigint {
  const short = o.amount + o.fee - o.ready - o.maturing;
  if (short <= 0n) return 0n;
  return ((short + DOOR_STEP - 1n) / DOOR_STEP) * DOOR_STEP;
}

/**
 * The doors the scheduled send of `pay` deposits when `missing` > 0: the core's planPaymentTopUp, which keeps the
 * payment to one VJS (at most two notes of one tree) and avoids a top-up that adds up to the payment (SD 9). A
 * greedy split into doors would leave three or more notes no VJS can spend, so without the core's planner nothing is
 * scheduled (null). privacy-2026-11 fix 2: the core draws the door among the quiet ones (and keeps its draw for this
 * payment until a deposit); `maxDoorSum` (what the deposit wallet can pay, once read) keeps the draw within it.
 */
export function depositPieces(wallet: StyxWalletView, missing: bigint, pay: { amountLamports: bigint }, maxDoorSum?: bigint): bigint[] | null {
  if (missing <= 0n) return [];
  if (!wallet.planPaymentTopUp) return null;
  return wallet.planPaymentTopUp(maxDoorSum === undefined ? { amountLamports: pay.amountLamports } : { amountLamports: pay.amountLamports, maxDoorSum });
}

/** the core's refusal of a payout because the hold on money just added holds it (its verdict carries a held view) */
function heldAgain(e: unknown): boolean {
  const v = (e as { name?: unknown; verdict?: { hold?: { state?: unknown }; forced?: unknown } } | null) ?? null;
  return !!v && v.name === "GuardHoldError" && v.verdict?.hold?.state === "held" && !v.verdict.forced;
}

/** D65: the queue's refusal of a request that money added after it would pay (errors.ts gives its line) */
function moneyAfterRequest(): Error {
  return Object.assign(new Error("money added after this request cannot pay it"), { code: "money-after-request" });
}

/** D63: the arrival estimate of a queued payment (pool-core holdEstimate; null when the core has none or it fails) */
function estimateOf(wallet: StyxWalletView, amountLamports: bigint): HoldEstimate | null {
  try {
    return wallet.holdEstimate?.({ amountLamports }) ?? null;
  } catch {
    return null;
  }
}

/** a deposit's network fee and margin, beyond its door, the wallet must hold (one signature, a few accounts) */
export const DEPOSIT_FEE_MARGIN_LAMPORTS = 100_000n;

/**
 * privacy-2026-11 fix 2: what the deposit wallet can put into doors, from its SOL and the number of doors (each pays
 * its own transaction): null when the read failed (the draw is then kept as it is).
 */
export function doorBudget(lamports: bigint | null, doors: number): bigint | null {
  if (lamports === null) return null;
  const b = lamports - BigInt(Math.max(1, doors)) * DEPOSIT_FEE_MARGIN_LAMPORTS;
  return b > 0n ? b : 0n;
}

const WAITING_CODES = new Set(["insufficient", "hold"]);

/**
 * How long a waiting send naps before it asks again: the wait left, at most the recheck. speed2-2026-10-15: a wait the
 * core shows as over (0 s, its next checkpoint is due) naps the full recheck; the sync's events wake it anyway. A 0 ms
 * nap asked the core again at once, again and again, until the note was ready.
 */
function napMs(waitSeconds: number | null, recheckMs: number): number {
  return waitSeconds !== null && waitSeconds > 0 ? Math.min(recheckMs, waitSeconds * 1000) : recheckMs;
}

/**
 * The longest maturity left on the balance, in seconds (null when nothing is maturing), and the earliest every maturing
 * note could be ready when the wallet is not sure.
 */
function maturityRange(wallet: StyxWalletView): { waitSeconds: number | null; waitMinSeconds?: number } {
  try {
    const m = wallet.balance().v2.maturing;
    if (!m.length) return { waitSeconds: null };
    const waitSeconds = Math.max(...m.map((n) => n.secondsLeft));
    return m.some((n) => n.secondsLeftMin !== undefined) ? { waitSeconds, waitMinSeconds: Math.max(...m.map((n) => n.secondsLeftMin ?? n.secondsLeft)) } : { waitSeconds };
  } catch {
    return { waitSeconds: null };
  }
}

export interface Scheduled {
  /** Stops the send if it has not started to leave; what was deposited stays in the private balance. */
  cancel(): void;
  /**
   * D39: send it now although the hold holds it. `confirmed` is the sentence the user ticked in the forced-send dialog
   * (anything else forces nothing); the send then leaves at its next look, through the core's forced send. A send
   * that is no longer held by then leaves as any other, not forced. The confirmation is used up by that look: a send
   * that could not leave at it and is held again later needs a new one.
   * D64: the user's own money only (an own withdrawal, where 'scheduled'; a move, where 'move' or 'sweep'). For a
   * payment to someone else it forces nothing: the send stays queued.
   */
  forceNow(confirmed: string, where: ForceWhere): void;
  done: Promise<void>;
}

export function scheduleSend(o: {
  wallet: StyxWalletView;
  signer: DepositSigner;
  to: Payee;
  amountLamports: bigint;
  pieces: bigint[];
  onState(state: ScheduleState): void;
  recheckMs?: number;
  /**
   * D50 (founder 2026-11-19): the plain warnings the user accepted on the screen for THIS payout before it was left to
   * wait (the self-link of point 54, the exact amount of point 58). A withdrawal to the user's own wallet waits under
   * the hold like any payment, and leaves through the core's withdraw or prepare with these, never without them.
   */
  confirm?: { self?: boolean; exact?: boolean };
  /**
   * Part 5 (review F6): a move between two balances of the same user, to a request the caller made itself in the same
   * action (bring a balance in, the partner sweep). The request is not told to the paying balance as a request seen,
   * and the core plans it with `ownRequest`: money added to that balance within the hour before the click was "after
   * the request", the line said "the receiver knows when they asked" of the user's own move, and the move could never
   * leave by itself. The hold's count and time still hold it. Never set for a payment to anyone else.
   */
  ownMove?: boolean;
  /**
   * framedesign-2026-10-20 (founder decision: several deposits in a row, an explicit choice per funding, after the
   * warning that they can be added up and linked to the payment): the name of that chained funding. Its doors go one
   * right after the other, each its own wallet signature, with no wait drawn between them (pool-core deposit's chain).
   */
  chain?: string;
}): Scheduled {
  const { wallet } = o;
  let cancelled = false;
  let leaving = false;
  let deposited = false;
  let deposits = 0;
  // the step running, named in a failure that has no code of its own (founder 2026-10-07)
  let stage: "deposit" | "plan" | "prove" | "send" = "deposit";
  let wake: (() => void) | null = null;
  // D39: the user's confirmation of a forced send, for the NEXT look of this send alone (repair 2026-11-19, security
  // review L1): it is taken at that look and gone after it, whatever the look finds. A send still held later (the look
  // failed to plan, a new deposit) shows the held line again and asks again
  let force: { confirmed: string; where: ForceWhere } | null = null;
  let stopWithdraw: (() => void) | null = null;

  /** Resolves on the next core event, after `ms`, or at a cancel, whichever comes first. */
  function nap(ms: number) {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms);
      const off = wallet.on(() => done());
      wake = done;
      function done() {
        clearTimeout(timer);
        off();
        wake = null;
        resolve();
      }
    });
  }

  async function run() {
    // a payment that answers a request shown to this device (a move pays the caller's own request: not one)
    const toRequest = o.to.kind === "request" && !o.ownMove;
    // D65 (open, the interim): what this send would deposit comes after the request and could never pay it. Asked on
    // the ground the Send card and the pair tab ask it: a wallet that holds money just added (moneyHold). A core with
    // no hold has no request rule, and those screens offer its deposit: refusing it here failed the press they offered
    if (o.pieces.length > 0 && !!wallet.moneyHold && requestRefused({ request: toRequest, addsMoney: true })) throw moneyAfterRequest();
    // D45, D47: the wallet learns of the request before any deposit of this send, whenever the send is planned, with
    // the first sight the page kept if it saw the request before a balance was open (requestSight.ts)
    const seenAt = toRequest && o.to.kind === "request" ? seeRequest(wallet, o.to.text) : undefined;
    // WP10f item 2 (forensics pass 2: 10M + 50M doors from one wallet in the same second published the amount; this
    // replaces the single approval of founder point 22): one door at a time, the next one after a random wait of 1 to
    // 6 hours drawn by the core; the core refuses a second door from the same wallet within the hour anyway
    for (let i = 0; i < o.pieces.length; i++) {
      if (cancelled) return o.onState({ phase: "cancelled", deposited, deposits });
      if (i > 0 && !o.chain) {
        const s = wallet.depositSpreadSeconds?.() ?? 3_600;
        const until = Date.now() + s * 1000;
        o.onState({ phase: "depositing", n: i + 1, count: o.pieces.length, nextInSeconds: s });
        while (!cancelled && Date.now() < until) await nap(until - Date.now());
        if (cancelled) return o.onState({ phase: "cancelled", deposited, deposits });
      }
      o.onState({ phase: "depositing", n: i + 1, count: o.pieces.length });
      await (o.chain ? wallet.deposit(o.pieces[i], o.signer, { chain: o.chain }) : wallet.deposit(o.pieces[i], o.signer));
      deposited = true;
      deposits = i + 1;
    }
    for (;;) {
      if (cancelled) return o.onState({ phase: "cancelled", deposited, deposits });
      stage = "plan";
      // the confirmation, if one was given since the last look: this look's, and no later one's
      const forcing = force;
      force = null;
      let plan;
      try {
        plan = wallet.planPayment({ to: o.to, amountLamports: o.amountLamports, source: "auto", ...(seenAt !== undefined ? { requestSeenAt: seenAt } : {}), ...(o.ownMove ? { ownRequest: true } : {}) });
      } catch (e) {
        const code = typeof e === "object" && e !== null && "code" in e ? String((e as { code: unknown }).code) : "";
        if (!WAITING_CODES.has(code)) throw e;
        const range = maturityRange(wallet);
        const wait = range.waitSeconds;
        o.onState({ phase: "waiting", ...range, reason: "deposit" });
        await nap(napMs(wait, o.recheckMs ?? RECHECK_MS));
        continue;
      }
      // The core answers a balance that only maturing notes cover with a refused plan ('insufficient'), not a throw:
      // wait for the maturity like the thrown case above.
      if (plan.route.route === "refused" && WAITING_CODES.has(plan.route.reason ?? "")) {
        const range = maturityRange(wallet);
        const wait = range.waitSeconds;
        o.onState({ phase: "waiting", ...range, reason: "deposit" });
        await nap(napMs(wait, o.recheckMs ?? RECHECK_MS));
        continue;
      }
      if (plan.route.route !== "v2") throw Object.assign(new Error("refused"), { code: plan.route.reason ?? "refused" });
      let forceHeld: ForceHeld | null = null;
      // D50: a payout of the own class (the connected wallet, a deposit wallet, an address paid before, a funder).
      // Once the hold on money just added no longer holds it (over, or forced), what can still hold it is the exit
      // guard, which lets go at the latest at a time limit counted from the click: only the core's withdraw draws
      // that limit, so the payout leaves through it. Cancel stops it while it waits.
      const ownPayout = o.to.kind === "address" && !!plan.guard.ownExit && !!wallet.withdraw;
      let viaWithdraw = false;
      if (plan.guard.verdict === "hold") {
        const held = moneyHeld(plan);
        // D65 (open, the interim): money in play came after this request, so waiting can never make it ready
        if (held && requestRefused({ request: toRequest, afterRequest: held.afterRequest })) throw moneyAfterRequest();
        forceHeld = held && forcing ? forceHeldFor(plan, forcing.confirmed, forcing.where) : null;
        if (ownPayout && (held ? !!forceHeld && !!plan.guard.exitHeld : true)) viaWithdraw = true;
        else if (!forceHeld) {
          // the same nap whatever holds it: the page asks the core again at one pace, held by the hold or by a crowd
          o.onState(
            held
              ? { phase: "waiting", waitSeconds: null, reason: "hold", hold: held, ...(plan.guard.ownExit ? { ownExit: plan.guard.ownExit } : {}), ...(plan.guard.exitHeld ? { exitHeld: true } : {}), estimate: estimateOf(wallet, o.amountLamports) }
              : { phase: "waiting", waitSeconds: plan.guard.waitSeconds, reason: "crowd" },
          );
          await nap(Math.min(o.recheckMs ?? RECHECK_MS, (plan.guard.waitSeconds ?? Infinity) * 1000));
          continue;
        }
      }
      const confirms = { ...(o.confirm?.self ? { confirmSelfLink: true } : {}), ...(o.confirm?.exact ? { confirmExactExit: true } : {}) };
      if (viaWithdraw && o.to.kind === "address" && wallet.withdraw) {
        const ctl = new AbortController();
        stopWithdraw = () => ctl.abort();
        o.onState({ phase: "waiting", waitSeconds: null, reason: "crowd" });
        stage = "send";
        try {
          const result = await wallet.withdraw({
            address: o.to.address, amountLamports: o.amountLamports, ...confirms, ...(forceHeld ? { forceHeld } : {}), signal: ctl.signal,
            onHold: (h) => o.onState({ phase: "waiting", waitSeconds: Math.max(0, h.leavesBy - Math.floor(Date.now() / 1000)), reason: "crowd" }),
          });
          return o.onState({ phase: "sent", slot: result.slot, claimLink: result.claimLink });
        } catch (e) {
          if (cancelled) return o.onState({ phase: "cancelled", deposited, deposits });
          // money was added between this look and the withdrawal's own: the hold holds it again. Not a failure: the
          // next look shows the held line (a confirmation given for the look before is used up, as for any send)
          if (!forceHeld && heldAgain(e)) continue;
          throw e;
        } finally {
          stopWithdraw = null;
        }
      }
      leaving = true;
      o.onState({ phase: "leaving" });
      stage = "prove";
      // a forced send is sent with the plan prepare returns (the guard ran again with the hold forced)
      const opts = { ...confirms, ...(forceHeld ? { forceHeld } : {}) };
      const prepared = Object.keys(opts).length ? await wallet.prepare(plan, opts) : await wallet.prepare(plan);
      const verdict = forceHeld ? prepared.plan.guard.verdict : plan.guard.verdict;
      stage = "send";
      const result = await wallet.send(prepared, { mode: verdict === "discreet" ? "discreet" : "immediate" });
      return o.onState({ phase: "sent", slot: result.slot, claimLink: result.claimLink });
    }
  }

  const done = run().catch((error) => o.onState({ phase: "failed", error: stageError(stage, error), deposited, deposits }));
  return {
    cancel() {
      if (leaving) return;
      cancelled = true;
      stopWithdraw?.();
      wake?.();
    },
    forceNow(confirmed, where) {
      if (leaving || cancelled) return;
      force = { confirmed, where };
      wake?.();
    },
    done,
  };
}
