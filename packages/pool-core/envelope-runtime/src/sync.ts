/**
 * Bulk sync (SD 9 "Sync"): the wallet pulls the same fixed windows as every
 * other wallet (one per completed epoch), verifies them against the pool
 * accumulator, keeps local trees and builds its Merkle witnesses locally. No
 * per-note, per-address, per-nullifier or per-tag query exists here.
 *
 * A window holds, per pool transaction, one mirror meta event (P1V2TXM, built
 * by the mirror from the public transaction: slot, block time, fee payer, exit
 * recipient and v_out, and for a VJS its two records) followed by the
 * transaction's pool log events.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { concat, readU64le, toHex, u32le, u64le } from '../../src/felt';
import { LocalTree, type NoteHashes } from './hashes';
import { parsePoolLog, type PoolLog } from '../../src/chain/logs';
import { decodeWindow } from '../../src/mirror/index';
import { RECORD_BYTES } from './constants';

export const TXM_TAG = 'P1V2TXM';
export const TXM_BYTES = 7 + 8 + 8 + 32 + 32 + 8 + 2 * RECORD_BYTES;
/** Optional mirror record immediately preceding one authenticated, public deposit log. */
const DEPOSITOR_TAG = new TextEncoder().encode('P1V2DPR');
export interface DepositAttribution { pool: Uint8Array; signer: Uint8Array; funder: Uint8Array | null }
export function encodeDepositAttribution(a: DepositAttribution): Uint8Array {
  if (a.pool.length !== 32 || a.signer.length !== 32 || (a.funder !== null && a.funder.length !== 32)) throw new Error('Invalid deposit attribution');
  return concat(DEPOSITOR_TAG, a.pool, a.signer, a.funder ?? new Uint8Array(32));
}
function depositAttribution(b: Uint8Array): DepositAttribution | null {
  if (b.length !== 103 || !DEPOSITOR_TAG.every((v, i) => b[i] === v)) return null;
  const signer = b.slice(39, 71);
  if (!signer.some(v => v !== 0)) return null;
  const funder = b.slice(71);
  return { pool: b.slice(7, 39), signer, funder: funder.some(v => v !== 0) ? funder : null };
}
/** WP10c: the meta of a transaction without records (a deposit, a flush, a checkpoint): the same fields, no records
 * (2,688 zero bytes less per transaction, so a busy epoch takes fewer window pages) */
export const TXS_TAG = 'P1V2TXS';
export const TXS_BYTES = 7 + 8 + 8 + 32 + 32 + 8;

export interface TxMeta {
  slot: bigint;
  unixTs: number;
  /** fee payer of the transaction (base58 is the caller's business; 32 bytes here) */
  feePayer: Uint8Array;
  recipient: Uint8Array;
  vOut: bigint;
  /** the two records of a VJS (zero bytes otherwise) */
  records: [Uint8Array, Uint8Array];
}

export function encodeTxMeta(m: TxMeta): Uint8Array {
  const ts = new Uint8Array(8);
  new DataView(ts.buffer).setBigInt64(0, BigInt(m.unixTs), true);
  if (m.records.every((r) => r.every((x) => x === 0))) return concat(new TextEncoder().encode(TXS_TAG), u64le(m.slot), ts, m.feePayer, m.recipient, u64le(m.vOut));
  const out = concat(new TextEncoder().encode(TXM_TAG), u64le(m.slot), ts, m.feePayer, m.recipient, u64le(m.vOut), m.records[0], m.records[1]);
  if (out.length !== TXM_BYTES) throw new Error('tx meta size');
  return out;
}

export function decodeTxMeta(b: Uint8Array): TxMeta | null {
  const tag = b.length >= 7 ? new TextDecoder().decode(b.subarray(0, 7)) : '';
  const short = tag === TXS_TAG && b.length === TXS_BYTES;
  if (!short && (b.length !== TXM_BYTES || tag !== TXM_TAG)) return null;
  const unixTs = Number(new DataView(b.buffer, b.byteOffset).getBigInt64(15, true));
  const o = 23;
  return {
    slot: readU64le(b, 7), unixTs, feePayer: b.slice(o, o + 32), recipient: b.slice(o + 32, o + 64), vOut: readU64le(b, o + 64),
    records: short ? [new Uint8Array(RECORD_BYTES), new Uint8Array(RECORD_BYTES)] : [b.slice(o + 72, o + 72 + RECORD_BYTES), b.slice(o + 72 + RECORD_BYTES, o + 72 + 2 * RECORD_BYTES)],
  };
}

