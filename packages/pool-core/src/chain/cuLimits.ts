/**
 * privacy-2026-11 fix 8 (speed lever 2): the compute limit of the relayer's non-pool transactions.
 *
 * A transaction with no ComputeBudget limit asks the runtime default (200,000 CU per program instruction), and a v1
 * message compiled without one carries 200,000 in its config (chain/txv1.ts). A write_chunk uses about 1,800 of it,
 * yet the leader reserves the whole request in the block and in the write lock of the buffer its chunks share (61 at V61).
 * Each kind of transaction here gets one fixed limit: its measured worst case plus a stated margin. One value per
 * kind, the same for every flow, so the limit tells nothing about the payment.
 *
 * At V61 (20 receipts) a buffer's tx A is no longer cheap: its worst case at the BUMP_TAIL chance is above what it
 * asked before, so its limit is higher than the default, not lower, and that is a fix (T7 merge, 2026-11-04). On the
 * default, a lease alone ran out of compute about once in 16 million transactions, a bare tx A once in 100 million,
 * and the tx A that does not fit a legacy transaction (with vp_reserve, 1,340 bytes) went as v1 with the 200,000 of
 * compileV1 and ran out about once in 2,100 (lease + vp_reserve, once in 1,200), each time a failed bump try too many.
 *
 * The verify transactions are built with VERIFY_CU (chain/ix.ts), the 1,400,000 CU cap of a transaction rather than a
 * measured value: their table limit replaces it. Kept as they were: the pool transaction (vp_vjs, its limit is the
 * caller's, from the on-chain config), the operator crank (vp_flush, vp_checkpoint) and the v1 migration (MIGRATE_CU,
 * SWEEP_CU): every other named limit is kept. The deposit (DEPOSIT_CU) follows the same rule since D9 (DEPOSIT_KIND).
 */
import { ComputeBudgetProgram, Transaction, type Keypair, type TransactionInstruction } from '@solana/web3.js';
import { disc, ED25519_PROGRAM, RECEIPTS, VERIFIER_V2, VERIFY_CU, ZK_SHIELDED } from './ix';
import { PAYLOAD_BYTES } from '../constants';

/** the Anchor instructions of the two programs, by discriminator */
const NAMES = [
  'write_chunk', 'verify_fragment', 'verify_phase2_part', 'aggregate_receipts', 'init_buffer', 'close_per_flow', 'init_operator_buffer', 'init_pool_buffer', 'lease',
  'release_lease', 'close_operator_buffer', 'vp_stage_write', 'vp_vjs', 'vp_deposit', 'vp_deposit_envelope', 'vp_flush', 'vp_checkpoint', 'vp_reserve',
  'vp_expire_reservation', 'vp_expire_lease', 'vp_migrate_v1', 'vp_sweep_migrate', 'vp_open_tree', 'vp_init_era', 'vp_config_propose', 'vp_config_apply',
  'vp_init_fee_reserve', 'vp_refill_relayer', 'vp_set_refill_period', 'vp_sweep_fee_reserve',
] as const;
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const BY_DISC = new Map<string, string>(NAMES.map((n) => [hex(disc(n)), n]));
// the two builtin program ids as text: nothing of web3.js is read when this module loads (the web tests' stand-in for
// web3.js has no ComputeBudgetProgram, and every module that imports the relayer service loads this one)
export const BUDGET_PROGRAM_ID = 'ComputeBudget111111111111111111111111111111';
export const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
const BUDGET = BUDGET_PROGRAM_ID;
const SYSTEM = SYSTEM_PROGRAM_ID;
const OURS = new Set([ZK_SHIELDED.toBase58(), VERIFIER_V2.toBase58()]);

/** one instruction as a transaction names it (program id in base58, its data) */
export interface IxLike { programId: string; data: Uint8Array }
export const ixLike = (ix: TransactionInstruction): IxLike => ({ programId: ix.programId.toBase58(), data: new Uint8Array(ix.data) });

