/**
 * The app's chain reads with the v2 switch on (founder 2026-10-07 point 86: no user IP may reach Helius).
 *
 * The app's Connection points at our own site (/api/v2/read) and carries a fetch of its own: every JSON-RPC call
 * (reads, the wallet-signed deposit, its confirmation) is sealed to the worker's gateway key and posted to the site's
 * read relay (/api/v2/ohttp-read). The site sees the IP and a sealed body; the worker sees the read and only the
 * site's address; Helius sees only the worker. When this build has no OHTTP key, or the site or the worker has no
 * read route (an older worker), the calls go to the site's plain read proxy instead: the site then sees the IP and
 * the read, Helius still only our servers, and kind() says 'site' so the route line says so. No WebSocket is opened:
 * confirmations are polled (usePollingConfirmation) and landings come from a polled feed (pool-core poolChain).
 */
import { Connection } from "@solana/web3.js";
// the subpaths, not the package index: this module also runs in the stealth worker (keep its bundle small)
import { ohttpReader, plainReader, ReadRouteMissing, sealedJobStatus, type JobStatusAnswer, type JsonRpcReader, type ReadReply } from "@protocol-01/pool-core/transport/ohttpRead";
import type { FetchLike } from "@protocol-01/pool-core/transport";
import type { OhttpRoute } from "@protocol-01/pool-core/transport/ohttp";
import { sealedLinkReader } from "@protocol-01/pool-core/transport/short-link";
// aliased: a plain function despite its name (it patches one Connection), not a React hook
import { usePollingConfirmation as pollConfirmations } from "@/lib/privacy/worker/pollingConfirm";
import { torBaseOnce } from "@/lib/net/torRoute";

export type ReadKind = "ohttp" | "site";
export const SITE_READ_PATH = "/api/v2/read";

/**
 * The RPC endpoint of the app: our site's read path with the v2 switch on. Under Tor the same route on the .onion
 * (founder 2026-10-10, double layer): sealed reads to <onion>/api/v2/ohttp-read, confirmations polled.
 */
export function appRpc(o: { v2: boolean; torBase: string | null; origin: string; fallback: string }): { endpoint: string; routed: boolean } {
  if (o.torBase) return { endpoint: `${o.torBase}${SITE_READ_PATH}`, routed: true };
  if (!o.v2) return { endpoint: o.fallback, routed: false };
  return { endpoint: `${o.origin}${SITE_READ_PATH}`, routed: true };
}

export interface ReadRoute {
  /** the Connection's endpoint: our site's plain read proxy (a call that escaped the fetch below would still land here) */
  endpoint: string;
  /** never opened; on our site, so a stray subscription can only fail against it, never reach a third party */
  wsEndpoint: string;
  /** web3.js ConnectionConfig.fetch */
  fetch: typeof fetch;
  kind(): ReadKind;
  onKind(cb: (k: ReadKind) => void): () => void;
  /** a Connection on this route, its confirmations polled */
  connection(): Connection;
  /**
   * speed2-2026-10-15 item 4: the relayer job's status as one more sealed read; null when this route is not sealed now.
   * Never over the plain read proxy: there the site would see the IP with the job (its statement lands on chain).
   */
  status(id: string): Promise<JobStatusAnswer | null>;
  /**
   * Founder 2026-10-16: a short link's sealed blob (pool-core transport/shortLink.ts), or null when this route is not
   * sealed now. Never over the plain read proxy: there the site would see the link's id beside the IP.
   */
  link(s: Uint8Array): Promise<Uint8Array | null>;
  /**
   * The X lock (founder 2026-10-17): one JSON-RPC call the worker answers itself (an integrator's public X app data, a
   * released box), sealed; null when this route is not sealed now. Never over the plain read proxy.
   */
  sealedRpc?(text: string): Promise<ReadReply | null>;
}

