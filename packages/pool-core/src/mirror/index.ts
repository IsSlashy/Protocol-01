/**
 * Our mirror (SD 9 "Sync", Node only): fixed windows, one per completed epoch,
 * the same bytes for every wallet, padded to one fixed size so the response
 * size never varies with what the window holds; no per-address, per-leaf,
 * per-commitment, per-nullifier or per-tag query exists. Landings reach the
 * wallet through one continuous program-logs stream, the same for every wallet.
 * rangeblocks-2026-10-17: aligned ranges of completed windows (below) carry the windows without their padding (founder
 * pick of 2026-10-14: the padding hides nothing once the edge compresses, and the ranges are the same for every wallet).
 */
import { concat, u32le, u64le } from '../felt';

/** [E] window size: one completed epoch's pool events, padded */
export const WINDOW_BYTES = 1 << 18;

export interface EpochSource {
  /** the last completed epoch (an epoch whose last slot is finalized) */
  lastCompletedEpoch(): Promise<bigint>;
  /** the raw pool log events of epoch e, in landing order (each a sol_log_data field) */
  events(e: bigint): Promise<Uint8Array[]>;
}

export interface Mirror {
  /** the window of a completed epoch; refuses an epoch not yet completed */
  window(e: bigint): Promise<Uint8Array>;
  lastCompletedEpoch(): Promise<bigint>;
  /** the range of `count` windows from `from` (encodeRange); refuses a range not aligned or not yet completed */
  range?(from: bigint, count: bigint): Promise<Uint8Array>;
}

/**
 * The window of epoch e: one or more fixed-size pages (WINDOW_BYTES each), every page a complete old-format window of
 * the same epoch holding the next events in order. One page is exactly the old window. WP10c (live epoch 617): a
 * busy epoch overflowed the single page and the mirror refused it for every wallet.
 */
export function encodeWindow(e: bigint, events: Uint8Array[]): Uint8Array {
  const pages: Uint8Array[][] = [[]];
  let used = 12; // epoch u64 + count u32
  for (const ev of events) {
    if (12 + 4 + ev.length > WINDOW_BYTES) throw new Error(`epoch ${e}: one event of ${ev.length} bytes exceeds a page`);
    if (used + 4 + ev.length > WINDOW_BYTES) { pages.push([]); used = 12; }
    pages[pages.length - 1].push(ev);
    used += 4 + ev.length;
  }
  const out = new Uint8Array(WINDOW_BYTES * pages.length);
  pages.forEach((evs, k) => {
    const parts: Uint8Array[] = [u32le(evs.length)];
    for (const ev of evs) parts.push(u32le(ev.length), ev);
    const body = concat(...parts);
    out.set(new Uint8Array(new BigUint64Array([e]).buffer), k * WINDOW_BYTES);
    out.set(body, k * WINDOW_BYTES + 8);
  });
  return out;
}

export function decodeWindow(b: Uint8Array): { epoch: bigint; events: Uint8Array[] } {
  if (b.length === 0 || b.length % WINDOW_BYTES !== 0) throw new Error('window size');
  let epoch: bigint | null = null;
  const events: Uint8Array[] = [];
  for (let k = 0; k < b.length / WINDOW_BYTES; k++) {
    const p = decodePage(b.subarray(k * WINDOW_BYTES, (k + 1) * WINDOW_BYTES));
    if (epoch !== null && p.epoch !== epoch) throw new Error('window pages of different epochs');
    epoch = p.epoch;
    events.push(...p.events);
  }
  return { epoch: epoch!, events };
}

function decodePage(b: Uint8Array): { epoch: bigint; events: Uint8Array[] } {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const epoch = dv.getBigUint64(0, true);
  const n = dv.getUint32(8, true);
  const events: Uint8Array[] = [];
  let o = 12;
  for (let i = 0; i < n; i++) {
    const len = dv.getUint32(o, true);
    if (o + 4 + len > b.length) throw new Error('window page truncated');
    events.push(b.slice(o + 4, o + 4 + len));
    o += 4 + len;
  }
  return { epoch, events };
}

/**
 * A window as the device keeps it (tor-2026-10-14, founder pick H): its length, then each 262,144 B page without its
 * trailing zero bytes. The network window is unchanged; `expandWindow` gives back exactly its bytes.
 */
