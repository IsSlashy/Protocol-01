/**
 * privacy-2026-11 fix 8 (speed lever 2): the compute limit of the relayer's non-pool transactions (chain/cuLimits.ts).
 * One fixed value per kind, derived from its measured base, its failed PDA bump tries and the margin; added by
 * withCuLimit to a transaction that names none, as the runner sends it (legacy or v1, as before). The pool transaction,
 * the verify transactions and every transaction that already names a limit keep theirs. The values hold on the real
 * programs: test/litesvm/cuLimits.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, type TransactionInstruction } from '@solana/web3.js';
import {
  BUDGET_PROGRAM_ID, BUMP_TAIL, bumpTriesBound, CU_KINDS, CU_LIMITS, CU_MARGIN, CU_MEASURED_SHAPE, cuLimitFor, cuLimitsAt, DEPOSIT_KIND, DEPOSIT_TRIES, ixLike, namedCuLimit, PDA_TRY_CU,
  signedWithLimit, TRIES, SYSTEM_PROGRAM_ID, txKind, withCuLimit,
} from '../src/chain/cuLimits.js';
import {
  aggregateReceipts, chunkBytes, closePerFlow, DEPOSIT_CU, initPerFlowBuffer, PHASE2_PARTS, pdas, RECEIPTS, VERIFY_CU, aggregateOf, verifyFragment, verifyPhase2Part, vpDeposit, vpStageWrite,
  vpVjs, writeChunk, ZK_SHIELDED,
} from '../src/chain/ix.js';
import { leaseBuffer, OPERATOR_LEASE_MAX_SLOTS, releaseLease, vpExpireReservation, vpReserve } from '../src/chain/operator.js';
import { vpRefillRelayer, vpSetRefillPeriod, vpSweepFeeReserve } from '../src/chain/feeReserve.js';
import { vpFlush } from '../src/chain/admin.js';
import { STAGE_WRITE_BYTES } from '../src/chain/flow.js';
import { CHUNKS, FRAGMENTS, PAYLOAD_BYTES, RECORD_BYTES } from '../src/constants.js';
import { createChainRunner, LEGACY_MAX_WIRE_BYTES, type RpcLike } from '../src/relayer/runner.js';
import { compileV1, encodeV1, V1_MAX_WIRE_BYTES } from '../src/chain/txv1.js';
import { NfModel } from '../src/chain/nft.js';
import { platformCsprng, randomBytes, randomCanonicalLimbs } from '../src/rng.js';
import type { Submission } from '../src/relayer/submission.js';
import { decodeWire } from './litesvm/shim.js';

const key = () => Keypair.generate().publicKey;
const nf = () => randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b));
const kindOf = (ixs: TransactionInstruction[]) => txKind(ixs.map(ixLike));
const limitOf = (ixs: TransactionInstruction[]) => namedCuLimit(ixs.map(ixLike));
const pa = () => ({ era: 0n, queue: key(), cptable: key(), nfTree: () => key(), currentTree: 0 });
/** true when the instructions name a receipt of a buffer they name (per-flow, or leased at nonce 7 as built below) */
const namesReceipts = (ixs: TransactionInstruction[]) =>
  ixs.some((ix) => {
    const keys = new Set(ix.keys.map((k) => k.pubkey.toBase58()));
    return ix.keys.some((k) => Array.from({ length: RECEIPTS }, (_, f) => f).some((f) => keys.has(pdas.receipt(k.pubkey, f).toBase58()) || keys.has(pdas.leasedReceipt(k.pubkey, 7n, f).toBase58())));
  });
/** P(NB(k, 1/2) + 2 NB(j, 1/2) > t) in exact rationals (bigint numerator over 2^bits), the bound bumpTriesBound computes in floats */
function exactBound(k: number, j: number): number {
  const N = 128;
  const conv = (a: bigint[], b: bigint[]) => {
    const c: bigint[] = Array(N).fill(0n);
    for (let x = 0; x < N; x++) if (a[x]) for (let y = 0; x + y < N; y++) c[x + y] += a[x] * b[y];
    return c;
  };
  // the geometric law over 2^N: P(x) = 2^-(x+1)
  const geo = Array.from({ length: N }, (_, x) => 1n << BigInt(N - x - 1));
  let once: bigint[] = [1n, ...Array(N - 1).fill(0n)];
  let sc = 0;
  for (let i = 0; i < k; i++) { once = conv(once, geo); sc += N; }
  let again: bigint[] = [1n, ...Array(N - 1).fill(0n)];
  let sa = 0;
  for (let i = 0; i < j; i++) { again = conv(again, geo); sa += N; }
  const doubled: bigint[] = Array(N).fill(0n);
  for (let x = 0; 2 * x < N; x++) doubled[2 * x] = again[x];
  const d = conv(once, doubled);
  const scale = 1n << BigInt(sc + sa);
  // P(X > t) <= 2^-30 <=> 2^30 * (scale - sum_{x <= t} d[x]) <= scale (the mass past N is under 2^-100 here)
  let below = 0n;
  for (let t = 0; t < N; t++) {
    below += d[t];
    if ((scale - below) << 30n <= scale) return t;
  }
  return N;
}