/**
 * F10 (verify3): the worker's short-link store generation, as the sealed reads of this page (whatever route carried
 * them) and the short-link puts last carried it. No request of its own: it rides in the padding of the reads the page
 * makes anyway (pool-core transport/ohttpRead.ts LINK_GENERATION_HEADER). The listeners hear each new value once.
 */
let linksGen: string | null = null;
const genListeners = new Set<(g: string) => void>();
export function noteLinksGeneration(g: string): void {
  if (g === linksGen) return;
  linksGen = g;
  for (const l of genListeners) l(g);
}
export const linksGeneration = (): string | null => linksGen;
export function onLinksGeneration(cb: (g: string) => void): () => void {
  genListeners.add(cb);
  return () => genListeners.delete(cb);
}

function fetchLike(f: typeof fetch): FetchLike {
  return async (url, init) => {
    const r = await f(url, { method: init?.method, body: init?.body ? init.body.slice().buffer : undefined, headers: init?.headers, cache: "no-store" });
    return { ok: r.ok, status: r.status, arrayBuffer: () => r.arrayBuffer(), json: () => r.json() };
  };
}

/**
 * `held` (a .onion route under the Tor Browser signal): every call waits for the Tor detection; the route it gives
 * back (our site's, the probe failed) carries the call instead of this one, null keeps it here.
 *
 * `sealedOnly` (v1-route 2026-12-03, the envelope pages: ENVELOPE_READS): a build that carries a read key never sends a
 * call in clear. A 404 of the relay or of the gateway fails that call (the next one is sealed again) instead of moving
 * the page to the plain proxy for good, and a key that does not match its pin refuses every call. A build without a
 * read key keeps the plain proxy, and kind() says 'site' as before.
 */
