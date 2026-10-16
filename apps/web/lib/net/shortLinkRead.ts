/**
 * Founder 2026-10-16: a short link opened on this page. Its sealed blob is read by id through the page's sealed read
 * route (the .onion's under Tor, like every other sealed read), never the plain read proxy, and opened here with the
 * key derived from the secret after the "#".
 */
// the subpath, not the package index: no wallet core on the /r page
import { shortLinkClient, type LinkReader, type OpenedShortLink } from "@protocol-01/pool-core/transport/short-link";
import { pageReadRoute } from "@/lib/net/readRoute";
import { torBaseOnce } from "@/lib/net/torRoute";

/** the blob through this page's sealed read route; null when the route is not sealed now */
export const pageLinkReader: LinkReader = async (s) => {
  const route = pageReadRoute(await torBaseOnce());
  return route ? route.link(s) : null;
};

export function openShortLinkHere(s: Uint8Array, read: LinkReader = pageLinkReader): Promise<OpenedShortLink> {
  return shortLinkClient({ origin: window.location.origin, post: null, read }).open(s);
}