/**
 * The envelope the runner gives these instructions (runner.ts wireOf): legacy when they fit 1,232 bytes, v1 otherwise.
 * T7 merge (2026-11-04): at V61 a buffer's tx A with vp_reserve names 20 receipts and two reservations, too large for
 * a legacy transaction, so it goes as v1, whose config carries 200,000 CU when no limit is named (compileV1).
 */
function envelope(ixs: TransactionInstruction[], payer: Keypair): { env: 'legacy' | 'v1'; bytes: number } {
  const life = { blockhash: key().toBase58(), lastValidBlockHeight: 1 };
  try {
    const tx = new Transaction({ feePayer: payer.publicKey, ...life }).add(...ixs);
    return { env: 'legacy', bytes: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length };
  } catch {
    const { messageBytes, signers } = compileV1(ixs, payer.publicKey, life);
    return { env: 'v1', bytes: encodeV1(messageBytes, signers, () => new Uint8Array(64)).length };
  }
}
/** the kinds whose tx goes as v1 at V61 (too large for a legacy transaction) */
const V1_KINDS = ['lease+vp_reserve', 'system.0+init_buffer+vp_reserve'];
/** the kinds whose measured worst case at BUMP_TAIL is above what they asked before (the runtime default, or the 200,000 of a v1 config) */
const ABOVE_DEFAULT = ['lease', 'lease+vp_reserve', 'system.0+init_buffer', 'system.0+init_buffer+vp_reserve'];

/** every kind of the table, built as the relayer builds it, at its largest; R signs and pays, as in the runner */
function builtKinds(R = key()): Record<string, TransactionInstruction[]> {
  const b = key();
  const payload = randomBytes(platformCsprng, PAYLOAD_BYTES);
  return {
    write_chunk: [writeChunk(R, b, 0, chunkBytes(payload, 0), key())],
    vp_stage_write: [vpStageWrite(R, 0, randomBytes(platformCsprng, STAGE_WRITE_BYTES))],
    'system.0+init_buffer': initPerFlowBuffer(R, b, 1_228_000_000),
    'system.0+init_buffer+vp_reserve': [...initPerFlowBuffer(R, b, 1_228_000_000), vpReserve(R, 0n, nf(), nf(), [key(), key()])],
    vp_reserve: [vpReserve(R, 0n, nf(), nf(), [key(), key()])],
    lease: [leaseBuffer(R, b, 7n, OPERATOR_LEASE_MAX_SLOTS)],
    'lease+vp_reserve': [leaseBuffer(R, b, 7n, OPERATOR_LEASE_MAX_SLOTS), vpReserve(R, 0n, nf(), nf(), [key(), key()])],
    release_lease: [releaseLease(R, b, 7n)],
    verify_fragment: verifyFragment(R, b, pdas.leasedReceipt(b, 7n, FRAGMENTS - 1), randomBytes(platformCsprng, 32), FRAGMENTS - 1, pdas.lease(b)),
    verify_phase2_part: verifyPhase2Part(R, b, Array.from({ length: 40 }, (_, i) => BigInt(i) << 56n), R, PHASE2_PARTS - 1, pdas.lease(b), 7n),
    close_per_flow: [closePerFlow(R, b)],
    vp_expire_reservation: [vpExpireReservation(R, 0n, key(), key())],
    // D12: the leased aggregation names the lease record too (its largest)
    aggregate_receipts: [aggregateReceipts(R, b, { record: pdas.lease(b), nonce: 7n })],
    // D79 (lane program v1, 2026-12-03): the fee reserve's refill (anyone) and the authority's period and sweep
    vp_refill_relayer: [vpRefillRelayer(R, 0n, key())],
    vp_set_refill_period: [vpSetRefillPeriod(R, 0n, 86_400n)],
    vp_sweep_fee_reserve: [vpSweepFeeReserve(R, 0n)],
  };
}

