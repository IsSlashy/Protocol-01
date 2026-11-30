// Ported on 2026-11-30 from the trial branch codex/devnet-enveloppes-20261129 (3f9db78c, packages/pool-core/test/simpool.ts):
// imports point at the envelope runtime, or at the shared ../../src modules it imports itself.
/**
 * An in-process value pool for end-to-end tests of the client core: it lands
 * deposits and relayed VJS with the wp8-interface v2 log formats, checks each
 * proof with the v2 wasm verifier, keeps the nullifier set and the accumulator,
 * and closes epochs with a checkpoint. Test code only (the real pool is WP8).
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { PROFILE_V61, mintedValue } from '../src/constants';
import { concat, toHex, u32le, u64le } from '../../src/felt';
import { LocalTree, type NoteHashes, type V2Wasm } from '../src/hashes';
import { depositLeaf } from '../src/notes';
import { accStep, encodeDepositAttribution, encodeTxMeta } from '../src/sync';
import { parsePoolLog } from '../../src/chain/logs';
import { computeExt, decodeStatement, pkFromLimbs } from '../src/vjs';
import { ed25519Verify } from '../../src/relayer/claimSig';
import { createMirror } from '../../src/mirror/index';
import type { FlowTransport, RelayerPoolView } from '../src/relayer/index';
import type { Submission } from '../src/relayer/submission';
import type { PoolChain } from '../src/wallet/types';
import { DEFAULT_POOL_PARAMS, V1_POOL_DENOMINATIONS } from '../src/constants';
import { PublicKey } from '@solana/web3.js';
import { migrationPda, vpMigrateV1 } from '../src/chain/ix';
import type { MigrationRequest } from '../src/migrate';

const ZREC = new Uint8Array(1_344);
const ascii = (s: string) => new TextEncoder().encode(s);

export class SimPool {
  readonly tree: LocalTree;
  readonly epochs = new Map<bigint, Uint8Array[]>();
  readonly nullifiers = new Set<string>();
  readonly roots = new Set<string>();
  readonly cpRows = new Map<bigint, { tree: number; count: number; root: Uint8Array; slot: bigint }>();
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

  /** the treasury fee on a deposit, basis points (the program logs and commits door - fee, value_pool::deposit) */
  depositFeeBps = 0n;

  /** privacy-2026-11 fix 6: `funder`, the first funder of the fee payer, as the mirror writes it in the deposit's meta */
  deposit(feePayer: Uint8Array, door: bigint, x: Uint8Array, funder?: Uint8Array): string {
    const v = mintedValue(door, this.depositFeeBps);
    const leaf = depositLeaf(this.h, v, 0n, this.seq, x);
    const idx = this.tree.append(leaf);
    this.push(this.meta(feePayer, funder), encodeDepositAttribution({ pool: this.config, signer: feePayer, funder: funder ?? null }),
      concat(ascii('P1V2DEP'), u64le(this.seq), u64le(v), x, leaf, u32le(0), u32le(idx)));
    this.seq += 1n;
    this.unixTs += 1;
    return `depsig${idx}`;
  }

  readonly v1Spent = new Set<string>();
  migrations: { denomination: bigint; x: string }[] = [];

  /** Lands vp_migrate_v1 as WP8 does: the 0.1, 1 and 10 SOL pools, recipient PDA(era, X), the v1 nullifier once, leaf S_262(denomination, 0, 1, seq, X). */
  migrate(m: MigrationRequest, submitter: Uint8Array): string {
    if (!V1_POOL_DENOMINATIONS.includes(m.pool.denomination)) throw new Error('MigratePool');
    if (m.args.era !== 0n) throw new Error('MigrateRecipient');
    const nf = toHex(m.args.nullifier);
    if (this.v1Spent.has(nf)) throw new Error('v1 nullifier record exists');
    const ix = vpMigrateV1(new PublicKey(submitter), m.pool, m.c7Buffer, { era: 0n, queue: PublicKey.default, cptable: PublicKey.default, nfTree: () => PublicKey.default, currentTree: 0 }, m.args)[1];
    if (!ix.keys[10].pubkey.equals(migrationPda(m.args.era, m.args.x))) throw new Error('MigrateRecipient');
    this.v1Spent.add(nf);
    const leaf = depositLeaf(this.h, m.pool.denomination, 0n, this.seq, m.args.x);
    const idx = this.tree.append(leaf);
    this.push(this.meta(submitter), concat(ascii('P1V2MIG'), u64le(this.seq), u64le(m.pool.denomination), m.args.x, leaf, u32le(0), u32le(idx)));
    this.seq += 1n;
    this.unixTs += 1;
    this.migrations.push({ denomination: m.pool.denomination, x: toHex(m.args.x) });
    return `migsig${idx}`;
  }

  /** Lands a relayed VJS submitted by `submitter`; throws as the pool program would refuse. */
  landVjs(sub: Submission, submitter: Uint8Array): string {
    const st = decodeStatement(sub.statement);
    if (!this.w.vjs_verify(sub.proof, sub.statement, this.deployment, submitter, PROFILE_V61)) throw new Error('proof');
    if (!this.roots.has(toHex(st.root))) throw new Error('root');
    if (st.pk.some((b) => b !== 0)) {
      // SD 7.3 step 4: the Ed25519 precompile verifies PK's signature over the statement digest
      const pk = pkFromLimbs(st.pk);
      if (!pk || !sub.claimSig || !ed25519Verify(pk, this.w.vjs_digest(sub.proof, sub.statement, this.deployment, submitter, PROFILE_V61), sub.claimSig)) throw new Error('ClaimSig');
    }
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

  /**
   * Review 2026-11-30 test support: a private payment by someone else (v_out 0) whose two records it chose, landed
   * without a proof (a real one binds the records it chose just the same). `records` gets the VJS's nf1 and outputs.
   */
  otherVjs(records: (o: { nf1: Uint8Array; cm1: Uint8Array; cm2: Uint8Array }) => [Uint8Array, Uint8Array], rnd: () => Uint8Array) {
    const felt = () => rnd().map((b, k) => (k % 8 === 7 ? b & 0x3f : b));
    const [nf1, nf2, cm1, cm2] = [felt(), felt(), felt(), felt()];
    const recs = records({ nf1, cm1, cm2 });
    const i1 = this.tree.append(cm1); const i2 = this.tree.append(cm2);
    const log = concat(
      ascii('P1V2VJS'), u32le(0), nf1, nf2, cm1, cm2, u32le(0), u32le(i1), u32le(i2),
      u64le(this.seq), u64le(this.seq + 1n), sha256(concat(recs[0], recs[1])), u64le(0n),
    );
    this.seq += 2n;
    const parsed = parsePoolLog(log);
    if (!parsed || parsed.kind !== 'vjs') throw new Error('log');
    this.acc = accStep(this.acc, this.accIndex, parsed); this.accIndex += 1n;
    this.push(this.meta(new Uint8Array(32).fill(22), new Uint8Array(32), 0n, recs), log);
    this.unixTs += 1;
    for (const l of this.listeners) l([log]);
    return { nf1, cm1, cm2 };
  }

  /**
   * WP10f test support: a withdrawal by someone else (a VJS with v_out > 0 to `recipient`), landed without a proof: the
   * crowd of other withdrawals the exit-crowd rule waits for. Random canonical nullifiers and commitments.
   */
  otherExit(recipient: Uint8Array, vOut: bigint, rnd: () => Uint8Array): string {
    const felt = () => rnd().map((b, k) => (k % 8 === 7 ? b & 0x3f : b));
    const [nf1, nf2, cm1, cm2] = [felt(), felt(), felt(), felt()];
    const i1 = this.tree.append(cm1); const i2 = this.tree.append(cm2);
    const log = concat(
      ascii('P1V2VJS'), u32le(0), nf1, nf2, cm1, cm2, u32le(0), u32le(i1), u32le(i2),
      u64le(this.seq), u64le(this.seq + 1n), sha256(concat(ZREC, ZREC)), u64le(0n),
    );
    this.seq += 2n;
    const parsed = parsePoolLog(log);
    if (!parsed || parsed.kind !== 'vjs') throw new Error('log');
    this.acc = accStep(this.acc, this.accIndex, parsed); this.accIndex += 1n;
    this.push(this.meta(new Uint8Array(32).fill(21), recipient, vOut), log);
    this.unixTs += 1;
    for (const l of this.listeners) l([log]);
    return `exitsig${this.accIndex}`;
  }

  /** `forgedSlot` (verify3 F7 tests): the mirror's checkpoint log says this slot, the chain's row the real one */
  endEpoch(o: { forgedSlot?: bigint } = {}) {
    this.cpNumber += 1n;
    const ts = new Uint8Array(8); new DataView(ts.buffer).setBigInt64(0, BigInt(this.unixTs), true);
    const root = this.tree.root();
    this.roots.add(toHex(root));
    this.cpRows.set(this.cpNumber, { tree: 0, count: this.tree.size, root, slot: this.slot });
    this.push(concat(ascii('P1V2CKP'), u64le(this.cpNumber), u32le(0), u32le(this.tree.size), u64le(o.forgedSlot ?? this.slot), ts, root));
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
    return { runFlow: async (s) => this.landVjs(s, submitter), runMigration: async (m) => this.migrate(m, submitter) };
  }

  view(): RelayerPoolView {
    return {
      era: 0n, nullifiers: new Set(this.nullifiers), epoch: { payouts: 0n, fees: 0n, L_out: 100_000_000_000n, L_fee: 13_000_000_000n },
      inFlight: [], queueFree: 1_000, currentTreeRoom: 1 << 20, nextTreeOpen: false, canOpenNextTree: true,
      slot: this.slot, stageSlots: 10n, marginSlots: 20n, pool: this.config,
    };
  }
}
