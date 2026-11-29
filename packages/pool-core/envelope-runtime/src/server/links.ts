/**
 * Short links on the worker (shortLink.ts, founder 2026-10-16). The worker keeps, per 16-byte id, a sealed blob it
 * cannot open (it never receives s nor the key), the link's expiry and the SHA-256 tag of its owner token: one file per
 * id on the Railway volume (FileStore), all with one lifetime whatever they hold. A blob is write-once: only the owner token renews, replaces or deletes it, so
 * no holder of a shared link can overwrite it with another address. A read answers SHORT_LINK_BLOB_BYTES whatever the
 * outcome: the blob when it is there, random bytes of the same size when it is missing or expired. Bounds: a global
 * count of live links, a global count of writes per hour (no client address anywhere), and the proof of work of the
 * sealed POST route in front (server/node.ts). Nothing here logs an id.
 */
import { eqBytes, fromHex, readU64le, toHex, u64le, concat } from '../../../src/felt';
import { platformCsprng, randomBytes, type Csprng } from '../../../src/rng';
import type { KeyValueStore } from '../vault';
import { ACK_BYTES, ACK_DELAY_MS } from '../relayer/submission';
import {
  decodeLinkBody, linkOutcomeCode, ownerTag, SHORT_LINK_BLOB_BYTES, SHORT_LINK_TTL_SECONDS, type LinkOutcome,
} from '../shortLink';
import type { HttpReply } from './handlers';

const RECORD_VERSION = 1;
/** version | expiry u64le (unix seconds) | owner tag | blob */
export const LINK_RECORD_BYTES = 1 + 8 + 32 + SHORT_LINK_BLOB_BYTES;
const ID_HEX = /^[0-9a-f]{32}$/;
/** the store generation's key: not an id, so load() and the sweep never take it for a link */
const GENERATION_KEY = 'generation';

export interface LinkStoreConfig {
  store: KeyValueStore;
  /** live links at most (default 50,000: about 107 MB on the volume) */
  maxLinks?: number;
  /** puts and deletes per hour, all callers together (default 2,000) */
  writesPerHour?: number;
  /** the one lifetime of every link from its owner's last put (SHORT_LINK_TTL_SECONDS by default; tests shorten it) */
  ttlSeconds?: number;
  now?: () => number;
  rng?: Csprng;
}

export interface LinkStore {
  /** reads the volume's records into the in-memory index (id and expiry only); drops the expired ones */
  load(): Promise<number>;
  /** one decoded put or delete (server/handlers.ts handleLinkPost) */
  apply(body: Uint8Array): Promise<LinkOutcome>;
  /** always SHORT_LINK_BLOB_BYTES */
  get(idHex: string): Promise<Uint8Array>;
  /** removes the expired links; returns how many */
  sweep(): Promise<number>;
  size(): number;
  /**
   * F10: the store generation, 32 hex characters drawn when the store is first loaded and kept beside the links: the
   * same for every client, new only when the store is lost or made again (an empty links directory). null before
   * load().
   */
  generation(): string | null;
}

export function createLinkStore(c: LinkStoreConfig): LinkStore {
  const now = c.now ?? Date.now;
  const rng = c.rng ?? platformCsprng;
  const maxLinks = c.maxLinks ?? 50_000;
  const writesPerHour = c.writesPerHour ?? 2_000;
  const ttl = c.ttlSeconds ?? SHORT_LINK_TTL_SECONDS;
  const index = new Map<string, number>();
  let gen: string | null = null;
  let hour = -1;
  let writes = 0;
  const secs = () => Math.floor(now() / 1000);

  async function record(idHex: string): Promise<{ expiry: number; tag: Uint8Array; blob: Uint8Array } | null> {
    const r = await c.store.get(idHex);
    if (!r || r.length !== LINK_RECORD_BYTES || r[0] !== RECORD_VERSION) return null;
    return { expiry: Number(readU64le(r, 1)), tag: r.slice(9, 41), blob: r.slice(41) };
  }
  async function drop(idHex: string) {
    index.delete(idHex);
    await c.store.delete(idHex);
  }
  async function sweep() {
    let n = 0;
    for (const [k, e] of [...index]) if (e <= secs()) { await drop(k); n += 1; }
    return n;
  }

  return {
    async load() {
      const g = await c.store.get(GENERATION_KEY);
      gen = g && g.length === 16 ? toHex(g) : null;
      if (!gen) {
        const fresh = randomBytes(rng, 16);
        await c.store.put(GENERATION_KEY, fresh);
        gen = toHex(fresh);
      }
      for (const k of await c.store.keys()) {
        if (!ID_HEX.test(k)) continue;
        const r = await record(k);
        if (!r || r.expiry <= secs()) await drop(k);
        else index.set(k, r.expiry);
      }
      return index.size;
    },
    async apply(raw) {
      const b = decodeLinkBody(raw);
      if (!b) return 'refused';
      const h = Math.floor(now() / 3_600_000);
      if (h !== hour) { hour = h; writes = 0; }
      if (writes >= writesPerHour) return 'busy';
      writes += 1;
      const idHex = toHex(b.id);
      const live = (index.get(idHex) ?? 0) > secs();
      const held = live ? await record(idHex) : null;
      const mine = !!held && eqBytes(held.tag, ownerTag(b.owner));
      if (b.op === 'delete') {
        if (!held) return 'missing';
        if (!mine) return 'taken';
        await drop(idHex);
        return 'deleted';
      }
      if (held && !mine) return 'taken';
      if (!held && index.size >= maxLinks) {
        await sweep();
        if (index.size >= maxLinks) return 'full';
      }
      const expiry = secs() + ttl;
      await c.store.put(idHex, concat(Uint8Array.of(RECORD_VERSION), u64le(BigInt(expiry)), ownerTag(b.owner), b.blob));
      index.set(idHex, expiry);
      return held ? 'renewed' : 'stored';
    },
    async get(idHex) {
      const expiry = ID_HEX.test(idHex) ? index.get(idHex) : undefined;
      if (expiry !== undefined && expiry > secs()) {
        const r = await record(idHex);
        if (r) return r.blob;
      } else if (expiry !== undefined) {
        await drop(idHex);
      }
      return randomBytes(rng, SHORT_LINK_BLOB_BYTES);
    },
    sweep,
    size: () => index.size,
    generation: () => gen,
  };
}

/** A put or a delete through the sealed POST route: the size of a submission's acknowledgment, after the same delay. */
export async function handleLinkPost(links: LinkStore, req: { method: string; body?: Uint8Array }, delayMs = ACK_DELAY_MS): Promise<HttpReply> {
  if (req.method !== 'POST') return { status: 405, body: JSON.stringify({ error: 'method' }), contentType: 'application/json' };
  const t0 = Date.now();
  let outcome: LinkOutcome;
  try {
    outcome = await links.apply(req.body ?? new Uint8Array(0));
  } catch {
    outcome = 'busy'; // a failed write on the volume: the wallet keeps the full link
  }
  const wait = delayMs - (Date.now() - t0);
  if (wait > 0) await new Promise<void>((r) => setTimeout(r, wait));
  const ack = new Uint8Array(ACK_BYTES);
  ack[0] = linkOutcomeCode(outcome);
  // F10: the store generation in the bytes after the outcome (the same 64 bytes as before), so a put tells its wallet
  // which store now holds its link
  const g = links.generation();
  if (g) ack.set(fromHex(g), 1);
  return { status: 200, body: ack, contentType: 'application/octet-stream' };
}