/** the failed bump tries of one find_program_address on the pool program: 255 less the bump */
const tries = (seeds: Uint8Array[]) => 255 - PublicKey.findProgramAddressSync(seeds, ZK_SHIELDED)[1];
const u64 = (n: number) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), true); return b; };
const u32 = (n: number) => u64(n).subarray(0, 4);
const enc = (t: string) => new TextEncoder().encode(t);
/**
 * The kinds whose handler searches the config PDA of its era (value_pool/reserve.rs: reserve calls chk_cfg, expire
 * calls cfg_era; both call cfg_key, a find_program_address), with the per-flow tries they cover besides it
 */
const CONFIG_SEARCH: Record<string, number> = {
  vp_reserve: TRIES.reserve,
  vp_expire_reservation: TRIES.none,
  'system.0+init_buffer+vp_reserve': TRIES.receiptsReserve,
  'lease+vp_reserve': TRIES.receiptsReserve,
};
/**
 * D79: the kinds of the fee reserve (value_pool/fee_reserve.rs) search two PDAs fixed by the program id and the era:
 * the config (cfg_era) and the reserve (fee_reserve::check); each search gets its own bound, like the config's above
 */
const FEE_RESERVE_SEARCH = ['vp_refill_relayer', 'vp_set_refill_period', 'vp_sweep_fee_reserve'];

