/**
 * A core error as a plain line (gate wp9ui r1, verifier item 5): the screens never show a raw core or network
 * message (it can carry paths, program errors or the words of the older pools). A known PlanError code of the core
 * (wp9core-api.md ROUTING) gets its own line; anything else gets the generic line of its screen.
 */
const CODES: Record<string, string> = {
  insufficient: "insufficient",
  "above-cap": "aboveCap",
  "exit-grid": "exitGrid",
  "note-range": "noteRange",
  "v2-into-v1": "intoOlder",
  "migrate-first": "migrateFirst",
  hold: "hold",
  "claim-key": "claimKey",
  "claim-link": "claimKey",
  "claim-unlanded": "claimUnlanded",
  // phase 1c (founder, production 2026-10-07): every other refusal code of the core, so no screen falls back to its
  // generic line for a refusal it can explain (lib test v2BackupBlock lists them from pool-core)
  backup: "backup",
  migrate: "migrate",
  cancelled: "cancelled",
  "ask-user": "askUser",
  "no-checkpoint": "noCheckpoint",
  "exact-exit": "exactExit",
  envelope: "envelope",
  door: "door",
  // WP10f item 2: one door per deposit action, the next one from the same wallet an hour later at least
  "deposit-spacing": "depositSpacing",
  "deposit-split": "depositSplit",
  // option d (wallet-2026-11-04): a deposit from a one-time address (pool-core chain/oneTimeSigner.ts, wallet/core.ts)
  "deposit-key": "depositKey",
  "funding-stopped": "fundingStopped",
  "funding-stopped-partly": "fundingStoppedPartly",
  "key-used": "keyUsed",
  "over-funded": "overFunded",
  "over-funded-dust": "overFundedDust",
  unflushed: "unflushed",
  "two-foreign": "twoForeign",
  tree: "tree",
  slot1: "slot1",
  "self-link": "selfLink",
  // fix3: the funders of a deposit wallet could not be read, so the exit needs the warning confirmed
  "funders-unknown": "fundersUnknown",
  residual: "residual",
  relation: "relation",
  refunded: "refunded",
  recipient: "recipient",
  plan: "plan",
  "not-ready": "notReady",
  "no-refund": "noRefund",
  // xlock2-2026-10-18: a draft on anything but a link payment (the frame never does it)
  "x-lock": "xLock",
  "fresh-request": "freshRequest",
  "exit-too-small": "exitTooSmall",
  "discreet-late": "discreetLate",
  // w1fix-2026-10-17: the relayer was still catching up with the pool until the payment could no longer wait
  "catching-up": "catchingUp",
  costs: "costs",
  "claim-not-expired": "claimNotExpired",
  // privacy-2026-11 fix 10: a link payment under the link minimum, and a claim or take-back that would credit nothing
  "link-minimum": "linkMinimum",
  "link-credits-nothing": "linkCreditsNothing",
  claim: "claim",
  attempts: "attempts",
  amount: "amount",
  // the steps of a scheduled send, for an error the core or the wallet gave no code (stageError)
  "deposit-rejected": "depositRejected",
  "deposit-failed": "depositFailed",
  "plan-failed": "planFailed",
  "prove-failed": "proveFailed",
  "send-failed": "sendFailed",
};

/**
 * An error a step gave no code (a wallet rejection, an RPC or relayer failure, a prover crash): the step's code, so the
 * screen says which step stopped; the wallet guard at send time is the hold line. The underlying error goes to the
 * console, redacted, so a user can copy it to us (founder 2026-10-07).
 */
export function stageError(stage: "deposit" | "plan" | "prove" | "send", e: unknown): unknown {
  console.warn(`[styx] the scheduled send stopped (${stage}): ${redactError(e)}`);
  if (typeof e === "object" && e !== null && "code" in e && (e as { code: unknown }).code) return e;
  const name = typeof e === "object" && e !== null && "name" in e ? String((e as { name: unknown }).name) : "";
  const message = e instanceof Error ? e.message : String(e);
  const code =
    name === "GuardHoldError" ? (heldByMoney(e) ? "hold-money" : "hold")
    : stage === "deposit" ? (/reject|denied|declin|cancel/i.test(message) ? "deposit-rejected" : "deposit-failed")
    : `${stage}-failed`;
  return Object.assign(new Error(message), { code, cause: e });
}

/** D39 to D49: the guard's refusal is the hold on money just added (its verdict carries a held HoldView) */
function heldByMoney(e: unknown): boolean {
  const v = (e as { verdict?: { hold?: { state?: unknown } } } | null)?.verdict;
  return v?.hold?.state === "held";
}

/** An error as one line safe to paste: no api key, long keys and signatures cut, at most 400 characters. */
export function redactError(e: unknown): string {
  const code = typeof e === "object" && e !== null && "code" in e ? `[${String((e as { code: unknown }).code)}] ` : "";
  const raw = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  return (code + raw)
    .replace(/api-key=[^&\s"']+/gi, "api-key=<redacted>")
    .replace(/[1-9A-HJ-NP-Za-km-z]{32,}/g, (m) => `${m.slice(0, 4)}...`)
    .replace(/[0-9a-fA-F]{32,}/g, (m) => `${m.slice(0, 4)}...`)
    .slice(0, 400);
}

/** The core refused because more than 1 SOL is not in a checked backup: the screen offers a fresh backup (phase 1c). */
export function isBackupRefusal(e: unknown): boolean {
  return typeof e === "object" && e !== null && "code" in e && (e as { code: unknown }).code === "backup";
}

export type ErrorScreen = "generic" | "sendGeneric" | "depositGeneric" | "requestGeneric" | "claimGeneric";

/** The i18n key (under v2.errors) for an error thrown by the core on a given screen. */
export function errorKey(e: unknown, fallback: ErrorScreen): string {
  const code = typeof e === "object" && e !== null && "code" in e ? String((e as { code: unknown }).code) : null;
  // the core's guard refusal carries a name, not a code (core.ts GuardHoldError)
  if (!code && typeof e === "object" && e !== null && (e as { name?: unknown }).name === "GuardHoldError") return heldByMoney(e) ? "hold.errors.held" : "v2.errors.hold";
  // the same refusal after a scheduled send's stage gave it a code (stageError); its words are in i18n/hold.ts
  if (code === "hold-money") return "hold.errors.held";
  // D65 (open, the interim): the queue does not keep a request that money added after it would pay (scheduled.ts)
  if (code === "money-after-request") return "hold.errors.afterRequest";
  return `v2.errors.${(code && CODES[code]) || fallback}`;
}
