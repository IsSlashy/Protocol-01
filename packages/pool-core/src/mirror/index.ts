/**
 * Our mirror (SD 9 "Sync", Node only): fixed windows, one per completed epoch,
 * the same bytes for every wallet, padded to one fixed size so the response
 * size never varies with what the window holds; no per-address, per-leaf,
 * per-commitment, per-nullifier or per-tag query exists. Landings reach the
 * wallet through one continuous program-logs stream, the same for every wallet.
 */
import { concat, u32le } from '../felt';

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

/** WP10c: a completed window never changes; a worker keeps the ones it built on its volume, so a restart does not
 * rebuild them from the chain (the Railway worker's first catch-up took tens of minutes) */
export interface WindowStore { get(k: string): Promise<Uint8Array | undefined>; put(k: string, v: Uint8Array): Promise<void> }

export function createMirror(src: EpochSource, store?: WindowStore): Mirror {
  const cache = new Map<string, Uint8Array>();
  // WP10c: a window being built is shared by every request for it (fifty wallets syncing at once built it fifty times)
  const building = new Map<string, Promise<Uint8Array>>();
  // with a store, memory keeps the newest 64 windows only (all of them, about 262 KB each, outgrew a 256 MB worker)
  const remember = (k: string, w: Uint8Array) => {
    cache.set(k, w);
    if (store && cache.size > 64) cache.delete(cache.keys().next().value as string);
  };
  return {
    lastCompletedEpoch: () => src.lastCompletedEpoch(),
    async window(e) {
      const k = e.toString();
      const hit = cache.get(k);
      if (hit) return hit;
      const inFlight = building.get(k);
      if (inFlight) return inFlight;
      const p = (async () => {
        const kept = store ? await store.get(`win:${k}`).catch(() => undefined) : undefined;
        if (kept && kept.length > 0 && kept.length % WINDOW_BYTES === 0) { remember(k, kept); return kept; }
        if (e > (await src.lastCompletedEpoch())) throw new Error('epoch not completed');
        const w = encodeWindow(e, await src.events(e));
        remember(k, w);
        if (store) await store.put(`win:${k}`, w).catch(() => {});
        return w;
      })();
      building.set(k, p);
      try { return await p; } finally { building.delete(k); }
    },
  };
}