/** a short name for one instruction: the Anchor name of ours, system.<index>, ed25519, or the program id; null for a ComputeBudget one */
export function ixName(ix: IxLike): string | null {
  if (ix.programId === BUDGET) return null;
  if (ix.programId === SYSTEM) return `system.${ix.data.length >= 4 ? new DataView(ix.data.buffer, ix.data.byteOffset, 4).getUint32(0, true) : '?'}`;
  if (ix.programId === ED25519_PROGRAM.toBase58()) return 'ed25519';
  if (OURS.has(ix.programId)) return BY_DISC.get(hex(ix.data.subarray(0, 8))) ?? `unknown.${hex(ix.data.subarray(0, 8))}`;
  return ix.programId;
}

/** the kind of a transaction: the names of its instructions in order, ComputeBudget ones left out */
export function txKind(ixs: readonly IxLike[]): string {
  return ixs.map(ixName).filter((n): n is string => n !== null).join('+');
}

/** the compute unit limit a transaction names (SetComputeUnitLimit, tag 2), or null */
export function namedCuLimit(ixs: readonly IxLike[]): number | null {
  for (const ix of ixs) if (ix.programId === BUDGET && ix.data[0] === 2 && ix.data.length >= 5) return new DataView(ix.data.buffer, ix.data.byteOffset + 1, 4).getUint32(0, true);
  return null;
}


/** the compute of one failed try of find_program_address (create_program_address_units of the runtime's budget) */
export const PDA_TRY_CU = 1_500;
/** the chance, per transaction, that its failed bump tries pass the count its limit covers */
export const BUMP_TAIL = 2 ** -30;

/**
 * The failed bump tries of `searches` find_program_address calls, plus `twice` searches made twice over (the same
 * tries again), that a transaction passes with a chance of at most BUMP_TAIL: each try fails when the hash lands on
 * the curve, about one time in two, so the failed tries of k searches are a negative binomial NB(k, 1/2). Returns
 * the least t with P(tries > t) <= BUMP_TAIL (exact rationals give 29, 58, 68, 84 for the cases below; the
 * float sum here agrees, test/cuLimits.test.ts).
 */
export function bumpTriesBound(searches: number, twice = 0): number {
  const N = 256;
  const geo = Float64Array.from({ length: N }, (_, x) => 2 ** -(x + 1));
  const conv = (a: Float64Array, b: Float64Array): Float64Array => {
    const c = new Float64Array(N);
    for (let i = 0; i < N; i++) if (a[i]) for (let j = 0; i + j < N; j++) c[i + j] += a[i] * b[j];
    return c;
  };
  const unit = (): Float64Array => {
    const d = new Float64Array(N);
    d[0] = 1;
    return d;
  };
  let once = unit();
  for (let k = 0; k < searches; k++) once = conv(once, geo);
  let again = unit();
  for (let k = 0; k < twice; k++) again = conv(again, geo);
  const doubled = new Float64Array(N);
  for (let x = 0; 2 * x < N; x++) doubled[2 * x] = again[x];
  const d = conv(once, doubled);
  let tail = 0;
  for (let t = N - 1; t > 0; t--) {
    if (tail + d[t] > BUMP_TAIL) return t;
    tail += d[t];
  }
  return 0;
}