export function compactWindow(b: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [u32le(b.length)];
  for (let at = 0; at < b.length; at += WINDOW_BYTES) {
    const page = b.subarray(at, Math.min(at + WINDOW_BYTES, b.length));
    let n = page.length;
    while (n > 0 && page[n - 1] === 0) n--;
    parts.push(u32le(n), page.subarray(0, n));
  }
  return concat(...parts);
}

export function expandWindow(c: Uint8Array): Uint8Array {
  const dv = new DataView(c.buffer, c.byteOffset, c.byteLength);
  const out = new Uint8Array(dv.getUint32(0, true));
  let at = 4;
  for (let page = 0; page < out.length; page += WINDOW_BYTES) {
    const n = dv.getUint32(at, true);
    if (n > Math.min(WINDOW_BYTES, out.length - page) || at + 4 + n > c.length) throw new Error('kept window truncated');
    out.set(c.subarray(at + 4, at + 4 + n), page);
    at += 4 + n;
  }
  if (at !== c.length) throw new Error('kept window too long');
  return out;
}

/**
 * rangeblocks-2026-10-17 (syncstudy option A, founder picks of 2026-10-14): aligned ranges of completed windows, 256
 * epochs, then 16, so a cold sync is a few dozen GETs instead of one per epoch. Every wallet asks the same aligned
 * ranges for the same history; a range is complete or never served, and never changes. A range carries each window in
 * the device's compact form (no padding inside a range); the wallet rebuilds each window exactly and its core applies
 * it like a single window (sync.ts apply, then the check against the chain). The single window stays as it is.
 */
export const RANGE_SIZES: readonly bigint[] = [256n, 16n];
/** under Vercel's 4.5 MB function response limit; a larger range is refused (413) and the wallet asks smaller ones */
export const RANGE_MAX_BYTES = 4_000_000;
/** a window of more pages is refused inside a range (a forged length must not make the wallet allocate gigabytes) */
export const RANGE_MAX_PAGES = 64;
const RANGE_MAGIC = new TextEncoder().encode('P1V2RNG1');
const U64_MAX = (1n << 64n) - 1n;

/** the canonical query value of a range: '<first epoch>-<last epoch>' */
export const rangeQuery = (from: bigint, count: bigint): string => `${from}-${from + count - 1n}`;

/** a range query value: aligned, one of RANGE_SIZES, decimal without leading zeros, inside u64; else null */
export function parseRange(q: string): { from: bigint; count: bigint } | null {
  const m = /^(0|[1-9]\d{0,19})-(0|[1-9]\d{0,19})$/.exec(q);
  if (!m) return null;
  const from = BigInt(m[1]);
  const to = BigInt(m[2]);
  const count = to - from + 1n;
  if (to > U64_MAX || !RANGE_SIZES.includes(count) || from % count !== 0n) return null;
  return { from, count };
}

/** magic, first epoch u64, count u32, then per window its length u32 and its compact bytes (compactWindow) */
export function encodeRange(from: bigint, compact: Uint8Array[]): Uint8Array {
  const parts: Uint8Array[] = [RANGE_MAGIC, u64le(from), u32le(compact.length)];
  for (const c of compact) parts.push(u32le(c.length), c);
  return concat(...parts);
}

/**
 * The compact windows of a range, each checked for what the core would refuse in it (its size, its pages, each page's
 * epoch and event lengths, like decodeWindow), before any of them is applied: a forged, truncated, reordered or
 * partial range throws, and the wallet reads those epochs as single windows.
 */
export function decodeRange(b: Uint8Array, from: bigint, count: bigint): Uint8Array[] {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length < 20 || RANGE_MAGIC.some((x, i) => b[i] !== x)) throw new Error('range: not a range');
  if (dv.getBigUint64(8, true) !== from || BigInt(dv.getUint32(16, true)) !== count) throw new Error('range: another range');
  const out: Uint8Array[] = [];
  let at = 20;
  for (let i = 0n; i < count; i++) {
    if (at + 4 > b.length) throw new Error('range truncated');
    const n = dv.getUint32(at, true);
    if (at + 4 + n > b.length) throw new Error('range truncated');
    const c = b.slice(at + 4, at + 4 + n);
    checkCompact(c, from + i);
    out.push(c);
    at += 4 + n;
  }
  if (at !== b.length) throw new Error('range too long');
  return out;
}

