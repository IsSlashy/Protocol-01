/**
 * Tor routing of the app (founder 2026-10-04 points 26 and 27). When the page runs under Tor, the submissions AND
 * every chain read go through our relayer's .onion endpoint (reads at /api/v2/read), so neither the RPC provider
 * nor we see the user's IP. Under Tor means: the page is a .onion origin, or the Tor Browser signal (its fixed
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

/** The .onion base to route through, or null. `probe` is asked only under the Tor Browser signal. */
export async function detectTorBase(o: TorEnv & { origin: string; endpointsCsv: string; probe: (readUrl: string) => Promise<boolean> }): Promise<string | null> {
  if (ONION_V3_HOST.test(o.hostname)) return o.origin.replace(/\/$/, '');
  if (!torSignal(o)) return null;
  const base = onionEndpoints(o.endpointsCsv)[0];
  if (!base) return null;
  try { return (await o.probe(readEndpoint(base))) ? base : null; } catch { return null; }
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

/** A probe of the read path: a getHealth through the .onion within a few seconds (fails at once outside Tor). */
export async function probeRead(readUrl: string, timeoutMs = 6000): Promise<boolean> {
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

/** The browser's own Tor environment (SSR: not under Tor). */
export function browserTorEnv(): (TorEnv & { origin: string }) | null {
  if (typeof window === 'undefined') return null;
  let timeZone = '';
  try { timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? ''; } catch { timeZone = ''; }
  return { hostname: window.location.hostname, origin: window.location.origin, userAgent: navigator.userAgent, timeZone };
}

let detected: Promise<string | null> | null = null;
/** One detection per page load, shared by the wallet provider (RPC) and the v2 client core (relayer, mirror). */
export function torBaseOnce(endpointsCsv: string = process.env.NEXT_PUBLIC_P01_V2_RELAYER_ENDPOINTS ?? ''): Promise<string | null> {
  if (!detected) {
    const env = browserTorEnv();
    detected = env ? detectTorBase({ ...env, endpointsCsv, probe: (u) => probeRead(u) }) : Promise.resolve(null);
  }
  return detected;
}