/**
 * The failed bump tries each kind covers: a new stage searches one bump; a buffer's tx A (init_buffer, lease) one per
 * receipt (RECEIPTS of them); a fresh vp_reserve searches each of its two bumps twice (create_pda, then pda(&seeds).1,
 * value_pool/reserve.rs); the aggregation (D12) searches the aggregate's bump once (find_aggregate) and reads the
 * receipts at their stored bumps. The other kinds read stored bumps and search none (the close paths too, with the
 * receipts or with the aggregate: check_flow_accounts).
 *
 * `config`, lane program 2026-12-01: vp_reserve and vp_expire_reservation also search the config PDA of their era
 * (chk_cfg and cfg_era, value_pool/ix.rs cfg_key), every one of them, paid or permissionless. Its failed tries are
 * not drawn per flow: the program id and the era fix them (on GbVM5 eras 0..7 need 0, 0, 3, 0, 3, 0, 0, 1; on 5oHDaf
 * 5, 4, 3, 1, 2, 2, 2, 0, computed 2026-12-01). The table was measured on GbVM5 at era 0 (none), so on 5oHDaf
 * vp_expire_reservation (6,372 + 5 x 1,500 = 13,872 expected) ran out at its 10,000 limit (litesvm b1s, 2026-11-30)
 * and a relayer's expire failed, the reservation rent locked until another caller paid more. One value per kind for
 * ANY program id: the config search gets its own bound, the tries of one search at BUMP_TAIL (29). Over random program
 * ids a given era needs more with chance BUMP_TAIL; the id under test is checked for eras 0..63 (test/cuLimits.test.ts),
 * so a key that fails is found before it is used, and for every id within it the per-flow searches keep their own
 * BUMP_TAIL.
 */
export const TRIES = Object.freeze({
  none: 0,
  stage: bumpTriesBound(1),
  aggregate: bumpTriesBound(1),
  receipts: bumpTriesBound(RECEIPTS),
  reserve: bumpTriesBound(0, 2),
  receiptsReserve: bumpTriesBound(RECEIPTS, 2),
  config: bumpTriesBound(1),
  feeReserve: bumpTriesBound(1),
});
/** on top of the worst case: 10 % for the cluster's runtime against litesvm's, and at least 3,000 CU */
export const CU_MARGIN = { percent: 10, min: 3_000 } as const;

/**
 * A kind's largest compute without failed bump tries (measured), the failed tries its limit covers, and whether its
 * compute depends on the proof shape (it creates, closes or writes the receipts of a buffer, one per verify
 * transaction; the verify transactions also check the proof).
 */
export interface CuKind { base: number; tries: number; perShape?: true }
/**
 * The proof shape the bases were measured with: the receipts of a buffer and the bytes of its payload (the proof and
 * the two records). At another shape (a new proof profile) the kinds that depend on it get no limit from this table:
 * they keep what they asked before (the runtime default, or VERIFY_CU) until they are measured again. A limit below
 * the real compute would fail every flow; no limit only gives up the gain.
 */