describe('privacy-2026-11 fix 8: compute limits of the non-pool transactions', () => {
  it('the two builtin program ids it names as text are web3.js own', () => {
    expect(BUDGET_PROGRAM_ID).toBe(ComputeBudgetProgram.programId.toBase58());
    expect(SYSTEM_PROGRAM_ID).toBe(SystemProgram.programId.toBase58());
  });

  it('the limit of a kind is its base plus its failed bump tries, plus 10 % and at least 3,000 CU, rounded up to 1,000', () => {
    expect(PDA_TRY_CU).toBe(1_500);
    expect(CU_MARGIN).toEqual({ percent: 10, min: 3_000 });
    expect(BUMP_TAIL).toBe(2 ** -30);
    expect(RECEIPTS).toBe(20);
    expect(TRIES).toEqual({ none: 0, stage: 29, aggregate: 29, receipts: 76, reserve: 68, receiptsReserve: 97, config: 29, feeReserve: 29 });
    expect(cuLimitFor({ base: 1_773, tries: 0 })).toBe(5_000); // 1,773 + 3,000 = 4,773
    expect(cuLimitFor({ base: 50_000, tries: 0 })).toBe(55_000); // 10 % above 30,000
    expect(cuLimitFor({ base: 6_000, tries: 29 })).toBe(55_000); // 49,500 x 1.1 = 54,450
    expect(cuLimitFor({ base: 30_001, tries: 0 })).toBe(34_000); // 33,001.1 rounded up
    expect(cuLimitFor({ base: 30_000, tries: 0 })).toBe(33_000); // exactly 33,000: not one step above
    expect(cuLimitFor({ base: 40_000, tries: 0 })).toBe(44_000);
    expect(cuLimitFor({ base: 29_999, tries: 0 })).toBe(33_000); // 3,000 above 30,000 is the larger margin
    for (const [k, v] of Object.entries(CU_KINDS)) expect(CU_LIMITS[k], k).toBe(cuLimitFor(v));
  });

  it('the bump-try bounds are the negative binomial tails at 2^-30, computed exactly, for this proof shape and another', () => {
    for (const [k, j] of [[0, 0], [1, 0], [2, 0], [11, 0], [0, 2], [11, 2], [20, 0], [20, 2]]) expect(bumpTriesBound(k, j), `${k} ${j}`).toBe(exactBound(k, j));
    // one search fails 30 times in a row once in 2^30
    expect(bumpTriesBound(1)).toBe(29);
    // a 20-receipt buffer (V61, this shape), and an 11-receipt one (V48, the shape before)
    expect(bumpTriesBound(20)).toBe(76);
    expect(bumpTriesBound(20, 2)).toBe(97);
    expect(bumpTriesBound(11)).toBe(58);
    expect(bumpTriesBound(11, 2)).toBe(84);
    expect(bumpTriesBound(0)).toBe(0);
    // the receipts of a buffer are one per verify transaction
    expect(RECEIPTS).toBe(FRAGMENTS + PHASE2_PARTS);
  });

  it('the kinds that depend on the proof shape (they name the receipts) are limited only at the shape they were measured with', () => {
    expect(CU_MEASURED_SHAPE).toEqual({ receipts: RECEIPTS, payloadBytes: PAYLOAD_BYTES });
    const built = builtKinds();
    for (const [kind, ixs] of Object.entries(built)) expect(!!CU_KINDS[kind].perShape, kind).toBe(namesReceipts(ixs));
    const per = Object.keys(CU_KINDS).filter((k) => CU_KINDS[k].perShape).sort();
    expect(per).toEqual(['aggregate_receipts', 'close_per_flow', 'lease', 'lease+vp_reserve', 'release_lease', 'system.0+init_buffer', 'system.0+init_buffer+vp_reserve', 'verify_fragment', 'verify_phase2_part']);
    expect(cuLimitsAt(CU_KINDS, CU_MEASURED_SHAPE)).toEqual(CU_LIMITS);
    // another receipt count, or another payload with the same receipts: only the shape-free kinds keep a limit
    // (V48's 11 receipts and 176,352 bytes, each alone)
    for (const shape of [{ receipts: 11, payloadBytes: CU_MEASURED_SHAPE.payloadBytes }, { receipts: CU_MEASURED_SHAPE.receipts, payloadBytes: 176_352 }]) {
      const other = cuLimitsAt(CU_KINDS, shape);
      expect(Object.keys(other).sort(), JSON.stringify(shape)).toEqual(['vp_expire_reservation', 'vp_refill_relayer', 'vp_reserve', 'vp_set_refill_period', 'vp_stage_write', 'vp_sweep_fee_reserve', 'write_chunk']);
      for (const k of Object.keys(other)) expect(other[k], k).toBe(CU_LIMITS[k]);
    }
  });

  it('the limits as measured at V61 (2026-11-04, litesvm, 400 per cheap kind): base + 1,500 per covered try, + max(10 %, 3,000), up to 1,000', () => {
    // lane program 2026-12-01: the kinds that search the config PDA of their era cover 29 tries more (TRIES.config)
    expect(CU_LIMITS).toEqual({
      write_chunk: 6_000, // 2,600 + 3,000
      vp_stage_write: 55_000, // 6,300 + 29 tries = 49,800, + 10 %
      'system.0+init_buffer': 232_000, // 96,400 + 76 tries = 210,400, + 10 %
      'system.0+init_buffer+vp_reserve': 337_000, // 117,100 + (97 + 29) tries = 306,100, + 10 % (289,000 before)
      vp_reserve: 184_000, // 20,900 + (68 + 29) tries = 166,400, + 10 % (136,000 before)
      lease: 235_000, // 99,000 + 76 tries = 213,000, + 10 %
      'lease+vp_reserve': 340_000, // 119,700 + (97 + 29) tries = 308,700, + 10 % (292,000 before)
      release_lease: 22_000, // 18,400 + 3,000
      close_per_flow: 21_000, // 17,300 + 3,000
      vp_expire_reservation: 56_000, // 7,000 + 29 tries = 50,500, + 10 % (base 6,400 before the quiet-time check of P-2, 2026-12-07)
      verify_fragment: 1_038_000, // 943,200 + 10 %: 1,037,520
      verify_phase2_part: 1_038_000, // 942,800 + 10 %: 1,037,080
      aggregate_receipts: 76_000, // 25,200 + 29 tries = 68,700, + 10 %
      // D79 (lane program v1, 2026-12-03): config + reserve searches, 58 tries
      vp_refill_relayer: 104_000, // 7,400 + 58 tries = 94,400, + 10 %
      vp_set_refill_period: 105_000, // 7,900 + 58 tries = 94,900, + 10 %
      vp_sweep_fee_reserve: 104_000, // 6,700 + 58 tries = 93,700, + 10 %
    });
  });

  it('the bump tries each kind covers: one search for a new stage or the aggregate, the receipts, two reservations searched twice each, the config of the era', () => {
    expect(CU_KINDS.write_chunk.tries).toBe(TRIES.none);
    expect(CU_KINDS.vp_stage_write.tries).toBe(TRIES.stage);
    expect(CU_KINDS.aggregate_receipts.tries).toBe(TRIES.aggregate);
    expect(CU_KINDS['system.0+init_buffer'].tries).toBe(TRIES.receipts);
    expect(CU_KINDS.lease.tries).toBe(TRIES.receipts);
    // vp_reserve and vp_expire_reservation also search the config PDA of their era (chk_cfg, cfg_era)
    for (const [k, perFlow] of Object.entries(CONFIG_SEARCH)) expect(CU_KINDS[k].tries, k).toBe(perFlow + TRIES.config);
    for (const k of ['release_lease', 'close_per_flow', 'verify_fragment', 'verify_phase2_part']) expect(CU_KINDS[k].tries, k).toBe(TRIES.none);
    // D79: the fee reserve kinds search the config and the reserve of their era
    for (const k of FEE_RESERVE_SEARCH) expect(CU_KINDS[k].tries, k).toBe(TRIES.config + TRIES.feeReserve);
  });

  it('lane program 2026-12-01: the config search is covered on the program id under test, eras 0..63, and on any id but a 2^-30 share per era', () => {
    // its failed tries are fixed by the program id and the era, not drawn per flow: 5 at era 0 on 5oHDaf, where
    // vp_expire_reservation (base 6,400, stated tries 0) ran out at its former limit of 10,000
    const cfg = Array.from({ length: 64 }, (_, e) => tries([enc('p01v2-config'), u64(e)]));
    const worst = Math.max(...cfg);
    console.log(`config PDA failed tries on ${ZK_SHIELDED.toBase58()}, eras 0..7: ${cfg.slice(0, 8).join(', ')}; at most ${worst} over eras 0..63 (era ${cfg.indexOf(worst)}), covered ${TRIES.config}; former expire limit 10,000 vs ${CU_KINDS.vp_expire_reservation.base + PDA_TRY_CU * worst} needed at that era`);
    expect(PublicKey.findProgramAddressSync([enc('p01v2-config'), u64(5)], ZK_SHIELDED)[0].equals(pdas.config(5n))).toBe(true);
    expect(worst).toBeLessThanOrEqual(TRIES.config);
    expect(TRIES.config).toBe(bumpTriesBound(1));
    expect(Object.keys(CONFIG_SEARCH).sort()).toEqual(Object.keys(CU_KINDS).filter((k) => k.includes('reserv') && !FEE_RESERVE_SEARCH.includes(k)).sort());
    for (const [k, perFlow] of Object.entries(CONFIG_SEARCH)) {
      // the limit holds the kind at its base with its per-flow tries at their bound and this id's worst era
      expect(CU_LIMITS[k], k).toBeGreaterThanOrEqual(CU_KINDS[k].base + PDA_TRY_CU * (perFlow + worst));
      // and any era of a random program id, but for a 2^-30 share (29 failed tries)
      expect(CU_LIMITS[k], k).toBeGreaterThanOrEqual(CU_KINDS[k].base + PDA_TRY_CU * (perFlow + bumpTriesBound(1)));
    }
  });

  it('D79: the config and fee reserve searches are covered on the program id under test, eras 0..63, and on any id but a 2^-30 share per era each', () => {
    const cfg = Array.from({ length: 64 }, (_, e) => tries([enc('p01v2-config'), u64(e)]));
    const res = Array.from({ length: 64 }, (_, e) => tries([enc('p01v2-fee-reserve'), u64(e)]));
    const both = cfg.map((c, e) => c + res[e]);
    const worst = Math.max(...both);
    console.log(`fee reserve PDA failed tries on ${ZK_SHIELDED.toBase58()}, eras 0..7: ${res.slice(0, 8).join(', ')}; config + reserve at most ${worst} over eras 0..63 (era ${both.indexOf(worst)}), covered ${TRIES.config + TRIES.feeReserve}`);
    expect(PublicKey.findProgramAddressSync([enc('p01v2-fee-reserve'), u64(3)], ZK_SHIELDED)[0].equals(pdas.feeReserve(3n))).toBe(true);
    expect(Math.max(...res)).toBeLessThanOrEqual(TRIES.feeReserve);
    expect(TRIES.feeReserve).toBe(bumpTriesBound(1));
    for (const k of FEE_RESERVE_SEARCH) {
      expect(CU_LIMITS[k], k).toBeGreaterThanOrEqual(CU_KINDS[k].base + PDA_TRY_CU * worst);
      expect(CU_LIMITS[k], k).toBeGreaterThanOrEqual(CU_KINDS[k].base + PDA_TRY_CU * 2 * bumpTriesBound(1));
    }
  });

  it('every non-pool kind gets its own fixed limit, the same for every flow, below what it asked before unless the default itself fell short', () => {
    const payer = Keypair.generate();
    const built = builtKinds(payer.publicKey);
    const above: string[] = [];
    expect(Object.keys(built).sort()).toEqual(Object.keys(CU_KINDS).sort());
    for (const [kind, ixs] of Object.entries(built)) {
      expect(kindOf(ixs), kind).toBe(kind);
      const out = withCuLimit(ixs);
      expect(out[0].programId.equals(ComputeBudgetProgram.programId), kind).toBe(true);
      expect(limitOf(out), kind).toBe(CU_LIMITS[kind]);
      expect(out.filter((ix) => ix.programId.equals(ComputeBudgetProgram.programId)).length, kind).toBe(1);
      let before: number;
      if (kind.startsWith('verify_')) {
        // built with VERIFY_CU, the 1,400,000 cap: replaced in place, the rest unchanged
        expect(limitOf(ixs), kind).toBe(VERIFY_CU);
        expect(out.length, kind).toBe(ixs.length);
        expect(out.slice(1), kind).toEqual(ixs.slice(1));
        before = VERIFY_CU;
      } else {
        expect(limitOf(ixs), kind).toBeNull();
        expect(out.length, kind).toBe(ixs.length + 1);
        expect(out.slice(1), kind).toEqual(ixs);
        // what it asked before: the runtime default of a legacy transaction (200,000 per program instruction, 3,000 per
        // builtin one), or the 200,000 of compileV1's config for a transaction that only fits v1
        // (a chunk is one program instruction: 200,000 in either envelope)
        before = kind !== 'write_chunk' && envelope(ixs, payer).env === 'v1' ? 200_000 : ixs.reduce((s, ix) => s + (ix.programId.equals(SystemProgram.programId) ? 3_000 : 200_000), 0);
      }
      if (CU_LIMITS[kind] >= before) {
        // T7 merge (V61): a buffer's tx A names 20 receipts; its worst case at BUMP_TAIL is past the default before
        // any margin, so the default ran out of compute more often than BUMP_TAIL: the higher limit is the fix
        above.push(kind);
        expect(CU_KINDS[kind].base + PDA_TRY_CU * CU_KINDS[kind].tries, kind).toBeGreaterThan(before);
      } else {
        expect(CU_LIMITS[kind], kind).toBeLessThan(before);
      }
      // the same value whatever the flow: other keys, another buffer, other nullifiers
      expect(limitOf(withCuLimit(builtKinds()[kind])), kind).toBe(CU_LIMITS[kind]);
    }
    expect(above.sort()).toEqual(ABOVE_DEFAULT);
    // the chunks of a flow on one buffer ask a few thousand CU each, not 200,000
    expect(CU_LIMITS.write_chunk).toBeLessThanOrEqual(6_000);
  });

  it('a transaction that names a limit keeps it, and a kind outside the table is left as it is', () => {
    const R = key();
    const b = key();
    const named: TransactionInstruction[][] = [
      vpVjs({ submitter: R, pa: pa(), g: 0, recipient: R, buffer: b, rentTo: R, aggregate: aggregateOf(b) }, 987_654),
      vpDeposit(R, pa(), 10_000_000n, [1n, 2n, 3n, 4n]),
      vpFlush(R, 0n, key(), 0),
    ];
    for (const ixs of named) expect(withCuLimit(ixs)).toBe(ixs);
    // a kind of the table that already names a limit other than VERIFY_CU keeps it alone (a second SetComputeUnitLimit
    // fails the transaction); a verify transaction named with another value too
    for (const [kind, ixs] of Object.entries(builtKinds(R))) {
      const own = ComputeBudgetProgram.setComputeUnitLimit({ units: 123_456 });
      const pre = limitOf(ixs) === null ? [own, ...ixs] : ixs.map((ix) => (ix.programId.equals(ComputeBudgetProgram.programId) ? own : ix));
      expect(withCuLimit(pre), kind).toBe(pre);
      expect(limitOf(pre), kind).toBe(123_456);
    }
    // the pool transaction keeps its limit even when it is VERIFY_CU (its default): it is not a verify kind
    const vjsAtCap = vpVjs({ submitter: R, pa: pa(), g: 0, recipient: R, buffer: b, rentTo: R, aggregate: aggregateOf(b) });
    expect(limitOf(vjsAtCap)).toBe(VERIFY_CU);
    expect(withCuLimit(vjsAtCap)).toBe(vjsAtCap);
    expect(limitOf(named[0])).toBe(987_654);
    expect(limitOf(named[1])).toBe(DEPOSIT_CU);
    const transfer = [SystemProgram.transfer({ fromPubkey: R, toPubkey: key(), lamports: 1 })];
    expect(withCuLimit(transfer)).toBe(transfer);
    const vjsAlone = [vpVjs({ submitter: R, pa: pa(), g: 0, recipient: R, buffer: b, rentTo: R, aggregate: aggregateOf(b) })[1]];
    expect(kindOf(vjsAlone)).toBe('vp_vjs');
    expect(withCuLimit(vjsAlone)).toBe(vjsAlone);
  });

  it('with the limit, every kind still fits its envelope at its largest: legacy (1,232 bytes), or v1 (4,096) for the V61 tx A with vp_reserve', () => {
    const signer = Keypair.generate();
    const v1: string[] = [];
    for (const [kind, ixs] of Object.entries(builtKinds(signer.publicKey))) {
      if (kind === 'write_chunk') continue;
      // a buffer's tx A is also signed by the new buffer (legacy serialize checks only the size here)
      const e = envelope(withCuLimit(ixs), signer);
      expect(e.bytes, kind).toBeLessThanOrEqual(e.env === 'v1' ? V1_MAX_WIRE_BYTES : LEGACY_MAX_WIRE_BYTES);
      // the limit does not change the envelope: the kind went the same way without it
      expect(envelope(ixs, signer).env, kind).toBe(e.env);
      if (e.env === 'v1') v1.push(kind);
    }
    expect(v1.sort()).toEqual(V1_KINDS);
  });

  it('the runner sends each flow transaction with its limit: tx A, the chunks (v1 config), the stage writes; verify and pool keep theirs', async () => {
    const signer = Keypair.generate();
    const wires: Uint8Array[] = [];
    const rpc: RpcLike = {
      name: 'r',
      latestBlockhash: async () => ({ blockhash: key().toBase58(), lastValidBlockHeight: 1_000 }),
      sendRaw: async (w) => { wires.push(w); return `s${wires.length}`; },
      confirmed: async () => {},
    };
    const runner = createChainRunner({
      rpcs: [rpc], signer, bufferRentLamports: 1_228_000_000, digest: () => new Uint8Array(32), rowOf: async () => 3n,
      nfModel: async () => new NfModel(), pa: async () => pa(),
    });
    const statement = randomCanonicalLimbs(platformCsprng, 40);
    statement.fill(0, 21 * 8, 22 * 8);
    statement.fill(0, 28 * 8, 33 * 8);
    const sub: Submission = { mode: 'immediate', kind: 'real', statement, proof: randomBytes(platformCsprng, PAYLOAD_BYTES - 2 * RECORD_BYTES), records: [new Uint8Array(RECORD_BYTES), new Uint8Array(RECORD_BYTES)], recipient: new Uint8Array(32) };
    await runner.runFlow(sub, { openNextTree: false, endpoints: [] });
    const seen = wires.map((w) => {
      const d = decodeWire(w);
      const like = d.ixs.map((x) => ({ programId: x.p, data: new Uint8Array(Buffer.from(x.d, 'base64')) }));
      return { kind: txKind(like), limit: namedCuLimit(like), env: d.v1 ? 'v1' : 'legacy' };
    });
    const by = (k: string) => seen.filter((s) => s.kind === k);
    // T7 merge (V61): this tx A only fits v1, and the limit goes in its config (compileV1), not the 200,000 default
    expect(by('system.0+init_buffer+vp_reserve')).toEqual([{ kind: 'system.0+init_buffer+vp_reserve', limit: CU_LIMITS['system.0+init_buffer+vp_reserve'], env: 'v1' }]);
    expect(by('write_chunk').length).toBe(CHUNKS);
    for (const s of by('write_chunk')) expect(s).toEqual({ kind: 'write_chunk', limit: CU_LIMITS.write_chunk, env: 'v1' });
    expect(by('vp_stage_write').length).toBeGreaterThanOrEqual(1);
    for (const s of by('vp_stage_write')) expect(s).toEqual({ kind: 'vp_stage_write', limit: CU_LIMITS.vp_stage_write, env: 'legacy' });
    for (const s of [...by('verify_fragment'), ...by('verify_phase2_part')]) expect(s.limit).toBe(CU_LIMITS[s.kind]);
    expect(CU_LIMITS.verify_fragment).toBeLessThan(VERIFY_CU);
    expect(by('verify_fragment').length + by('verify_phase2_part').length).toBe(FRAGMENTS + PHASE2_PARTS);
    // D12: the aggregation, one transaction, with its limit
    expect(by('aggregate_receipts')).toEqual([{ kind: 'aggregate_receipts', limit: CU_LIMITS.aggregate_receipts, env: 'legacy' }]);
    expect(by('vp_vjs').length).toBe(1);
    expect(by('vp_vjs')[0].limit).toBe(VERIFY_CU);
    // nothing else was sent
    expect(seen.length).toBe(1 + CHUNKS + FRAGMENTS + PHASE2_PARTS + 1 + by('vp_stage_write').length + 1);
  });

  it('the service sends its cleanup transactions with their limits (signedWithLimit)', () => {
    const signer = Keypair.generate();
    const life = { blockhash: key().toBase58(), lastValidBlockHeight: 9 };
    // D12: the close paths name the receipts, or the aggregate once the flow is aggregated: the same kind and limit
    for (const ix of [closePerFlow(signer.publicKey, key()), closePerFlow(signer.publicKey, key(), true), releaseLease(signer.publicKey, key(), 3n), releaseLease(signer.publicKey, key(), 3n, true), vpExpireReservation(signer.publicKey, 0n, key(), signer.publicKey)]) {
      const tx = signedWithLimit(signer, life, ix);
      expect(tx.signatures[0].publicKey.equals(signer.publicKey)).toBe(true);
      expect(tx.verifySignatures()).toBe(true);
      const d = decodeWire(new Uint8Array(tx.serialize()));
      const like = d.ixs.map((x) => ({ programId: x.p, data: new Uint8Array(Buffer.from(x.d, 'base64')) }));
      expect(namedCuLimit(like)).toBe(CU_LIMITS[txKind(like)]);
      expect(d.legacy).not.toBeNull();
    }
  });
});

