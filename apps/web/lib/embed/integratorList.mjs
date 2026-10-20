/**
 * The Styx SDK v2 (sdkv2-2026-10-17, founder picks of 2026-10-14 to 10-17): the sites allowed to frame styx.cash's
 * hosted widget. Personalisation per integrator is CONFIG, never code: its id, the name the frame shows, its exact
 * origins, the return URL of "Back to <name>", its own claim page, its colours and its logo. Loofta is the first
 * entry: https://www.loofta.com, its page, confirmed by the founder 2026-10-18 (https://loofta.com answers 307 to it;
 * neither the apex nor pay.loofta.com may frame Styx). Before it is live, Loofta must host /r with the loader, and add
 * https://styx.cash to its content security policy's script-src, frame-src and child-src (on 2026-10-18 it had none of
 * them); its look comes later from the founder.
 *
 * Plain JavaScript on purpose: next.config.mjs builds the per-integrator frame-ancestors rule from this list, and the
 * site's TypeScript reads the same list (lib/embed/integrators.ts).
 *
 * Rules the checks below hold every entry to:
 *  - an origin is one exact web origin (scheme, host, port); nothing is matched by prefix, suffix or pattern, so
 *    www.loofta.com.evil.example or another scheme is another origin and refused; https only, except loopback http
 *    for a local test page;
 *  - the return URL and the claim page are on one of the integrator's own origins, and come from here alone: never a
 *    URL inside a link or a message, so no link can send anyone anywhere (no open redirect);
 *  - colours are #rrggbb; a logo is a file styx.cash serves itself (/embed/logos/...), so the frame fetches nothing
 *    from the partner.
 */

/**
 * An integrator's look in the frame. Colours always; the rest only when its config asks, else Styx's own:
 * font, one of the faces the frame ships itself (EMBED_FONTS, components/embed/embedTheme.ts), never a partner file;
 * radius, the corner radius of its cards and buttons in px; fill, the main button filled with the accent.
 * @typedef {{ accent: string, background: string, text: string, font?: string, radius?: number, fill?: boolean }} Theme
 */
/**
 * @typedef {object} Integrator
 * @property {string} id the path segment of its frame, /embed/<id>
 * @property {string} name the name the frame shows ("Back to <name>")
 * @property {readonly string[]} origins the exact origins that may frame /embed/<id> and talk to it
 * @property {string | null} returnUrl where "Back to <name>" goes: on one of its origins
 * @property {string | null} claimOrigin the origin whose /r page (the loader's claim page) opens its links; null: styx.cash/r
 * @property {Theme} theme
 * @property {string | null} logo a path under /embed/logos/ on styx.cash
 * @property {boolean} [xLock] xlock2-2026-10-18: its frame offers "For an X account" beside the free link (founder
 *   2026-10-17: the X lock exists only through integrators, each with its OWN X app, registered on the worker under this
 *   id: P01_V2_X_APPS, server/xlock.ts); absent or false, its links stay free
 */

const LOOPBACK = new Set(["localhost", "127.0.0.1"]);
/** a letter first; never v<digits> (the loader's folders, /embed/v2/styx.js) nor "pair" (the setup tab, /embed/pair) */
const ID = /^(?!v\d+$|pair$)[a-z][a-z0-9-]{1,31}$/;
const COLOUR = /^#[0-9a-fA-F]{6}$/;
const LOGO = /^\/embed\/logos\/[a-z0-9-]{1,40}\.(?:svg|png)$/;
/** the faces the frame ships for a theme (components/embed/embedTheme.ts loads them from styx.cash itself) */
export const EMBED_FONTS = Object.freeze(["manrope"]);

/** @type {Theme} */
const STYX_THEME = { accent: "#39c5bb", background: "#0a0a0c", text: "#eae7df" };

/** @type {readonly Integrator[]} */
export const INTEGRATORS = Object.freeze([
  {
    id: "loofta",
    name: "Loofta",
    origins: ["https://www.loofta.com"],
    returnUrl: "https://www.loofta.com/",
    claimOrigin: "https://www.loofta.com",
    theme: STYX_THEME,
    logo: null,
    // off until Loofta's own X app is registered on the worker and that worker is live (xlock2 report, onboarding)
    xLock: false,
  },
  // framedesign-2026-10-20 (founder go 2026-10-20, an unlisted link for Lisa): the hosted Loofta x Styx concept demo,
  // a static copy of Loofta's landing page on its OWN registrable domain (its own Vercel project, styx-loofta-concept,
  // never a styx.cash path), devnet only, noindex, its line "Concept demo, not affiliated with Loofta, devnet only".
  // The project exists under our account, so no one else holds the name: remove this entry BEFORE ever deleting it.
  {
    id: "loofta-concept",
    // its own name, so its frame and /app's partner balances never read as Loofta's own page
    name: "Loofta demo",
    origins: ["https://styx-loofta-concept.vercel.app"],
    returnUrl: "https://styx-loofta-concept.vercel.app/",
    claimOrigin: "https://styx-loofta-concept.vercel.app",
    theme: { accent: "#ff5a1a", background: "#0f0f12", text: "#f4f2ec", font: "manrope", radius: 18, fill: true },
    logo: "/embed/logos/loofta-demo.svg",
    xLock: false,
  },
]);

/** An exact web origin: https anywhere, http on a loopback host only (a local test page). */
export function isExactOrigin(s) {
  if (typeof s !== "string") return false;
  let u;
  try {
    u = new URL(s);
  } catch {
    return false;
  }
  if (u.origin !== s) return false;
  return u.protocol === "https:" || (u.protocol === "http:" && LOOPBACK.has(u.hostname));
}