export const CU_MEASURED_SHAPE = { receipts: 20, payloadBytes: 232_832 } as const;
export interface ProofShape { receipts: number; payloadBytes: number }
/**
 * The bases: the largest compute less the failed bump tries (the config search's included: none on GbVM5 at era 0),
 * rounded up to 100 CU. Measured at V61 (20 receipts,
 * 232,832 bytes) on the T7 merged tree (ext4-ceiling, prover-speed, ops, spend-brake, perfect-circuits, privacy;
 * programs built 2026-11-04, logs of frontier-2026-11-03/logs/t7). Every kind was measured again, not only the ones
 * that depend on the shape: the merge also moved vp_reserve (20,761 on master 5d2ef286, 20,881 merged) and
 * vp_expire_reservation (6,072, 6,372 merged).
 * The cheap kinds: litesvm, 400 instances per kind on random keys, buffers and nullifiers, 2026-11-04 22:18
 * (test/litesvm/cuLimits.test.ts with P01_CU_N=400 P01_CU_MEASURE=1; cu-v61-cheap.json). Each variant's base was the
 * same in every instance (vp_expire_reservation: 6,180 to 6,372), so the failed tries account for the spread.
 * Measured (largest variant): write_chunk 2,563 (a leased chunk; 1,772 otherwise); vp_stage_write 6,288 (the write
 * that creates the stage; 1,822 after); vp_reserve 20,881 (fresh; 18,685 taken over, 15,005 own again);
 * vp_expire_reservation 6,372. The kinds with no limit at the old shape were sent there without a SetComputeUnitLimit
 * instruction, whose own 150 CU every sent transaction pays: with it (2026-11-08 02:07, cu-v61-after.jsonl, the
 * full suite with these limits wired) init_buffer 96,325, with vp_reserve 117,056; lease 98,956, with vp_reserve
 * 119,687; release_lease 18,369; close_per_flow 17,258 (both with the 20 receipts); each exactly 150 above its
 * first measurement (96,175, 116,906, 98,806, 119,537, 18,219, 17,108). The measure mode now adds the instruction.
 * The kinds that need a real proof come from every flow of the full litesvm suite on the same programs, 2026-11-04
 * 22:13 (cu-v61-suite.jsonl, 16,702 transactions, the per-flow file included): verify_fragment 467,145 to 943,196
 * over 2,336 (fragments 0 to 14 from 935,949, fragment 15 at most 469,564; per fragment the spread over 146 proofs is
 * 0.45 % to 0.66 %), verify_phase2_part 617,814 to 942,468 over 584; the suite again with the limits wired,
 * 2026-11-08 02:07 (cu-v61-after.jsonl, 15,138 transactions, none over its limit): verify_fragment at most 943,081,
 * verify_phase2_part at most 942,762 (a new largest proof, so its base moved), aggregate_receipts 24,970 to 25,129
 * without its failed tries over 144 leased flows and 24,084 to 24,086 over 2 per-flow ones (with its limit
 * instruction; 24,963 to 24,975 and 23,936 without it). The close paths with the aggregate instead of
 * the receipts cost less (release_lease 3,081 against 18,219 in the suite rows; close_per_flow with the aggregate is
 * not in the samples, and reads and closes one account where the receipts variant reads and closes 20).
 */
export const CU_KINDS: Record<string, CuKind> = {
  write_chunk: { base: 2_600, tries: TRIES.none },
  vp_stage_write: { base: 6_400, tries: TRIES.stage },
  'system.0+init_buffer': { base: 96_400, tries: TRIES.receipts, perShape: true },
  'system.0+init_buffer+vp_reserve': { base: 117_100, tries: TRIES.receiptsReserve + TRIES.config, perShape: true },
  vp_reserve: { base: 20_900, tries: TRIES.reserve + TRIES.config },
  lease: { base: 99_000, tries: TRIES.receipts, perShape: true },
  'lease+vp_reserve': { base: 119_800, tries: TRIES.receiptsReserve + TRIES.config, perShape: true },
  release_lease: { base: 18_400, tries: TRIES.none, perShape: true },
  close_per_flow: { base: 17_300, tries: TRIES.none, perShape: true },
  // P-2 (audit 2026-12-04): the close reads the proof window and checks the quiet time; on the SBPF v3 build of
  // 2026-12-07 (platform-tools v1.56, litesvm, 96 instances, logs v3/lsvm-culimits) 6,756 to 6,948, was 6,392
  vp_expire_reservation: { base: 7_000, tries: TRIES.config },
  verify_fragment: { base: 943_200, tries: TRIES.none, perShape: true },
  verify_phase2_part: { base: 942_800, tries: TRIES.none, perShape: true },
  aggregate_receipts: { base: 25_200, tries: TRIES.aggregate, perShape: true },
  // D79 (founder 2026-12-01, "cap + sweep"; lane program v1, 2026-12-03): the fee reserve's three kinds, each sent alone
  // with its limit (the relayer's refill through withCuLimit, the authority's period and sweep by the same rule). Each
  // searches two PDAs fixed by the program id and the era, the config (cfg_era) and the reserve (fee_reserve::check):
  // TRIES.config + TRIES.feeReserve, each search at its own BUMP_TAIL bound like the config's. Bases: the largest compute
  // less the fixed tries (5 at era 0 on 5oHDaf: config 5, reserve 0), the limit instruction's 150 included, rounded up to
  // 100; litesvm, test/litesvm/feeReserveCap.test.ts on the lane's .so files of 2026-12-03 (logs d79b): vp_refill_relayer
  // 7,326 (the first refill of an empty relayer; 6,831 to a funded one; 5,933 capped or nothing to do), vp_sweep_fee_reserve
  // 6,613 (5,769 with nothing above the floor), vp_set_refill_period 7,870 (the migration of a 56-byte reserve; 5,253 on
  // the 80-byte layout); the mainnet build 90 below each.
  // The two new instructions cost every other zk_shielded instruction 6 CU (litesvm, test/litesvm/cuLimits.test.ts,
  // 2026-12-03, logs g79c, against g1 of 2026-12-01 on the same id; the verifier's kinds unchanged): vp_stage_write
  // 6,300 to 6,306 and lease+vp_reserve 119,699 to 119,705 passed their bases, now 6,400 and 119,800; their limits
  // stay 55,000 and 340,000. vp_reserve 20,899, vp_expire_reservation 6,392, init_buffer+vp_reserve 117,074 stay within.
  vp_refill_relayer: { base: 7_400, tries: TRIES.config + TRIES.feeReserve },
  vp_set_refill_period: { base: 7_900, tries: TRIES.config + TRIES.feeReserve },
  vp_sweep_fee_reserve: { base: 6_700, tries: TRIES.config + TRIES.feeReserve },
};

