/**
 * The X lock on this page (founder 2026-10-17, pool-core xlock.ts): the lock's sealed POSTs (a put, a cancel, the
 * popup's claim) go like a submission, through this page's OHTTP route with the proof of work, under Tor through the
 * .onion; its reads (an integrator's public X app data, a released box) are sealed reads of the page's read route.
 * Without a sealed route nothing is sent: no lock is made and none is claimed.
 *
 * The frame (sdkux lane, later) uses the same client: `lock` and `seal` at send, `LockedLinkClaim` at claim.
 */
// the subpaths, not the package index: the /r page and the popup load no wallet core
import { sealedXLockPoster, xLockClient, type XLockClient, type XLockPoster } from "@protocol-01/pool-core/transport/x-lock";
import { powFetch } from "@protocol-01/pool-core/transport/pow";
import type { FetchLike } from "@protocol-01/pool-core/transport";
import type { JsonRpcReader } from "@protocol-01/pool-core/transport/ohttpRead";
import { pageReadRoute } from "@/lib/net/readRoute";
import { routesFor, torBaseOnce } from "@/lib/net/torRoute";
import { ohttpRouteFromEnv } from "@/lib/v2/live/ohttpRoute";
import { workerPowSolver } from "@/lib/v2/live/powSolver";

const pageFetch: FetchLike = async (url, init) => {
  const r = await fetch(url, { method: init?.method, body: init?.body ? init.body.slice().buffer : undefined, headers: init?.headers, cache: "no-store" });
  return { ok: r.ok, status: r.status, arrayBuffer: () => r.arrayBuffer(), json: () => r.json() };
};

let made: Promise<XLockClient> | null = null;

/** this page's X lock client (browser only) */
export function pageXLock(): Promise<XLockClient> {
  made ??= (async () => {
    const tor = await torBaseOnce();
    const origin = window.location.origin;
    const routes = routesFor(tor, { defaultRpc: origin, origin, endpointsCsv: process.env.NEXT_PUBLIC_P01_V2_RELAYER_ENDPOINTS || origin });
    const route = tor ? ohttpRouteFromEnv(origin, tor) : ohttpRouteFromEnv(routes.relayerEndpoints[0] ?? origin);
    let post: XLockPoster | null = null;
    try {
      post = route ? sealedXLockPoster(route, powFetch(pageFetch, workerPowSolver())) : null;
    } catch {
      post = null; // a key config that does not match its pin
    }
    const reads = pageReadRoute(tor);
    const read: JsonRpcReader | null = reads?.sealedRpc
      ? async (text) => {
          const r = await reads.sealedRpc!(text);
          if (!r) throw new Error("no sealed read route now");
          return r;
        }
      : null;
    return xLockClient({ post, read });
  })();
  return made;
}

/** where X sends the receiver back: this site's callback, the one URL each integrator adds to its X app */
export const X_CALLBACK_PATH = "/x/callback";
export const X_LOGIN_PATH = "/x/login";

/** what the claiming page hands its popup, in the popup URL's fragment (never sent to a server) */
export interface PopupParams { integrator: string; lockId: string; salt: string; session: string }

const B64U = /^[A-Za-z0-9_-]{16,64}$/;

export function popupFragment(p: PopupParams): string {
  return new URLSearchParams({ i: p.integrator, l: p.lockId, t: p.salt, p: p.session }).toString();
}

export function readPopupFragment(hash: string): PopupParams | null {
  const q = new URLSearchParams(hash.replace(/^#/, ""));
  const p = { integrator: q.get("i") ?? "", lockId: q.get("l") ?? "", salt: q.get("t") ?? "", session: q.get("p") ?? "" };
  if (!/^[a-z][a-z0-9-]{1,31}$/.test(p.integrator) || !B64U.test(p.lockId) || !B64U.test(p.salt) || !B64U.test(p.session)) return null;
  return p;
}

/** the message the popup posts to the page that opened it (same origin only); the box is sealed to the page's session */
export const POPUP_MESSAGE = "styx-x-lock";
