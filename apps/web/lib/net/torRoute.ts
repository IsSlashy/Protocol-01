/**
 * Tor routing of the app (founder 2026-10-04 points 26 and 27). When the page runs under Tor, the submissions AND
 * every chain read go through our relayer's .onion endpoint, so neither the RPC provider nor we see the user's IP. With
 * the OHTTP route in the build they go sealed too (founder 2026-10-10, double layer): /api/v2/ohttp and
 * /api/v2/ohttp-read on the onion, so the onion and our site see sealed bodies only; /api/v2/read without it. Under Tor means: the page is a .onion origin, or the Tor Browser signal (its fixed
 * Firefox ESR user agent on "Windows NT 10.0" with the UTC time zone) is CONFIRMED by reaching our .onion relayer,
 * which only a Tor client can do. Outside Tor nothing changes and nothing is probed.
 */
const ONION_V3_HOST = /^[a-z2-7]{56}\.onion$/;

export interface TorEnv { hostname: string; userAgent: string; timeZone: string }

export function torSignal(e: TorEnv): boolean {
  if (ONION_V3_HOST.test(e.hostname)) return true;
  const torBrowserUa = /^Mozilla\/5\.0 \(Windows NT 10\.0; rv:\d+\.0\) Gecko\/20100101 Firefox\/\d+\.0$/.test(e.userAgent);
  return torBrowserUa && (e.timeZone === 'UTC' || e.timeZone === 'Etc/UTC' || e.timeZone === 'Atlantic/Reykjavik');
}

/** the v3 .onion endpoints of the relayer list (NEXT_PUBLIC_P01_V2_RELAYER_ENDPOINTS) */
export function onionEndpoints(csv: string): string[] {
  return csv.split(',').map((s) => s.trim().replace(/\/$/, '')).filter((s) => {
    try { return ONION_V3_HOST.test(new URL(s).hostname); } catch { return false; }
  });
}

export const readEndpoint = (base: string): string => `${base}/api/v2/read`;

/** The .onion base to route through, or null. `probe` (given the .onion base) is asked only under the Tor Browser signal. */
export async function detectTorBase(o: TorEnv & { origin: string; endpointsCsv: string; probe: (base: string) => Promise<boolean> }): Promise<string | null> {
  if (ONION_V3_HOST.test(o.hostname)) return o.origin.replace(/\/$/, '');
  if (!torSignal(o)) return null;
  const base = onionEndpoints(o.endpointsCsv)[0];
  if (!base) return null;
  try { return (await o.probe(base)) ? base : null; } catch { return null; }
}

/** The RPC endpoint, the relayer list (the chosen one first) and the mirror base for a Tor base or none. */
export function routesFor(torBase: string | null, o: { defaultRpc: string; origin: string; endpointsCsv: string }): { rpc: string; relayerEndpoints: string[]; mirrorBase: string } {
  const listed = o.endpointsCsv.split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean);
  const endpoints = listed.length ? listed : [o.origin];
  // tor-2026-10-10: outside Tor a .onion cannot be reached, so the list may name the .onion alone (every domain and
  // preview then keeps its own origin as relayer)
  const clear = listed.filter((e) => !onionEndpoints(e).length);
  if (!torBase) return { rpc: o.defaultRpc, relayerEndpoints: clear.length ? clear : [o.origin], mirrorBase: o.origin };
  return { rpc: readEndpoint(torBase), relayerEndpoints: [torBase, ...endpoints.filter((e) => e !== torBase)], mirrorBase: torBase };
}

/**
 * How long the probe waits for the .onion. tor-2026-10-10: the first call on a fresh circuit (the rendezvous) took
 * 1.7 to 8.8 s (median 3.5 s, n=10); 6 s let about 1 Tor Browser load in 10 fall back to the clearnet route.
 */
export const PROBE_TIMEOUT_MS = 15_000;

/** A probe of the read path: a getHealth through the .onion (fails at once outside Tor). */
export async function probeRead(readUrl: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(readUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getHealth' }), signal: ctl.signal, cache: 'no-store' });
    return r.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

/**
 * The probe of a build with the OHTTP route (founder 2026-10-10, double layer: no plain JSON-RPC on the onion): a GET of
 * the public key config, no body and nothing of the user, a simple request (no CORS preflight).
 */
export async function probeKeys(base: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(`${base}/api/v2/ohttp-keys`, { signal: ctl.signal, cache: 'no-store' });
    return r.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

/** The build's OHTTP key config and pin are set: under Tor the requests go sealed through the .onion. */
export const sealedBuild = (): boolean => !!process.env.NEXT_PUBLIC_P01_V2_OHTTP_KEY_CONFIG && !!process.env.NEXT_PUBLIC_P01_V2_OHTTP_KEY_PIN;

/** The browser's own Tor environment (SSR: not under Tor). */
export function browserTorEnv(): (TorEnv & { origin: string }) | null {
  if (typeof window === 'undefined') return null;
  let timeZone = '';
  try { timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? ''; } catch { timeZone = ''; }
  return { hostname: window.location.hostname, origin: window.location.origin, userAgent: navigator.userAgent, timeZone };
}

/**
 * The .onion base a page under the Tor Browser signal starts on, before the detection answers (tor-2026-10-14: the
 * page started on our site's route and its first reads went there through the Tor exit). Its read route holds every
 * call until the answer (lib/net/readRoute.ts pageReadRoute). Null outside the signal and on a .onion page.
 */
export function heldTorBase(endpointsCsv: string = process.env.NEXT_PUBLIC_P01_V2_RELAYER_ENDPOINTS ?? ''): string | null {
  const env = browserTorEnv();
  if (!env || ONION_V3_HOST.test(env.hostname) || !torSignal(env)) return null;
  return onionEndpoints(endpointsCsv)[0] ?? null;
}

let detected: Promise<string | null> | null = null;
/** One detection per page load, shared by the wallet provider (RPC) and the v2 client core (relayer, mirror). */
export function torBaseOnce(endpointsCsv: string = process.env.NEXT_PUBLIC_P01_V2_RELAYER_ENDPOINTS ?? ''): Promise<string | null> {
  if (!detected) {
    const env = browserTorEnv();
    detected = env ? detectTorBase({ ...env, endpointsCsv, probe: (b) => (sealedBuild() ? probeKeys(b) : probeRead(readEndpoint(b))) }) : Promise.resolve(null);
  }
  return detected;
}