/**
 * D9 (founder 2026-11-04; re-measured 2026-11-09 by lane run2 relayer; D36, 2026-11-10): the deposit's limit DEPOSIT_CU (chain/ix.ts)
 * follows the same rule, over the deposit's own base and tries; one value for every deposit.
 * The tries: a deposit searches the config PDA of its era and the tree PDA of the current tree, and a deposit that
 * closes a tree also the next tree's (value_pool/ix.rs cfg_era, place). These bumps do not vary with the payment: they
 * are fixed per program id, era and tree. On GbVM5yvetrSD194Hnn1BXnR56F8ZWNKnij7DoVP9j27c the most failed tries of one
 * deposit over eras 0..7 and trees 0..255 are 16 (era 2, the deposit that closes tree 247: config 3, tree 247 8, tree
 * 248 5), and 10 over eras 0..3 and trees 0..63 (logs/run2/relayer/m01); on 5oHDafYpAwjBszmUompHeZSh3BEXJfLdSxu9M2kfQcUR
 * also 16 (era 2, tree 80: config 3, tree 80 0, tree 81 13), 12 over eras 0..3 and trees 0..63 (2026-12-01).
 * test/cuLimits.test.ts derives it for the program id under test and fails when DEPOSIT_TRIES does not cover it.
 * A tree holds 4,194,304 positions, so 256 trees are about a billion deposits per era.
 * The base: the largest deposit less its failed tries, rounded up to 100, on the T7 programs in litesvm (P01_CU_MEASURE=1,
 * each deposit at the 1,400,000 cap, 2026-11-09, test/litesvm/depositCu.test.ts, logs/run2/relayer/m02 to m05; the
 * transaction's whole compute, its SetComputeUnitLimit and SetComputeUnitPrice at 150 CU each included): a deposit
 * 301,194 to 301,550 (fee 0, 1,600 deposits) and 303,553 to 303,957 (fee 100 or 500 bps: the third system CPI, to the
 * treasury); with a transfer back in the same transaction (a one-time key's refund) 302,033 to 302,380 (fee 0) and
 * 304,393 to 304,785; a deposit that closes a tree 305,342 to 305,818 over 32 rollovers (m05; 305,551 to 305,818 when
 * the queue is empty: it then also finalizes the closed tree); and that rollover with an empty queue AND a transfer
 * back in the same transaction 306,376 to 306,668 (fee 100 and 500 bps, 32 rollovers per fee, 2026-11-09,
 * logs/run2/relayer/rm1-litesvm.log), the largest: base 306,700 (D36, founder 2026-11-10; the base was 305,900 and
 * the limit 363,000 before that shape was measured, D33). 3 failed tries measured 4,491 to 4,497 CU
 * (PDA_TRY_CU 1,500 each). Limit: 306,700 + 16 x 1,500 = 330,700, plus 10 % (33,070) = 363,770, rounded up to 1,000 = 364,000. At 310,000 the
 * rollover with an empty queue ran out of compute (m03: the program had 309,700 left after the two budget
 * instructions); D9's 332,000 covered the fee-0 deposit alone (301,478, 2026-11-04) by the same rule without tries.
 */
