import { integrators as all, isExactOrigin, type Integrator as IntegratorEntry } from "./integratorList.mjs";

/** One integrator of the SDK v2 (lib/embed/integratorList.mjs holds the list and its rules). */
export type Integrator = IntegratorEntry;
export { isExactOrigin };

/** The integrators of this build: Loofta, and the loopback test partner and Loofta concept demo of a local build. */
export function integrators(
  csv: string | undefined = process.env.NEXT_PUBLIC_STYX_EMBED_TEST_ORIGINS,
  demoCsv: string | undefined = process.env.NEXT_PUBLIC_STYX_EMBED_LOOFTA_DEMO_ORIGINS,
): Integrator[] {
  return all(csv, demoCsv);
}

/** The integrator with exactly this id, or null (ids are lower case; nothing is matched loosely). */
export function integratorById(id: unknown, csv?: string): Integrator | null {
  if (typeof id !== "string") return null;
  return integrators(csv).find((i) => i.id === id) ?? null;
}

/** One of the integrator's exact origins. */
export function isIntegratorOrigin(i: Integrator, origin: unknown): origin is string {
  return typeof origin === "string" && isExactOrigin(origin) && i.origins.includes(origin);
}

/**
 * Where a link payment made in this integrator's frame is shared: its own claim page (<origin>/r#<s>, served by the
 * loader) when it has one, else styx.cash's. The secret is the same either way; only the page that opens it differs.
 */
export function claimPageBase(i: Integrator | null, styxOrigin: string): string {
  return `${i?.claimOrigin ?? styxOrigin}/r`;
}