/**
 * D74 (2026-11-30): a stored compact window (`cwin:<e>`) reads as the window of epoch e: the same structural check a
 * range applies to each of its windows (checkCompact), without expanding it. heldWindows uses it at a restart.
 */
export function isCompactWindowOf(c: Uint8Array, e: bigint): boolean {
  try { checkCompact(c, e); return true; } catch { return false; }
}

/** a compact window of epoch e that expands to a window decodeWindow takes (its trimmed zeros read as zeros) */
function checkCompact(c: Uint8Array, e: bigint): void {
  if (c.length < 4) throw new Error('range: window truncated');
  const dv = new DataView(c.buffer, c.byteOffset, c.byteLength);
  const total = dv.getUint32(0, true);
  if (total === 0 || total % WINDOW_BYTES !== 0 || total / WINDOW_BYTES > RANGE_MAX_PAGES) throw new Error('range: window size');
  let at = 4;
  for (let page = 0; page < total; page += WINDOW_BYTES) {
    if (at + 4 > c.length) throw new Error('range: window truncated');
    const n = dv.getUint32(at, true);
    if (n > WINDOW_BYTES || at + 4 + n > c.length) throw new Error('range: window truncated');
    const p = c.subarray(at + 4, at + 4 + n);
    const byte = (o: number) => (o < p.length ? p[o] : 0);
    const u32 = (o: number) => (byte(o) | (byte(o + 1) << 8) | (byte(o + 2) << 16) | (byte(o + 3) << 24)) >>> 0;
    if (BigInt(u32(0)) + (BigInt(u32(4)) << 32n) !== e) throw new Error('range: window of another epoch');
    const events = u32(8);
    let o = 12;
    for (let k = 0; k < events; k++) {
      if (o + 4 > WINDOW_BYTES) throw new Error('range: window page truncated');
      o += 4 + u32(o);
      if (o > WINDOW_BYTES) throw new Error('range: window page truncated');
    }
    at += 4 + n;
  }
  if (at !== c.length) throw new Error('range: window too long');
}

/** the range from a mirror that builds none itself: its windows, read one by one */
export async function mirrorRange(m: Mirror, from: bigint, count: bigint): Promise<Uint8Array> {
  if (m.range) return m.range(from, count);
  if (!RANGE_SIZES.includes(count) || from % count !== 0n) throw new Error('range not aligned');
  if (from + count - 1n > (await m.lastCompletedEpoch())) throw new Error('epoch not completed');
  const ws: Uint8Array[] = [];
  for (let e = from; e < from + count; e++) ws.push(compactWindow(await m.window(e)));
  const r = encodeRange(from, ws);
  if (r.length > RANGE_MAX_BYTES) throw new Error('range too large');
  return r;
}

/** WP10c: a completed window never changes; a worker keeps the ones it built on its volume, so a restart does not
 * rebuild them from the chain (the Railway worker's first catch-up took tens of minutes) */
export interface WindowStore {
  get(k: string): Promise<Uint8Array | undefined>;
  put(k: string, v: Uint8Array): Promise<void>;
  /** D74: lets a padded window be replaced by its compact copy (FileStore and MemoryStore have it) */
  delete?(k: string): Promise<void>;
}

/**
 * D74 (founder 2026-11-30, "Purger puis corriger"): the volume keeps each window compact (compactWindow, under
 * `cwin:<e>`), not padded to 262,144 B a page under `win:<e>`: padded, 18,344 windows filled the 5 GB volume of the
 * v2 worker on 2026-11-11 (about 481 windows a day). A volume written before keeps its padded windows: they are read
 * as before, and each one read is stored compact and its padded copy removed. A stored window is used only when it is
 * whole and of its epoch; anything else is built again from the source.
 */
export const COMPACT_WINDOW_KEY = (e: bigint | string) => `cwin:${e}`;
export const PADDED_WINDOW_KEY = (e: bigint | string) => `win:${e}`;
const epochOf = (w: Uint8Array) => new DataView(w.buffer, w.byteOffset, w.byteLength).getBigUint64(0, true);
const wholeWindowOf = (w: Uint8Array | undefined, e: bigint): w is Uint8Array =>
  !!w && w.length > 0 && w.length % WINDOW_BYTES === 0 && epochOf(w) === e;

