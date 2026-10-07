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
  unflushed: "unflushed",
  "two-foreign": "twoForeign",
  tree: "tree",
  slot1: "slot1",
  "self-link": "selfLink",
  residual: "residual",
  relation: "relation",
  refunded: "refunded",
  recipient: "recipient",
  plan: "plan",
  "not-ready": "notReady",
  "no-refund": "noRefund",
  "fresh-request": "freshRequest",
  "exit-too-small": "exitTooSmall",
  "discreet-late": "discreetLate",
  costs: "costs",
  "claim-not-expired": "claimNotExpired",
  claim: "claim",
  attempts: "attempts",
  amount: "amount",
};

/** The core refused because more than 1 SOL is not in a checked backup: the screen offers a fresh backup (phase 1c). */
export function isBackupRefusal(e: unknown): boolean {
  return typeof e === "object" && e !== null && "code" in e && (e as { code: unknown }).code === "backup";
}

export type ErrorScreen = "generic" | "sendGeneric" | "depositGeneric" | "requestGeneric" | "claimGeneric";

/** The i18n key (under v2.errors) for an error thrown by the core on a given screen. */
export function errorKey(e: unknown, fallback: ErrorScreen): string {
  const code = typeof e === "object" && e !== null && "code" in e ? String((e as { code: unknown }).code) : null;
  return `v2.errors.${(code && CODES[code]) || fallback}`;
}
