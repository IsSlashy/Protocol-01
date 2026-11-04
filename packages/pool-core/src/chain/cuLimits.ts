/**
 * privacy-2026-11 fix 8 (speed lever 2): the compute limit of the relayer's non-pool transactions.
 *
 * A transaction with no ComputeBudget limit asks the runtime default (200,000 CU per program instruction), and a v1
 * message compiled without one carries 200,000 in its config (chain/txv1.ts). A write_chunk uses about 1,800 of it,
 * yet the leader reserves the whole request in the block and in the write lock of the buffer the 46 chunks share.
 * Each kind of transaction here gets one fixed limit: its measured worst case plus a stated margin. One value per
 * kind, the same for every flow, so the limit tells nothing about the payment.
 *
 * Kept as they were: the pool transaction (vp_vjs, its limit is the caller's, from the on-chain config), the verify
 * transactions (VERIFY_CU), the deposit (DEPOSIT_CU, a forensic choice of its fee shape), the operator crank (vp_flush,
 * vp_checkpoint) and the v1 migration (MIGRATE_CU, SWEEP_CU): every transaction that already names a limit keeps it.
 */
import { ComputeBudgetProgram, SystemProgram, Transaction, type Keypair, type TransactionInstruction } from '@solana/web3.js';
import { disc, ED25519_PROGRAM, RECEIPTS, VERIFIER_V2, ZK_SHIELDED } from './ix';

/** the Anchor instructions of the two programs, by discriminator */
const NAMES = [
  'write_chunk', 'verify_fragment', 'verify_phase2_part', 'init_buffer', 'close_per_flow', 'init_operator_buffer', 'init_pool_buffer', 'lease',
  'release_lease', 'close_operator_buffer', 'vp_stage_write', 'vp_vjs', 'vp_deposit', 'vp_flush', 'vp_checkpoint', 'vp_reserve',
  'vp_expire_reservation', 'vp_expire_lease', 'vp_migrate_v1', 'vp_sweep_migrate', 'vp_open_tree', 'vp_init_era', 'vp_config_propose', 'vp_config_apply',
] as const;
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const BY_DISC = new Map<string, string>(NAMES.map((n) => [hex(disc(n)), n]));
const BUDGET = ComputeBudgetProgram.programId.toBase58();
const SYSTEM = SystemProgram.programId.toBase58();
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
 * value_pool/reserve.rs). The other kinds read stored bumps and search none.
 */
export const TRIES = Object.freeze({
  none: 0,
  stage: bumpTriesBound(1),
  receipts: bumpTriesBound(RECEIPTS),
  reserve: bumpTriesBound(0, 2),
  receiptsReserve: bumpTriesBound(RECEIPTS, 2),
});
/** on top of the worst case: 10 % for the cluster's runtime against litesvm's, and at least 3,000 CU */
export const CU_MARGIN = { percent: 10, min: 3_000 } as const;

/**
 * A kind's largest compute without failed bump tries (measured), the failed tries its limit covers, and whether its
 * compute grows with the receipts of a buffer (it creates or closes them: one CPI each).
 */
export interface CuKind { base: number; tries: number; perReceipt?: true }
/**
 * The receipt count of a buffer the bases were measured with. The kinds that create or close receipts get no limit
 * from this table while RECEIPTS differs (a proof shape with other fragments): they ask the runtime default, as before,
 * until they are measured again (test/litesvm/cuLimits.test.ts). A limit below the real compute would fail every
 * flow; no limit only gives up the speed gain.
 */
export const CU_MEASURED_RECEIPTS = 11;
/**
 * The bases: the largest compute less the failed bump tries, rounded up to 100 CU. Measured 2026-11-04 on litesvm with
 * the programs of master 5d2ef286 (built 2026-11-03), 400 instances per kind on random keys, buffers and nullifiers
 * (test/litesvm/cuLimits.test.ts, P01_CU_N=400; privacy-2026-11 logs cu-limits-cu3.json). Each variant's base was
 * the same in every instance, so the failed tries account for all the spread. Measured (largest variant):
 * write_chunk 2,563 (a leased chunk; 1,773 otherwise); vp_stage_write 6,288 (the write that creates the stage, 900
 * bytes; 1,822 after); init_buffer 53,988, with vp_reserve 74,599; vp_reserve 20,761 (fresh; 17,845 taken over,
 * 14,525 own again); lease 56,502, with vp_reserve 77,113; release_lease 11,186; close_per_flow 10,119;
 * vp_expire_reservation 6,072.
 */
export const CU_KINDS: Record<string, CuKind> = {
  write_chunk: { base: 2_600, tries: TRIES.none },
  vp_stage_write: { base: 6_300, tries: TRIES.stage },
  'system.0+init_buffer': { base: 54_000, tries: TRIES.receipts, perReceipt: true },
  'system.0+init_buffer+vp_reserve': { base: 74_600, tries: TRIES.receiptsReserve, perReceipt: true },
  vp_reserve: { base: 20_800, tries: TRIES.reserve },
  lease: { base: 56_600, tries: TRIES.receipts, perReceipt: true },
  'lease+vp_reserve': { base: 77_200, tries: TRIES.receiptsReserve, perReceipt: true },
  release_lease: { base: 11_200, tries: TRIES.none, perReceipt: true },
  close_per_flow: { base: 10_200, tries: TRIES.none, perReceipt: true },
  vp_expire_reservation: { base: 6_100, tries: TRIES.none },
};

/** the limit of a kind: (base + its failed tries) plus the margin, rounded up to 1,000 CU (integers throughout) */
export function cuLimitFor(k: CuKind): number {
  const worst = k.base + PDA_TRY_CU * k.tries;
  const margin = Math.max(Math.ceil((worst * CU_MARGIN.percent) / 100), CU_MARGIN.min);
  return Math.ceil((worst + margin) / 1_000) * 1_000;
}

/** the limits of a table at a receipt count: a kind that grows with the receipts only at the count it was measured with */
export function cuLimitsAt(kinds: Record<string, CuKind>, receipts: number): Record<string, number> {
  return Object.fromEntries(Object.entries(kinds).filter(([, k]) => !k.perReceipt || receipts === CU_MEASURED_RECEIPTS).map(([n, k]) => [n, cuLimitFor(k)]));
}

/** the limit of every kind, by txKind */
export const CU_LIMITS: Record<string, number> = cuLimitsAt(CU_KINDS, RECEIPTS);

/**
 * The instructions of one transaction with its kind's limit first (a SetComputeUnitLimit; a v1 message folds it into
 * its config, chain/txv1.ts). A transaction that already names a limit, or of a kind not in the table, is left as it is.
 */
export function withCuLimit(ixs: TransactionInstruction[]): TransactionInstruction[] {
  const like = ixs.map(ixLike);
  if (namedCuLimit(like) !== null) return ixs;
  const kind = txKind(like);
  if (!Object.prototype.hasOwnProperty.call(CU_LIMITS, kind)) return ixs;
  return [ComputeBudgetProgram.setComputeUnitLimit({ units: CU_LIMITS[kind] }), ...ixs];
}

/** one legacy transaction of one instruction with its kind's limit, signed by its payer (the service's cleanup sends) */
export function signedWithLimit(signer: Keypair, life: { blockhash: string; lastValidBlockHeight: number }, ix: TransactionInstruction): Transaction {
  const tx = new Transaction({ feePayer: signer.publicKey, blockhash: life.blockhash, lastValidBlockHeight: life.lastValidBlockHeight }).add(...withCuLimit([ix]));
  tx.sign(signer);
  return tx;
}
