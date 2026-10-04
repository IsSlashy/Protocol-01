/**
 * An in-process value pool for end-to-end tests of the client core: it lands
 * deposits and relayed VJS with the wp8-interface v2 log formats, checks each
 * proof with the v2 wasm verifier, keeps the nullifier set and the accumulator,
 * and closes epochs with a checkpoint. Test code only (the real pool is WP8).
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { PROFILE_V48 } from '../src/constants.js';
import { concat, toHex, u32le, u64le } from '../src/felt.js';
import { LocalTree, type NoteHashes, type V2Wasm } from '../src/hashes.js';
import { depositLeaf } from '../src/notes.js';
import { accStep, encodeTxMeta } from '../src/sync.js';
import { parsePoolLog } from '../src/chain/logs.js';
import { computeExt, decodeStatement } from '../src/vjs.js';
import { createMirror } from '../src/mirror/index.js';
import type { FlowTransport, RelayerPoolView } from '../src/relayer/index.js';
import type { Submission } from '../src/relayer/submission.js';
import type { PoolChain } from '../src/wallet/types.js';
import { DEFAULT_POOL_PARAMS } from '../src/constants.js';

const ZREC = new Uint8Array(1_344);
const ascii = (s: string) => new TextEncoder().encode(s);

export class SimPool {
  readonly tree: LocalTree;
  readonly epochs = new Map<bigint, Uint8Array[]>();
  readonly nullifiers = new Set<string>();
  readonly roots = new Set<string>();
  readonly cpRows = new Map<bigint, { tree: number; count: number; root: Uint8Array }>();
  epoch = 0n;
  slot = 10_000n;
  unixTs = 1_800_000_000;
  seq = 0n;
  cpNumber = 0n;
  acc: Uint8Array = new Uint8Array(32);
  accIndex = 0n;
  landed: { nf1: string; slot: bigint }[] = [];
  private listeners = new Set<(evs: Uint8Array[]) => void>();
  readonly config = new Uint8Array(32).fill(7);
  readonly deployment = new Uint8Array(32).fill(8);

  constructor(readonly w: V2Wasm, readonly h: NoteHashes) {
    this.tree = new LocalTree(h);
    this.epochs.set(0n, []);
  }

  private push(...evs: Uint8Array[]) { this.epochs.get(this.epoch)!.push(...evs); }

  meta(feePayer: Uint8Array, recipient: Uint8Array = new Uint8Array(32), vOut = 0n, records: [Uint8Array, Uint8Array] = [ZREC, ZREC]) {
    return encodeTxMeta({ slot: this.slot, unixTs: this.unixTs, feePayer, recipient, vOut, records });
  }

  deposit(feePayer: Uint8Array, door: bigint, x: Uint8Array): string {
    const leaf = depositLeaf(this.h, door, 0n, this.seq, x);
    const idx = this.tree.append(leaf);
    this.push(this.meta(feePayer), concat(ascii('P1V2DEP'), u64le(this.seq), u64le(door), x, leaf, u32le(0), u32le(idx)));
    this.seq += 1n;
    this.unixTs += 1;
    return `depsig${idx}`;
  }

  /** Lands a relayed VJS submitted by `submitter`; throws as the pool program would refuse. */
  landVjs(sub: Submission, submitter: Uint8Array): string {
    const st = decodeStatement(sub.statement);
    if (!this.w.vjs_verify(sub.proof, sub.statement, this.deployment, submitter, PROFILE_V48)) throw new Error('proof');
    if (!this.roots.has(toHex(st.root))) throw new Error('root');
    const ext = computeExt(this.config, sub.recipient, sub.records[0], sub.records[1], st.era, st.g);
    if (toHex(ext) !== toHex(st.ext)) throw new Error('ext');
    for (const nf of [st.nf1, st.nf2]) if (this.nullifiers.has(toHex(nf))) throw new Error('double spend');
    if (this.slot < st.tLo || this.slot > st.tHi) throw new Error('t window');
    this.nullifiers.add(toHex(st.nf1)); this.nullifiers.add(toHex(st.nf2));
    const i1 = this.tree.append(st.cm1); const i2 = this.tree.append(st.cm2);
    const log = concat(
      ascii('P1V2VJS'), u32le(Number(st.g)), st.nf1, st.nf2, st.cm1, st.cm2, u32le(0), u32le(i1), u32le(i2),
      u64le(this.seq), u64le(this.seq + 1n), sha256(concat(sub.records[0], sub.records[1])), u64le(0n),
    );
    this.seq += 2n;
    const parsed = parsePoolLog(log);
    if (!parsed || parsed.kind !== 'vjs') throw new Error('log');
    this.acc = accStep(this.acc, this.accIndex, parsed); this.accIndex += 1n;
    this.push(this.meta(submitter, sub.recipient, st.vOut, sub.records), log);
    this.landed.push({ nf1: toHex(st.nf1), slot: this.slot });
    for (const l of this.listeners) l([log]);
    return `vjssig${this.accIndex}`;
  }

  endEpoch() {
    this.cpNumber += 1n;
    const ts = new Uint8Array(8); new DataView(ts.buffer).setBigInt64(0, BigInt(this.unixTs), true);
    const root = this.tree.root();
    this.roots.add(toHex(root));
    this.cpRows.set(this.cpNumber, { tree: 0, count: this.tree.size, root });
    this.push(concat(ascii('P1V2CKP'), u64le(this.cpNumber), u32le(0), u32le(this.tree.size), u64le(this.slot), ts, root));
    this.epoch += 1n;
    this.epochs.set(this.epoch, []);
    this.slot += 750n;
    this.unixTs += 300;
  }

  mirror() {
    return createMirror({ lastCompletedEpoch: async () => this.epoch - 1n, events: async (e) => this.epochs.get(e) ?? [] });
  }

  chain(): PoolChain {
    return {
      params: async () => DEFAULT_POOL_PARAMS,
      clock: async () => ({ slot: this.slot, unixTs: this.unixTs }),
      accumulator: async () => ({ acc: this.acc, index: this.accIndex }),
      onLogs: (cb) => { this.listeners.add(cb); return () => this.listeners.delete(cb); },
      checkpointRow: async (n) => this.cpRows.get(n) ?? null,
    };
  }

  transport(submitter: Uint8Array): FlowTransport {
    return { runFlow: async (s) => this.landVjs(s, submitter) };
  }

  view(): RelayerPoolView {
    return {
      era: 0n, nullifiers: new Set(this.nullifiers), epoch: { payouts: 0n, fees: 0n, L_out: 100_000_000_000n, L_fee: 13_000_000_000n },
      inFlight: [], queueFree: 1_000, currentTreeRoom: 1 << 20, nextTreeOpen: false, canOpenNextTree: true,
      slot: this.slot, stageSlots: 10n, marginSlots: 20n, pool: this.config,
    };
  }
}