/** the window of epoch e kept on `store`, compact first, then a padded one (migrated to compact once read), else undefined */
async function keptWindow(store: WindowStore, e: bigint): Promise<Uint8Array | undefined> {
  // checked before it is expanded: a forged or torn length must not allocate gigabytes (checkCompact bounds the pages)
  const c = await store.get(COMPACT_WINDOW_KEY(e)).catch(() => undefined);
  if (c && isCompactWindowOf(c, e)) return expandWindow(c);
  const p = await store.get(PADDED_WINDOW_KEY(e)).catch(() => undefined);
  if (!wholeWindowOf(p, e)) return undefined;
  if (store.delete) {
    const moved = await store.put(COMPACT_WINDOW_KEY(e), compactWindow(p)).then(() => true, () => false);
    if (moved) await store.delete(PADDED_WINDOW_KEY(e)).catch(() => {});
  }
  return p;
}

export function createMirror(src: EpochSource, store?: WindowStore): Mirror {
  const cache = new Map<string, Uint8Array>();
  // WP10c: a window being built is shared by every request for it (fifty wallets syncing at once built it fifty times)
  const building = new Map<string, Promise<Uint8Array>>();
  // with a store, memory keeps the newest 64 windows only (all of them, about 262 KB each, outgrew a 256 MB worker)
  const remember = (k: string, w: Uint8Array) => {
    cache.set(k, w);
    if (store && cache.size > 64) cache.delete(cache.keys().next().value as string);
  };
  // rangeblocks: the newest 8 ranges built (857 kB the largest on 2026-10-17) and the ones being built; a range reads its
  // windows from the volume without pushing the newest windows (the ones live wallets ask) out of memory
  const ranges = new Map<string, Uint8Array>();
  const rangesBuilding = new Map<string, Promise<Uint8Array>>();
  const shared = <T>(m: Map<string, Promise<T>>, k: string, f: () => Promise<T>): Promise<T> => {
    const inFlight = m.get(k);
    if (inFlight) return inFlight;
    const p = f();
    m.set(k, p);
    p.then(() => m.delete(k), () => m.delete(k));
    return p;
  };
  const windowOf = (e: bigint, keep: boolean): Promise<Uint8Array> => {
    const k = e.toString();
    const hit = cache.get(k);
    if (hit) return Promise.resolve(hit);
    return shared(building, k, async () => {
      const kept = store ? await keptWindow(store, e) : undefined;
      if (kept) {
        if (keep) remember(k, kept);
        return kept;
      }
      if (e > (await src.lastCompletedEpoch())) throw new Error('epoch not completed');
      const w = encodeWindow(e, await src.events(e));
      if (keep || !store) remember(k, w);
      if (store) {
        // D74: a padded copy left here was not whole (keptWindow refused it): the compact one replaces it
        const stored = await store.put(COMPACT_WINDOW_KEY(k), compactWindow(w)).then(() => true, () => false);
        if (stored && store.delete) await store.delete(PADDED_WINDOW_KEY(k)).catch(() => {});
      }
      return w;
    });
  };
  return {
    lastCompletedEpoch: () => src.lastCompletedEpoch(),
    window: (e) => windowOf(e, true),
    range(from, count) {
      if (!RANGE_SIZES.includes(count) || from % count !== 0n) return Promise.reject(new Error('range not aligned'));
      const k = `${count}:${from}`;
      const hit = ranges.get(k);
      if (hit) return Promise.resolve(hit);
      return shared(rangesBuilding, k, async () => {
        // a range kept on the volume is served as kept, once it reads as the range asked
        let r = store ? await store.get(`rng:${k}`).catch(() => undefined) : undefined;
        try {
          if (r) decodeRange(r, from, count);
        } catch {
          r = undefined;
        }
        if (!r) {
          if (from + count - 1n > (await src.lastCompletedEpoch())) throw new Error('epoch not completed');
          const ws: Uint8Array[] = [];
          for (let e = from; e < from + count; e++) ws.push(compactWindow(await windowOf(e, false)));
          r = encodeRange(from, ws);
          if (r.length > RANGE_MAX_BYTES) throw new Error('range too large');
          if (store) await store.put(`rng:${k}`, r).catch(() => {});
        }
        ranges.set(k, r);
        if (ranges.size > 8) ranges.delete(ranges.keys().next().value as string);
        return r;
      });
    },
  };
}