/**
 * privacy-2026-11 fix 6 (plan review P9): the meta of a deposit transaction has no exit, so the mirror puts the first
 * funder of its fee payer (the deposit wallet) in the recipient field; 32 zero bytes say unknown (a window built before,
 * or a lookup that failed). No wallet reads a deposit's recipient otherwise, so earlier wallets read these windows as
 * before. Unchecked against the chain, like the fee payer: a mirror that lies here can only merge wallets (a smaller
 * crowd, a warning more), never split them, since an unknown funder already counts its wallet apart.
 */
export function depositFunder(m: TxMeta): Uint8Array | null {
  if (m.vOut !== 0n || m.recipient.length !== 32 || m.recipient.every((b) => b === 0)) return null;
  return m.recipient;
}

/** acc' = SHA-256(acc || u64le index || u32le g || cm_1 || cm_2 || SHA-256(record_1 || record_2) || nf_1 || nf_2) */
export function accStep(acc: Uint8Array, index: bigint, l: Extract<PoolLog, { kind: 'vjs' }>): Uint8Array {
  return sha256(concat(acc, u64le(index), u32le(l.g), l.cm1, l.cm2, l.recordsHash, l.nf1, l.nf2));
}

export type SyncedEvent =
  | { kind: 'deposit'; log: Extract<PoolLog, { kind: 'deposit' }>; meta: TxMeta; depositor?: DepositAttribution }
  | { kind: 'vjs'; log: Extract<PoolLog, { kind: 'vjs' }>; meta: TxMeta }
  | { kind: 'checkpoint'; log: Extract<PoolLog, { kind: 'checkpoint' }> };

export interface MirrorClient {
  lastCompletedEpoch(): Promise<bigint>;
  window(e: bigint): Promise<Uint8Array>;
  /** rangeblocks-2026-10-17: from now on, read single windows only (a window the core refused may have come in a range) */
  dropRanges?(): void;
}

export class SyncError extends Error {
  constructor(msg: string) { super(msg); this.name = 'SyncError'; }
}

const refused = new WeakMap<object, bigint>();
/** The epoch of the window whose bytes the replica refused while applying it (the error is the replica's own), else
 * null: a read, the chain check or anything else failed (keep-windows 2026-10-15, easy.ts syncOnce). */
export function refusedWindow(e: unknown): bigint | null {
  return typeof e === 'object' && e !== null ? refused.get(e) ?? null : null;
}

/** The wallet's copy of the pool: trees, nullifiers, checkpoints, the accumulator. */
export class PoolReplica {
  /** All public deposit events in accepted windows, including migrations. Used only for display. */
  private appliedDeposits = 0;
  get depositCount(): number { return this.appliedDeposits; }
  readonly trees = new Map<number, LocalTree>();
  /** leaves by tree, by position (positions are handed out at queue time) */
  private readonly pending = new Map<number, Map<number, Uint8Array>>();
  readonly nullifiers = new Set<string>();
  readonly checkpoints: Extract<PoolLog, { kind: 'checkpoint' }>[] = [];
  readonly events: SyncedEvent[] = [];
  acc: Uint8Array = new Uint8Array(32);
  accIndex = 0n;
  nextEpoch = 0n;
  /**
   * fix/maturity-display 2026-10-15: the lowest and highest slot of each synced window that holds a slotted event (a
   * transaction meta or a checkpoint), by epoch. Each lies in its epoch's slots on the mirror's grid, so together they
   * tell where the grid lies (wallet/maturity.ts gridFirstSlot); for the wait the screens show, nothing else.
   */
  readonly windowSlots: { epoch: bigint; lo: bigint; hi: bigint }[] = [];

  constructor(private readonly h: NoteHashes) {}

  tree(g: number): LocalTree {
    let t = this.trees.get(g);
    if (!t) { t = new LocalTree(this.h); this.trees.set(g, t); }
    return t;
  }

  private place(g: number, idx: number, leaf: Uint8Array) {
    const p = this.pending.get(g) ?? new Map<number, Uint8Array>();
    p.set(idx, leaf);
    this.pending.set(g, p);
    const t = this.tree(g);
    while (p.has(t.size)) { const l = p.get(t.size)!; p.delete(t.size); t.append(l); }
  }

