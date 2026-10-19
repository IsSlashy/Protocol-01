/**
 * I4 (plan review 2026-10-19): a payment read from the fragment (a claim link, a request, a Styx address) leaves the
 * address bar at once, and the tab's own history entry keeps it (history.state), so a reload or Back shows the same
 * page. Never localStorage or sessionStorage. The state is a fresh object, not a copy of the current one: Next's
 * patched replaceState then adds its own router state and learns the new address, and never writes the fragment back
 * (AppV2 drops its fragment the same way). Measured limit (reports/smallfix.md, 2026-10-19): the browser's history
 * database keeps every address the tab showed, the one it was opened with included; this keeps the payment out of
 * the address bar, the open-tabs sync and a copied address, not out of that database.
 */
export const KEPT_CLAIM = "styx:claim";
export const KEPT_PAY = "styx:pay";

/** The address becomes `path` with no fragment; this tab's history entry keeps `fragment` (the "#..." text) under `key`. */
export function keepInEntry(key: string, fragment: string, path = window.location.pathname + window.location.search): void {
  window.history.replaceState({ [key]: fragment }, "", path);
}

/** The fragment this tab's history entry keeps under `key`, or null. */
export function keptInEntry(key: string): string | null {
  const v: unknown = window.history.state?.[key];
  return typeof v === "string" ? v : null;
}