export const DEPOSIT_TRIES = 16;
export const DEPOSIT_KIND: CuKind = { base: 306_700, tries: DEPOSIT_TRIES };

/** the limit of a kind: (base + its failed tries) plus the margin, rounded up to 1,000 CU (integers throughout) */
export function cuLimitFor(k: CuKind): number {
  const worst = k.base + PDA_TRY_CU * k.tries;
  const margin = Math.max(Math.ceil((worst * CU_MARGIN.percent) / 100), CU_MARGIN.min);
  return Math.ceil((worst + margin) / 1_000) * 1_000;
}

/** the limits of a table at a proof shape: a kind that depends on the shape only at the shape it was measured with */
export function cuLimitsAt(kinds: Record<string, CuKind>, shape: ProofShape): Record<string, number> {
  const measured = shape.receipts === CU_MEASURED_SHAPE.receipts && shape.payloadBytes === CU_MEASURED_SHAPE.payloadBytes;
  return Object.fromEntries(Object.entries(kinds).filter(([, k]) => !k.perShape || measured).map(([n, k]) => [n, cuLimitFor(k)]));
}

/** the limit of every kind, by txKind */
export const CU_LIMITS: Record<string, number> = cuLimitsAt(CU_KINDS, { receipts: RECEIPTS, payloadBytes: PAYLOAD_BYTES });

/** the kinds built with VERIFY_CU (the cap, not a measured value) whose table limit replaces it */
const CAPPED = new Set(['verify_fragment', 'verify_phase2_part']);
const isLimitIx = (ix: IxLike) => ix.programId === BUDGET && ix.data[0] === 2;

/**
 * The instructions of one transaction with its kind's limit (a SetComputeUnitLimit first; a v1 message folds it into
 * its config, chain/txv1.ts). A verify transaction's VERIFY_CU is replaced in place by its kind's limit. A transaction
 * of a kind not in the table, or that names any other limit, is left as it is (a second SetComputeUnitLimit would fail
 * the transaction).
 */
export function withCuLimit(ixs: TransactionInstruction[]): TransactionInstruction[] {
  const like = ixs.map(ixLike);
  const kind = txKind(like);
  if (!Object.prototype.hasOwnProperty.call(CU_LIMITS, kind)) return ixs;
  const named = namedCuLimit(like);
  if (named === null) return [ComputeBudgetProgram.setComputeUnitLimit({ units: CU_LIMITS[kind] }), ...ixs];
  if (named !== VERIFY_CU || !CAPPED.has(kind)) return ixs;
  return ixs.map((ix, i) => (isLimitIx(like[i]) ? ComputeBudgetProgram.setComputeUnitLimit({ units: CU_LIMITS[kind] }) : ix));
}

/** one legacy transaction of one instruction with its kind's limit, signed by its payer (the service's cleanup sends) */
export function signedWithLimit(signer: Keypair, life: { blockhash: string; lastValidBlockHeight: number }, ix: TransactionInstruction): Transaction {
  const tx = new Transaction({ feePayer: signer.publicKey, blockhash: life.blockhash, lastValidBlockHeight: life.lastValidBlockHeight }).add(...withCuLimit([ix]));
  tx.sign(signer);
  return tx;
}