describe('D9: the deposit limit (run2 relayer, 2026-11-09)', () => {

  it('DEPOSIT_CU is the rule of fix 8 over the deposit base and its tries: 364,000 (D36)', () => {
    expect(DEPOSIT_KIND).toEqual({ base: 306_700, tries: DEPOSIT_TRIES });
    expect(DEPOSIT_CU).toBe(cuLimitFor(DEPOSIT_KIND));
    expect(DEPOSIT_CU).toBe(364_000);
    // the rule by hand: 306,700 + 16 x 1,500 = 330,700, plus 10 % (33,070) = 363,770, rounded up to 1,000
    expect(cuLimitFor({ base: 306_700, tries: 16 })).toBe(364_000);
    // the base before the rollover with a transfer back was measured (D33) gives 363,000: that shape moves the limit
    expect(cuLimitFor({ base: 305_900, tries: 16 })).toBe(363_000);
  });

  it('DEPOSIT_TRIES covers the most failed tries of one deposit on the program id under test, eras 0..7 and trees 0..255', () => {
    // derived from ZK_SHIELDED, never assumed: 16 over eras 0..7 and 10 over eras 0..3 and trees 0..63 on GbVM5 (era 2,
    // tree 247), 16 and 12 on 5oHDaf (era 2, tree 80), computed 2026-12-01. A program id whose worst deposit needs more
    // than DEPOSIT_TRIES fails here: its DEPOSIT_CU must be derived again before it is used.
    let wide = 0;
    let near = 0;
    let at = '';
    for (let e = 0; e < 8; e++) {
      const c = tries([enc('p01v2-config'), u64(e)]);
      const t = Array.from({ length: 257 }, (_, g) => tries([enc('p01v2-tree'), u64(e), u32(g)]));
      for (let g = 0; g < 256; g++) {
        // a deposit into tree g (config + tree g), and the one that closes tree g (+ tree g + 1)
        const worst = c + t[g] + t[g + 1];
        if (worst > wide) { wide = worst; at = `era ${e} tree ${g}`; }
        if (e < 4 && g < 64) near = Math.max(near, worst);
      }
    }
    console.log(`D9 deposit tries on ${ZK_SHIELDED.toBase58()}: at most ${wide} (${at}), ${near} over eras 0..3 and trees 0..63; DEPOSIT_TRIES ${DEPOSIT_TRIES}`);
    expect(wide).toBeLessThanOrEqual(DEPOSIT_TRIES);
    // the same seeds as the deposit's accounts (chain/ix.ts pdas)
    expect(PublicKey.findProgramAddressSync([enc('p01v2-tree'), u64(2), u32(247)], ZK_SHIELDED)[0].equals(pdas.tree(2n, 247))).toBe(true);
    expect(PublicKey.findProgramAddressSync([enc('p01v2-config'), u64(2)], ZK_SHIELDED)[0].equals(pdas.config(2n))).toBe(true);
    // the limit covers the worst deposit with the margin of every other kind on top
    expect(DEPOSIT_CU).toBeGreaterThanOrEqual(Math.ceil((DEPOSIT_KIND.base + PDA_TRY_CU * wide) * 1.1));
  });
});
