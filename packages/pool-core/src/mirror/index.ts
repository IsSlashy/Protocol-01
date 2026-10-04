/**
 * Our mirror (SD 9 "Sync", Node only): fixed windows, one per completed epoch,
 * the same bytes for every wallet, padded to one fixed size so the response
 * size never varies with what the window holds; no per-address, per-leaf,
 * per-commitment, per-nullifier or per-tag query exists. Landings reach the
 * wallet through one continuous program-logs stream, the same for every wallet.
 */
import { concat, u32le } from '../felt.js';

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

export function encodeWindow(e: bigint, events: Uint8Array[]): Uint8Array {
  const parts: Uint8Array[] = [u32le(events.length)];
  for (const ev of events) parts.push(u32le(ev.length), ev);
  const body = concat(...parts);
  if (body.length + 8 > WINDOW_BYTES) throw new Error(`epoch ${e}: window over ${WINDOW_BYTES} bytes`);
  const out = new Uint8Array(WINDOW_BYTES);
  out.set(new Uint8Array(new BigUint64Array([e]).buffer), 0);
  out.set(body, 8);
  return out;
}

export function decodeWindow(b: Uint8Array): { epoch: bigint; events: Uint8Array[] } {
  if (b.length !== WINDOW_BYTES) throw new Error('window size');
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const epoch = dv.getBigUint64(0, true);
  const n = dv.getUint32(8, true);
  const events: Uint8Array[] = [];
  let o = 12;
  for (let i = 0; i < n; i++) {
    const len = dv.getUint32(o, true);
    events.push(b.slice(o + 4, o + 4 + len));
    o += 4 + len;
  }
  return { epoch, events };
}

export function createMirror(src: EpochSource): Mirror {
  const cache = new Map<string, Uint8Array>();
  return {
    lastCompletedEpoch: () => src.lastCompletedEpoch(),
    async window(e) {
      const k = e.toString();
      const hit = cache.get(k);
      if (hit) return hit;
      if (e > (await src.lastCompletedEpoch())) throw new Error('epoch not completed');
      const w = encodeWindow(e, await src.events(e));
      cache.set(k, w);
      return w;
    },
  };
}