  /** Apply one window's bytes; returns the events it held. */
  apply(windowBytes: Uint8Array): SyncedEvent[] {
    const { epoch, events } = decodeWindow(windowBytes);
    if (epoch !== this.nextEpoch) throw new SyncError(`window ${epoch} out of order (expected ${this.nextEpoch})`);
    const out: SyncedEvent[] = [];
    let deposits = 0;
    let meta: TxMeta | null = null;
    let previousAttribution: DepositAttribution | null = null;
    const span: { lo: bigint; hi: bigint } = { lo: -1n, hi: -1n };
    const slotSeen = (x: bigint) => { if (span.lo < 0n || x < span.lo) span.lo = x; if (x > span.hi) span.hi = x; };
    for (const ev of events) {
      const depositor = previousAttribution;
      previousAttribution = depositAttribution(ev);
      if (previousAttribution) continue;
      const m = decodeTxMeta(ev);
      if (m) { meta = m; slotSeen(m.slot); continue; }
      const log = parsePoolLog(ev);
      if (!log) continue;
      if (log.kind === 'deposit') {
        if (!meta) throw new SyncError('deposit without its transaction meta');
        this.place(log.tree, log.idx, log.leaf);
        deposits++;
        out.push({ kind: 'deposit', log, meta, ...(depositor && !log.migrated ? { depositor } : {}) });
      } else if (log.kind === 'vjs') {
        if (!meta) throw new SyncError('vjs without its transaction meta');
        if (toHex(sha256(concat(meta.records[0], meta.records[1]))) !== toHex(log.recordsHash)) throw new SyncError('records do not match the landed hash');
        this.place(log.outTree, log.idx1, log.cm1);
        this.place(log.outTree, log.idx2, log.cm2);
        this.nullifiers.add(toHex(log.nf1));
        this.nullifiers.add(toHex(log.nf2));
        this.acc = accStep(this.acc, this.accIndex, log);
        this.accIndex += 1n;
        out.push({ kind: 'vjs', log, meta });
      } else if (log.kind === 'checkpoint') {
        this.checkpoints.push(log);
        slotSeen(log.slot);
        out.push({ kind: 'checkpoint', log });
      }
    }
    if (span.lo >= 0n) this.windowSlots.push({ epoch, lo: span.lo, hi: span.hi });
    this.nextEpoch = epoch + 1n;
    this.events.push(...out);
    this.appliedDeposits += deposits;
    return out;
  }

  /** Forget every synced window (kept windows that failed the check are read again from the network). */
  reset(): void {
    this.trees.clear();
    this.pending.clear();
    this.nullifiers.clear();
    this.checkpoints.length = 0;
    this.events.length = 0;
    this.appliedDeposits = 0;
    this.windowSlots.length = 0;
    this.acc = new Uint8Array(32);
    this.accIndex = 0n;
    this.nextEpoch = 0n;
  }

  /** Verify the replica against the on-chain accumulator (a global account, the same read for every wallet). */
  verify(acc: { acc: Uint8Array; index: bigint }): void {
    if (acc.index !== this.accIndex || toHex(acc.acc) !== toHex(this.acc)) throw new SyncError('replica does not match the pool accumulator');
  }

  latestCheckpoint() {
    return this.checkpoints.length ? this.checkpoints[this.checkpoints.length - 1] : null;
  }

  /** Read-only witnesses at the checkpoint. A later append cannot change that prefix. */
  checkpointView(g: number, count: number) {
    const full = this.tree(g);
    if (count > full.size) throw new SyncError('checkpoint ahead of the replica');
    return full.prefix(count);
  }

  /** An independent, appendable copy of the first `count` leaves. */
  treeAt(g: number, count: number): LocalTree {
    const full = this.tree(g);
    if (count > full.size) throw new SyncError('checkpoint ahead of the replica');
    const t = new LocalTree(this.h);
    for (let i = 0; i < count; i++) t.append(full.leafAt(i)!);
    return t;
  }

  private pulling: Promise<unknown> | null = null;

  /** Sync every completed epoch from the mirror (fixed windows), then verify. One pull at a time per replica: a
   * second caller waits for the running one, then pulls what is left (WP10 devnet finding: the relayer's view
   * refresh and its nullifier model pulled at once and one applied a window twice). */
  async pull(mirror: MirrorClient, accumulator?: () => Promise<{ acc: Uint8Array; index: bigint }>): Promise<SyncedEvent[]> {
    while (this.pulling) await this.pulling.catch(() => {});
    const p = this.pullOnce(mirror, accumulator);
    this.pulling = p;
    try { return await p; } finally { if (this.pulling === p) this.pulling = null; }
  }

  private async pullOnce(mirror: MirrorClient, accumulator?: () => Promise<{ acc: Uint8Array; index: bigint }>): Promise<SyncedEvent[]> {
    const out: SyncedEvent[] = [];
    // until caught up with the epoch completed when the pull ends: a long pull must not leave the newest checkpoint
    // behind (WP10 devnet finding: a payment named a checkpoint already older than its window allows)
    for (let last = await mirror.lastCompletedEpoch(); this.nextEpoch <= last; last = await mirror.lastCompletedEpoch()) {
      while (this.nextEpoch <= last) {
        const epoch = this.nextEpoch;
        const w = await mirror.window(epoch);
        try {
          out.push(...this.apply(w));
        } catch (e) {
          if (typeof e === 'object' && e !== null) refused.set(e, epoch);
          throw e;
        }
      }
    }
    if (accumulator) this.verify(await accumulator());
    return out;
  }
}
