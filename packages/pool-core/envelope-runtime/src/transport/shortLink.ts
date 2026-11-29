/**
 * The wallet's side of the short links (shortLink.ts, founder 2026-10-16). Browser-safe.
 *
 * A put or a delete is sealed to the gateway and posted to the relay like a submission (transport/ohttp.ts
 * sealedCall: the same padded size, the proof of work of the route, a 64-byte acknowledgment after the same delay); a
 * read is one more sealed read of the read route (transport/ohttpRead.ts), answered by the gateway itself at one size
 * whatever the outcome. The relay sees an address and sealed bytes; the gateway sees the id and a blob it cannot open,
 * never s, the key nor the address. Under Tor both go through the .onion like every other sealed call. Nothing is ever
 * sent in plain: without a sealed route a short link is neither made nor opened, and the full link stays the one.
 */
import { ACK_BYTES } from '../relayer/submission';
import { platformCsprng, type Csprng } from '../../../src/rng';
import { fromBase64url } from '../notes';
import {
  encodeLinkDelete, encodeLinkPut, linkIdHex, linkOutcomeOf, openShortLink, sealShortLink, shortLinkPayload, shortLinkUrl,
  LINK_GET_METHOD, LINK_PATH, SHORT_LINK_BLOB_BYTES,
  type LinkOutcome, type ShortLinkKind,
} from '../shortLink';
import { routeKeyConfig, sealedCall, type OhttpRoute } from './ohttp';
import type { JsonRpcReader } from './ohttpRead';
import type { FixedForTest } from '../../../src/ohttp/index';
import type { FetchLike } from './http';

export type LinkPoster = (body: Uint8Array) => Promise<LinkOutcome>;
/** the blob stored under s's id (or same-size filler), or null when the route could not answer */
export type LinkReader = (s: Uint8Array) => Promise<Uint8Array | null>;

/**
 * Puts and deletes sealed to the gateway, posted to the relay (its fetch carries the proof of work: transport/pow.ts).
 * `onGeneration` (F10) gets the store generation the acknowledgment carries after its outcome byte.
 */
export function sealedLinkPoster(r: OhttpRoute, fetchFn: FetchLike, fixed?: FixedForTest, o: { onGeneration?: (g: string) => void } = {}): LinkPoster {
  const cfg = routeKeyConfig(r);
  return async (body) => {
    const ack = await sealedCall(r, cfg, fetchFn, 'POST', body, LINK_PATH, fixed);
    if (ack.length !== ACK_BYTES) return 'refused';
    const g = ack.subarray(1, 17);
    if (o.onGeneration && g.some((x) => x !== 0)) o.onGeneration(Array.from(g, (x) => x.toString(16).padStart(2, '0')).join(''));
    return linkOutcomeOf(ack[0]);
  };
}

/** a read through a sealed reader (never a plain one: the site would see the id beside the address) */
export function sealedLinkReader(reader: JsonRpcReader): LinkReader {
  return async (s) => {
    const r = await reader(JSON.stringify({ jsonrpc: '2.0', id: 1, method: LINK_GET_METHOD, params: [linkIdHex(s)] }));
    if (r.status !== 200) return null;
    let j: { result?: unknown };
    try { j = JSON.parse(r.body) as typeof j; } catch { return null; }
    if (typeof j.result !== 'string' || !/^[A-Za-z0-9_-]+$/.test(j.result)) return null;
    const blob = fromBase64url(j.result);
    return blob.length === SHORT_LINK_BLOB_BYTES ? blob : null;
  };
}

export type OpenedShortLink = { payload: string } | { error: 'gone' | 'unreachable' };

export interface ShortLinkClient {
  /** the short URL of s on this client's origin (nothing is sent) */
  url(s: Uint8Array): string;
  /** the short URL of a long link's text, or null (no sealed route, a refusal, a network failure): show the full one */
  share(o: { kind: ShortLinkKind; text: string; secrets: { s: Uint8Array; owner: Uint8Array; r: Uint8Array } }): Promise<string | null>;
  /** share, with the worker's answer ('error': no sealed route, or no answer) */
  put(o: { kind: ShortLinkKind; text: string; secrets: { s: Uint8Array; owner: Uint8Array; r: Uint8Array } }): Promise<{ url: string | null; outcome: LinkOutcome | 'error' }>;
  /** the long link's text a short link holds ('gone': missing, expired, tampered or not ours; 'unreachable': no answer) */
  open(s: Uint8Array): Promise<OpenedShortLink>;
  /** the owner removes a link (its secrets from the wallet, as for share) */
  remove(secrets: { s: Uint8Array; owner: Uint8Array }): Promise<LinkOutcome>;
}

export function shortLinkClient(o: { origin: string; post: LinkPoster | null; read: LinkReader | null; rng?: Csprng }): ShortLinkClient {
  const rng = o.rng ?? platformCsprng;
  return {
    url: (s) => shortLinkUrl(o.origin, s),
    async share(x) {
      return (await this.put(x)).url;
    },
    async put({ kind, text, secrets }) {
      if (!o.post) return { url: null, outcome: 'error' };
      try {
        const blob = sealShortLink(secrets.s, shortLinkPayload(kind, text), rng, secrets.r);
        const out = await o.post(encodeLinkPut({ s: secrets.s, owner: secrets.owner, blob }));
        return { url: out === 'stored' || out === 'renewed' ? shortLinkUrl(o.origin, secrets.s) : null, outcome: out };
      } catch {
        return { url: null, outcome: 'error' };
      }
    },
    async open(s) {
      if (!o.read) return { error: 'unreachable' };
      let blob: Uint8Array | null;
      try { blob = await o.read(s); } catch { blob = null; }
      if (!blob) return { error: 'unreachable' };
      const payload = openShortLink(s, blob);
      return payload === null ? { error: 'gone' } : { payload };
    },
    async remove(secrets) {
      if (!o.post) return 'refused';
      return o.post(encodeLinkDelete(secrets));
    },
  };
}