export function createReadRoute(o: { origin: string; ohttp: OhttpRoute | null; fetchFn?: typeof fetch; held?: () => Promise<ReadRoute | null>; sealedOnly?: boolean }): ReadRoute {
  const base = o.fetchFn ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
  const endpoint = `${o.origin}${SITE_READ_PATH}`;
  const site = plainReader(endpoint, fetchLike(base));
  let sealed: JsonRpcReader | null = null;
  try {
    sealed = o.ohttp ? ohttpReader(o.ohttp, fetchLike(base), undefined, { onGeneration: noteLinksGeneration }) : null;
  } catch {
    sealed = null; // a key config that does not match its pin: no OHTTP read route in this build
  }
  const refused = !!o.sealedOnly && !!o.ohttp && !sealed;
  let kind: ReadKind = sealed || refused ? "ohttp" : "site";
  const listeners = new Set<(k: ReadKind) => void>();
  async function read(text: string) {
    if (refused) throw new ReadRouteMissing("this build's sealed read route does not match its pin");
    if (kind === "ohttp" && sealed) {
      try {
        return await sealed(text);
      } catch (e) {
        if (!(e instanceof ReadRouteMissing) || o.sealedOnly) throw e;
        // the site or the worker has no OHTTP read route: the plain proxy from now on, and the screens say so
        if (kind === "ohttp") {
          kind = "site";
          for (const l of listeners) l(kind);
        }
      }
    }
    return site(text);
  }
  const routedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const other = o.held ? await o.held() : null;
    if (other) return other.fetch(input, init);
    const body = init?.body;
    const text = typeof body === "string" ? body : body ? await new Response(body as BodyInit).text() : "";
    const r = await read(text);
    return new Response(r.body, { status: r.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  let conn: Connection | null = null;
  const wsEndpoint = `${o.origin.replace(/^http/, "ws")}${SITE_READ_PATH}`;
  return {
    endpoint,
    wsEndpoint,
    fetch: routedFetch,
    kind: () => kind,
    onKind(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    connection() {
      conn ??= pollConfirmations(new Connection(endpoint, { commitment: "confirmed", fetch: routedFetch, wsEndpoint, disableRetryOnRateLimit: false }));
      return conn;
    },
    async status(id) {
      const other = o.held ? await o.held() : null;
      if (other) return other.status(id);
      if (kind !== "ohttp" || !sealed) return null;
      try {
        return await sealedJobStatus(sealed, id);
      } catch (e) {
        if (e instanceof ReadRouteMissing) return null;
        throw e;
      }
    },
    async link(s) {
      const other = o.held ? await o.held() : null;
      if (other) return other.link(s);
      if (kind !== "ohttp" || !sealed) return null;
      try {
        return await sealedLinkReader(sealed)(s);
      } catch (e) {
        if (e instanceof ReadRouteMissing) return null;
        throw e;
      }
    },
    async sealedRpc(text) {
      const other = o.held ? await o.held() : null;
      if (other) return other.sealedRpc ? other.sealedRpc(text) : null;
      if (kind !== "ohttp" || !sealed) return null;
      try {
        return await sealed(text);
      } catch (e) {
        if (e instanceof ReadRouteMissing) return null;
        throw e;
      }
    },
  };
}

/**
 * The OHTTP route of the reads in this build (the gateway key of the submissions), or null. `via` (a .onion base under
 * Tor) carries the sealed reads instead of the configured relay, so the onion and our site only see sealed bodies.
 */
export function ohttpReadRouteFromEnv(origin: string, via?: string | null): OhttpRoute | null {
  const keyHex = process.env.NEXT_PUBLIC_P01_V2_OHTTP_KEY_CONFIG;
  const pin = process.env.NEXT_PUBLIC_P01_V2_OHTTP_KEY_PIN;
  if (!keyHex || !pin || !/^([0-9a-fA-F]{2})+$/.test(keyHex.trim())) return null;
  const relay = process.env.NEXT_PUBLIC_P01_V2_OHTTP_READ_RELAY_URL || "/api/v2/ohttp-read";
  const keyConfig = Uint8Array.from(keyHex.trim().match(/../g) ?? [], (b) => parseInt(b, 16));
  return { relayUrl: via ? `${via}/api/v2/ohttp-read` : new URL(relay, origin).toString(), keyConfig, pin, authority: new URL(origin).host };
}

/** The base (our site, or the .onion under Tor) of a read-route endpoint, or null for any other RPC endpoint. */
export function readRouteBase(endpoint: string): string | null {
  return endpoint.endsWith(SITE_READ_PATH) ? endpoint.slice(0, -SITE_READ_PATH.length) : null;
}

/** v1-route 2026-12-03: the read route mode of the envelope pages (createReadRoute sealedOnly) */
export const ENVELOPE_READS = { sealedOnly: true } as const;

const pages = new Map<string, ReadRoute>();
/**
 * The one read route of this page for a base (browser only): our site, or the .onion under Tor. The Connection, the
 * v2 core and the route line share it. The .onion's holds every call until the Tor detection answered
 * (tor-2026-10-14): the page starts on it under the Tor Browser signal, and our site gets a call only if the probe
 * failed. `mode` (ENVELOPE_READS on the envelope pages) goes with the route a held call moves to.
 */
export function pageReadRoute(torBase?: string | null, mode: { sealedOnly?: boolean } = {}): ReadRoute | null {
  if (typeof window === "undefined") return null;
  const origin = window.location.origin;
  const base = torBase || origin;
  const sealedOnly = mode.sealedOnly === true;
  const key = sealedOnly ? `${base} sealed` : base;
  let r = pages.get(key);
  if (!r) {
    const held = base === origin ? undefined : async () => {
      const b = await torBaseOnce();
      return b === base ? null : pageReadRoute(b, mode);
    };
    r = createReadRoute({ origin: base, ohttp: ohttpReadRouteFromEnv(origin, base === origin ? null : base), held, ...(sealedOnly ? { sealedOnly } : {}) });
    pages.set(key, r);
  }
  return r;
}
