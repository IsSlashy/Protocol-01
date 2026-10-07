/**
 * The wallet's PoolChain over an RPC connection: global reads only (the v2
 * config, the clock, the accumulator) and one continuous subscription to the
 * pool program's logs, the same for every wallet (SD 8 lever 3). Browser-safe.
 */
import { PublicKey, type Connection } from '@solana/web3.js';
import { readU64le } from '../felt';
import { pdas, ZK_SHIELDED } from './ix';
import type { PoolParams } from '../constants';
import type { PoolChain } from '../wallet/types';

export const SLOT_MS = 400;

export function paramsFromConfig(b: Uint8Array): PoolParams {
  if (String.fromCharCode(...b.subarray(0, 7)) !== 'P1V2CFG') throw new Error('not a v2 config');
  const P = (i: number) => readU64le(b, 48 + 8 * i);
  const nDoors = Number(P(21));
  const doors = Array.from({ length: nDoors }, (_, k) => P(22 + k));
  const epochSlots = Number(P(11));
  return {
    a: P(0), F: P(1), C_note: P(2), V_min: P(3), V_exit: P(4), doors, epochSlots, windowSlots: Number(P(12)), slotMs: SLOT_MS,
    // a fresh note is spendable once the next checkpoint names it: at most one epoch (founder: 5 minutes)
    maturitySeconds: Math.max(Number(P(8)), Math.ceil((epochSlots * SLOT_MS) / 1000)),
    era: readU64le(b, 8), g: readU64le(b, 664),
    depositFeeBps: b.length >= 912 ? readU64le(b, 904) : 0n,
    claimsOn: P(20) === 1n,
  };
}

export function connectionPoolChain(conn: Connection, era: bigint): PoolChain {
  return {
    async params() {
      const a = await conn.getAccountInfo(pdas.config(era), 'confirmed');
      if (!a) throw new Error('v2 config missing');
      return paramsFromConfig(new Uint8Array(a.data));
    },
    async clock() {
      const slot = await conn.getSlot('confirmed');
      return { slot: BigInt(slot), unixTs: Math.floor(Date.now() / 1000) };
    },
    async accumulator() {
      const a = await conn.getAccountInfo(pdas.acc(era), 'finalized');
      if (!a) throw new Error('v2 accumulator missing');
      const b = new Uint8Array(a.data);
      return { acc: b.slice(16, 48), index: readU64le(b, 48) };
    },
    async checkpointRow(n) {
      const c = await conn.getAccountInfo(pdas.config(era), 'finalized');
      if (!c) throw new Error('v2 config missing');
      const t = await conn.getAccountInfo(new PublicKey(new Uint8Array(c.data).slice(792, 824)), 'finalized');
      if (!t) throw new Error('checkpoint table missing');
      const b = new Uint8Array(t.data);
      const rows = readU64le(b, 16);
      if (rows === 0n || n === 0n) return null;
      const o = 32 + 64 * Number((n - 1n) % rows);
      if (readU64le(b, o + 24) !== n) return null; // overwritten by a later checkpoint
      const dv = new DataView(b.buffer, b.byteOffset);
      return { tree: dv.getUint32(o, true), count: dv.getUint32(o + 4, true), root: b.slice(o + 32, o + 64) };
    },
    onLogs(cb) {
      const id = conn.onLogs(ZK_SHIELDED, (l) => {
        if (l.err) return;
        const out: Uint8Array[] = [];
        for (const line of l.logs) {
          const m = /^Program data: (.+)$/.exec(line);
          if (m) for (const f of m[1].split(' ')) out.push(Uint8Array.from(atob(f), (c) => c.charCodeAt(0)));
        }
        if (out.length) cb(out);
      }, 'confirmed');
      return () => { void conn.removeOnLogsListener(id); };
    },
  };
}

export { PublicKey };