/** An absolute URL on one of `origins`, with no credentials and no fragment. */
function onOrigins(url, origins) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return origins.includes(u.origin) && !u.username && !u.password && !u.hash && url === u.href;
}

/** Why an entry is refused, or null when it holds every rule above. */
export function integratorProblem(i) {
  if (!i || typeof i !== "object") return "not an object";
  if (typeof i.id !== "string" || !ID.test(i.id)) return "id";
  if (typeof i.name !== "string" || !/^[\p{L}\p{N} .&'-]{1,40}$/u.test(i.name)) return "name";
  if (!Array.isArray(i.origins) || i.origins.length === 0 || !i.origins.every(isExactOrigin)) return "origins";
  if (i.returnUrl !== null && !onOrigins(i.returnUrl, i.origins)) return "returnUrl";
  if (i.claimOrigin !== null && !i.origins.includes(i.claimOrigin)) return "claimOrigin";
  const t = i.theme;
  if (!t || ![t.accent, t.background, t.text].every((c) => typeof c === "string" && COLOUR.test(c))) return "theme";
  if (t.font !== undefined && !EMBED_FONTS.includes(t.font)) return "theme";
  if (t.radius !== undefined && !(Number.isInteger(t.radius) && t.radius >= 0 && t.radius <= 32)) return "theme";
  if (t.fill !== undefined && typeof t.fill !== "boolean") return "theme";
  if (i.logo !== null && (typeof i.logo !== "string" || !LOGO.test(i.logo))) return "logo";
  if (i.xLock !== undefined && typeof i.xLock !== "boolean") return "xLock";
  return null;
}

/**
 * The local build's test partner (NEXT_PUBLIC_STYX_EMBED_TEST_ORIGINS, comma separated): loopback origins only, so a
 * stray value in a deployed build cannot add a real site. Its claim page and return URL are its first origin's.
 * @returns {Integrator | null}
 */
export function testIntegrator(csv = process.env.NEXT_PUBLIC_STYX_EMBED_TEST_ORIGINS) {
  const origins = (csv ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => isExactOrigin(s) && LOOPBACK.has(new URL(s).hostname));
  if (origins.length === 0) return null;
  // the X lock on: a local run's worker registers a (mock) X app for "test"
  return { id: "test", name: "Test shop", origins, returnUrl: `${origins[0]}/`, claimOrigin: origins[0], theme: STYX_THEME, logo: null, xLock: true };
}

/**
 * The local Loofta concept demo (examples/loofta-demo, NEXT_PUBLIC_STYX_EMBED_LOOFTA_DEMO_ORIGINS, comma separated):
 * the test partner's mechanism with Loofta's name and the look of its public landing page, captured 2026-10-17: its
 * orange #ff5a1a, page #0f0f12, text #f4f2ec, body face Manrope, 18 px corners (its pay card's option row), a filled
 * main button, and its white wordmark (public/embed/logos/loofta-demo.svg, paths only). Loopback origins only: no real
 * Loofta origin enters a build this way. Its X lock is off, as Loofta's own entry's (framedesign-2026-10-20: the demo
 * shows what Loofta gets; it inherited the test partner's lock by the spread above).
 * @returns {Integrator | null}
 */
export function looftaDemoIntegrator(csv = process.env.NEXT_PUBLIC_STYX_EMBED_LOOFTA_DEMO_ORIGINS) {
  const t = testIntegrator(csv ?? "");
  if (!t) return null;
  return {
    ...t,
    id: "loofta-demo",
    name: "Loofta",
    theme: { accent: "#ff5a1a", background: "#0f0f12", text: "#f4f2ec", font: "manrope", radius: 18, fill: true },
    logo: "/embed/logos/loofta-demo.svg",
    xLock: false,
  };
}

/** Every integrator of this build, each held to the rules (a bad entry stops the build and the page alike). */
export function integrators(csv, demoCsv) {
  const all = [...INTEGRATORS];
  for (const local of [testIntegrator(csv), looftaDemoIntegrator(demoCsv)]) if (local) all.push(local);
  const ids = new Set();
  for (const i of all) {
    const p = integratorProblem(i);
    if (p) throw new Error(`integrator ${String(i && i.id)}: ${p}`);
    if (ids.has(i.id)) throw new Error(`integrator ${i.id}: twice`);
    ids.add(i.id);
  }
  return all;
}

/**
 * The anti-framing headers (widget step 0, and the SDK v2's frame): no site may frame any page of ours, except each
 * integrator's own frame /embed/<id>, which only that integrator's origins may frame. Next applies every matching rule
 * in order and a later one overrides the same key, so /embed/... is left out of the first rule (an X-Frame-Options
 * DENY could not be taken back), forbidden again as a whole by the second, and opened per integrator by the last.
 */
export function frameHeaderRules(csv) {
  return [
    {
      source: "/:path((?!embed(?:/|$)).*)",
      headers: [
        { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
        { key: "X-Frame-Options", value: "DENY" },
      ],
    },
    { source: "/embed", headers: [{ key: "Content-Security-Policy", value: "frame-ancestors 'none'" }] },
    { source: "/embed/:path*", headers: [{ key: "Content-Security-Policy", value: "frame-ancestors 'none'" }] },
    ...integrators(csv).map((i) => ({
      source: `/embed/${i.id}`,
      headers: [{ key: "Content-Security-Policy", value: `frame-ancestors ${i.origins.join(" ")}` }],
    })),
  ];
}
