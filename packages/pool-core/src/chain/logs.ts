/**
 * Pool program logs (sol_log_data, one field, 7-byte tag; COORD wp8-interface v2).
 * Landings are learned from one continuous subscription to the program's logs,
 * matched locally (SD 9 "Sync"): no per-note or per-address query.
 */
import { readU64le } from '../felt';
import { ZK_SHIELDED } from './ix';
import { poolDataFields } from './poolLogFrames';

export type PoolLog =
  | { kind: 'deposit'; seq: bigint; door: bigint; x: Uint8Array; leaf: Uint8Array; tree: number; idx: number; migrated?: boolean }
  | {
      kind: 'vjs'; g: number; nf1: Uint8Array; nf2: Uint8Array; cm1: Uint8Array; cm2: Uint8Array; outTree: number;
      idx1: number; idx2: number; seq1: bigint; seq2: bigint; recordsHash: Uint8Array; nfNextIndexBefore: bigint;
    }
  | { kind: 'flush'; g: number; leafCount: bigint; root: Uint8Array }
  | { kind: 'checkpoint'; number: bigint; tree: number; count: number; slot: bigint; unixTs: bigint; root: Uint8Array };

const tagOf = (b: Uint8Array) => String.fromCharCode(...b.subarray(0, 7));
const u32 = (b: Uint8Array, o: number) => new DataView(b.buffer, b.byteOffset).getUint32(o, true);

export function parsePoolLog(b: Uint8Array): PoolLog | null {
  if (b.length < 7) return null;
  const t = tagOf(b);
  const d = (o: number) => b.slice(o, o + 32);
  switch (t) {
    case 'P1V2DEP':
      if (b.length !== 7 + 8 + 8 + 32 + 32 + 4 + 4) return null;
      return { kind: 'deposit', seq: readU64le(b, 7), door: readU64le(b, 15), x: d(23), leaf: d(55), tree: u32(b, 87), idx: u32(b, 91) };
    case 'P1V2MIG': // migrate_v1 and sweep_migrate: "P1V2MIG" seq value X L tree idx, the deposit layout
      if (b.length !== 7 + 8 + 8 + 32 + 32 + 4 + 4) return null;
      return { kind: 'deposit', seq: readU64le(b, 7), door: readU64le(b, 15), x: d(23), leaf: d(55), tree: u32(b, 87), idx: u32(b, 91), migrated: true };
    case 'P1V2VJS':
      if (b.length !== 7 + 4 + 4 * 32 + 4 + 4 + 4 + 8 + 8 + 32 + 8) return null;
      return {
        kind: 'vjs', g: u32(b, 7), nf1: d(11), nf2: d(43), cm1: d(75), cm2: d(107), outTree: u32(b, 139), idx1: u32(b, 143), idx2: u32(b, 147),
        seq1: readU64le(b, 151), seq2: readU64le(b, 159), recordsHash: d(167), nfNextIndexBefore: readU64le(b, 199),
      };
    case 'P1V2FLB':
      if (b.length !== 7 + 4 + 8 + 32) return null;
      return { kind: 'flush', g: u32(b, 7), leafCount: readU64le(b, 11), root: d(19) };
    case 'P1V2CKP':
      if (b.length !== 7 + 8 + 4 + 4 + 8 + 8 + 32) return null;
      return {
        kind: 'checkpoint', number: readU64le(b, 7), tree: u32(b, 15), count: u32(b, 19), slot: readU64le(b, 23),
        unixTs: new DataView(b.buffer, b.byteOffset).getBigInt64(31, true), root: d(39),
      };
    default:
      return null;
  }
}

/**
 * The pool events of a transaction's log messages: only the "Program data:" lines the pool program itself wrote
 * (poolLogFrames.ts, audit 2026-12-04 W-2), never a line another program of the same transaction printed.
 */
export function poolLogsOf(logMessages: readonly string[], program: string = ZK_SHIELDED.toBase58()): PoolLog[] {
  const out: PoolLog[] = [];
  for (const field of poolDataFields(logMessages, program)) {
    const parsed = parsePoolLog(field);
    if (parsed) out.push(parsed);
  }
  return out;
}
