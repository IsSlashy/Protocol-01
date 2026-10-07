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
};

export type ErrorScreen = "generic" | "sendGeneric" | "depositGeneric" | "requestGeneric" | "claimGeneric";

/** The i18n key (under v2.errors) for an error thrown by the core on a given screen. */
export function errorKey(e: unknown, fallback: ErrorScreen): string {
  const code = typeof e === "object" && e !== null && "code" in e ? String((e as { code: unknown }).code) : null;
  return `v2.errors.${(code && CODES[code]) || fallback}`;
}
