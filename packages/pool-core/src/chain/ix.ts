/**
 * Instructions of the value pool (zk_shielded vp_*, COORD wp8-interface v2) and
 * of the verifier v2 (COORD wp6-interface v1). Anchor: discriminator =
 * sha256("global:<name>")[..8], borsh args.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import {
  ComputeBudgetProgram, PublicKey, SystemProgram, SYSVAR_INSTRUCTIONS_PUBKEY, TransactionInstruction, type AccountMeta,
} from '@solana/web3.js';
import { concat, u32le, u64le, utf8 } from '../felt';
import { BUFFER_BYTES, CHUNK_BYTES, CHUNKS, F, FRAGMENTS, LAST_CHUNK_BYTES, PAYLOAD_BYTES } from '../constants';

export const ZK_SHIELDED = new PublicKey('5oHDafYpAwjBszmUompHeZSh3BEXJfLdSxu9M2kfQcUR');
export const VERIFIER_V2 = new PublicKey('EPxd3hsCPTbyXf5LoDxTz9sd7Tky32oAfP3dgJJUFcmu');
export const VERIFY_CU = 1_400_000;
/**
 * The one compute limit every deposit asks, whatever its door, fee, refund or tree: part of every deposit's look.
 * D9 (founder 2026-11-04), re-measured 2026-11-09 by lane run2 relayer: chain/cuLimits.ts DEPOSIT_KIND, by the rule
 * of fix 8 (cuLimitFor; pinned in test/cuLimits.test.ts). It was 310,000, which a deposit that closes a tree while
 * the queue is empty passes (test/litesvm/depositCu.test.ts, logs/run2/relayer/m03): every such deposit would fail.
 * D36 (founder 2026-11-10): 364,000, the rule over the base 306,700 of the largest shape, the rollover deposit with
 * a transfer back (logs/run2/relayer/rm1-litesvm.log, 2026-11-09); it was 363,000 (D33) over the base 305,900.
 */
export const DEPOSIT_CU = 364_000;
/** forensics pass 3 (2026-10-07): one fixed price on every deposit, so a wallet that adds a price only when none is set leaves the shape uniform (364 lamports at the limit) */
export const DEPOSIT_CU_PRICE_MICROLAMPORTS = 1_000;
/** wp6-interface 22:50, profile V61 (lane ext4): 16 fragment receipts + 4 phase-2 part receipts per buffer */
export const RECEIPTS = 20;
export const PHASE2_PARTS = 4;
/** D12 (lane ext4-2): the aggregate receipt (verifier AGGREGATE_ACCOUNT_BYTES) the pool transaction names instead of the 20 receipts */
export const AGGREGATE_BYTES = 105;
/** its rent [D], mainnet and devnet rent: (128 + 105) x 6,960 = 1,621,680 lamports */
export const AGGREGATE_RENT = (128 + AGGREGATE_BYTES) * 6_960;

export function disc(name: string): Uint8Array {
  return sha256(utf8(`global:${name}`)).slice(0, 8);
}

const w = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: true });
const r = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: false });
const s = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: true, isWritable: true });

/* ---------------- PDAs ---------------- */

const pda = (seeds: Uint8Array[], program = ZK_SHIELDED) => PublicKey.findProgramAddressSync(seeds, program)[0];
export const pdas = {
  config: (era: bigint) => pda([utf8('p01v2-config'), u64le(era)]),
  vault: (era: bigint) => pda([utf8('p01v2-vault'), u64le(era)]),
  pot: (era: bigint) => pda([utf8('p01v2-pot'), u64le(era)]),
  feeReserve: (era: bigint) => pda([utf8('p01v2-fee-reserve'), u64le(era)]),
  acc: (era: bigint) => pda([utf8('p01v2-acc'), u64le(era)]),
  tree: (era: bigint, g: number) => pda([utf8('p01v2-tree'), u64le(era), u32le(g)]),
  stage: (submitter: PublicKey) => pda([utf8('p01v2-stage'), submitter.toBytes()]),
  consumer: () => pda([utf8('p01v2-consumer')]),
  receipt: (buffer: PublicKey, f: number) => pda([utf8('p01v2-rcpt'), buffer.toBytes(), Uint8Array.of(f)], VERIFIER_V2),
  leasedReceipt: (buffer: PublicKey, nonce: bigint, f: number) => pda([utf8('p01v2-lrcpt'), buffer.toBytes(), u64le(nonce), Uint8Array.of(f)], VERIFIER_V2),
  lease: (buffer: PublicKey) => pda([utf8('p01v2-lease'), buffer.toBytes()], VERIFIER_V2),
  aggregate: (buffer: PublicKey) => pda([utf8('p01v2-agg'), buffer.toBytes()], VERIFIER_V2),
  leasedAggregate: (buffer: PublicKey, nonce: bigint) => pda([utf8('p01v2-lagg'), buffer.toBytes(), u64le(nonce)], VERIFIER_V2),
};

/** Addresses a pool transaction names; the keypair accounts come from the config and tree states. */
export interface PoolAccounts {
  /** A live account read includes the funding terms of the current era. */
  netEnvelopeDeposits?: boolean;
  /** D75: the credit beyond the door of this era's envelope deposits (F or 3F); null when this client does not know it. */
  envelopePrepaid?: bigint | null;
  /** Enabled once the era's authority installs its immutable public deposit-fee reserve. */
  feeReserveActive?: boolean;
  era: bigint;
  queue: PublicKey;
  cptable: PublicKey;
  /** nullifier tree of tree g, by g */
  nfTree: (g: number) => PublicKey;
  currentTree: number;
  /** the treasury share of F per VJS (config, founder 2026-10-04 point 19); when not 0 the VJS names the treasury last */
  treasuryShare?: bigint;
  /** the treasury fee on a deposit, basis points (config, founder points 30 and 34); when not 0 the deposit names the treasury last */
  depositFeeBps?: bigint;
  /** run2 relayer: the pool transaction's compute budget in the config's live parameters (P_CULIM, P_CUPRICE) */
  vjsBudget?: VjsBudget;
}

/**
 * The compute budget the pool transaction must name (value_pool/ix.rs compute_budget, step 9 of vp_vjs): exactly one
 * SetComputeUnitLimit equal to P_CULIM and, when P_CUPRICE > 0, exactly one SetComputeUnitPrice equal to it; any
 * other ComputeBudget instruction, or another value, fails the transaction with VJS_BUDGET_ERROR. The same values for
 * every flow of the era until a config apply changes them, so they tell nothing about the payment.
 */
export interface VjsBudget { cuLimit: number; cuPrice: bigint }
/** VpError::ComputeBudget (value_pool/mod.rs, from 9100): the pool transaction's budget differs from the config's */
export const VJS_BUDGET_ERROR = 9133;
/** the budget the config holds at launch (value_pool/mod.rs launch params: P_CULIM 1,400,000, P_CUPRICE 0) */
export const LAUNCH_VJS_BUDGET: VjsBudget = Object.freeze({ cuLimit: VERIFY_CU, cuPrice: 0n });
/** the pool transaction's compute-budget instructions for `b`: the limit, then the price when it is above 0 */
export function vjsBudgetIxs(b: VjsBudget): TransactionInstruction[] {
  return [ComputeBudgetProgram.setComputeUnitLimit({ units: b.cuLimit }), ...(b.cuPrice > 0n ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: b.cuPrice })] : [])];
}
export const sameVjsBudget = (a: VjsBudget, b: VjsBudget): boolean => a.cuLimit === b.cuLimit && a.cuPrice === b.cuPrice;
/** the priority fee a pool transaction with budget `b` pays, in lamports: ceil(limit x price / 1,000,000), charged even when it fails */
export const vjsPriorityFee = (b: VjsBudget): bigint => (BigInt(b.cuLimit) * b.cuPrice + 999_999n) / 1_000_000n;

/** TREASURY_AUTHORITY of programs/zk_shielded/src/fee.rs (rotated 2026-10-04, founder point 11). */
export const TREASURY_AUTHORITY = new PublicKey('9MXYTFcskcyU5G7WGvhBwaNA5jeyg9aM95qjZPNLnLYb');

/* ---------------- value pool ---------------- */

export function vpDeposit(signer: PublicKey, pa: PoolAccounts, door: bigint, x: bigint[]): TransactionInstruction[] {
  return depositInstructions(signer, pa, door, x);
}

/**
 * D75: a door + F era takes vp_deposit_envelope(face, expected fee). A door + 3F era takes
 * vp_deposit_envelope_prepaid(face, expected fee, expected credit), the credit being face + 3F, which the program
 * rechecks. The door + F program does not know the second instruction and refuses it whole, so a door + 3F quote never
 * lands as a door + F note; any other credit is refused here.
 * (Lane program 2026-12-01: the builder of the D75 client lane, v1/received-20261130 envelope-runtime/src/chain/ix.ts,
 * byte for byte; the D75 program refuses each instruction in the other era, DepositCreditChanged 9152.)
 */
export function vpDepositEnvelope(signer: PublicKey, pa: PoolAccounts, face: bigint, expectedFee: bigint, x: bigint[], prepaid: bigint = F): TransactionInstruction[] {
  if (face <= 0n || face > 0xffff_ffff_ffff_ffffn) throw new RangeError('Invalid envelope face');
  if (prepaid !== F && prepaid !== 3n * F) throw new RangeError('Unsupported envelope deposit credit');
  if (face + prepaid > 0xffff_ffff_ffff_ffffn) throw new RangeError('Invalid envelope face');
  return depositInstructions(signer, pa, face, x, expectedFee, prepaid);
}

function depositInstructions(signer: PublicKey, pa: PoolAccounts, door: bigint, x: bigint[], expectedFee?: bigint, prepaid: bigint = F): TransactionInstruction[] {
  if (x.length !== 4) throw new Error('X: 4 limbs');
  if (expectedFee !== undefined && (expectedFee < 0n || expectedFee > 0xffff_ffff_ffff_ffffn)) throw new RangeError('Invalid expected deposit fee');
  const prefix = expectedFee === undefined ? concat(disc('vp_deposit'), u64le(door))
    : prepaid === F ? concat(disc('vp_deposit_envelope'), u64le(door), u64le(expectedFee))
      : concat(disc('vp_deposit_envelope_prepaid'), u64le(door), u64le(expectedFee), u64le(door + prepaid));
  const data = concat(prefix, ...x.map(u64le));
  const keys = [
    s(signer), w(pdas.config(pa.era)), w(pdas.vault(pa.era)), w(pdas.pot(pa.era)), w(pa.queue),
    w(pdas.tree(pa.era, pa.currentTree)), w(pdas.tree(pa.era, pa.currentTree + 1)), r(SYSVAR_INSTRUCTIONS_PUBKEY), r(SystemProgram.programId),
  ];
  if ((expectedFee ?? pa.depositFeeBps ?? 0n) > 0n) {
    keys.push(w(expectedFee !== undefined && pa.feeReserveActive ? pdas.feeReserve(pa.era) : TREASURY_AUTHORITY));
  }
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: DEPOSIT_CU }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: DEPOSIT_CU_PRICE_MICROLAMPORTS }),
    new TransactionInstruction({ programId: ZK_SHIELDED, keys, data: Buffer.from(data) }),
  ];
}

export function vpStageWrite(signer: PublicKey, offset: number, bytes: Uint8Array): TransactionInstruction {
  const data = concat(disc('vp_stage_write'), u32le(offset), u32le(bytes.length), bytes);
  return new TransactionInstruction({ programId: ZK_SHIELDED, keys: [s(signer), w(pdas.stage(signer)), r(SystemProgram.programId)], data: Buffer.from(data) });
}

export interface VjsAccounts {
  submitter: PublicKey;
  pa: PoolAccounts;
  g: number;
  /** recipient of an exit; any account (the submitter) when v_out = 0 */
  recipient: PublicKey;
  buffer: PublicKey;
  rentTo: PublicKey;
  /** D12: the aggregate receipt of the buffer (aggregateOf), written by aggregate_receipts after the 20 verify transactions */
  aggregate: PublicKey;
  leaseRecord?: PublicKey;
  /** WP10c: the two nullifier reservations of this submitter (chain/operator.ts reservationPda), after the lease record */
  reservations?: readonly PublicKey[];
}

/**
 * The pool transaction: its compute budget (run2 relayer: the config's, `budget` or else a.pa.vjsBudget, else the
 * launch values; a bare number is a limit with no price), then vp_vjs.
 */
export function vpVjs(a: VjsAccounts, budget?: number | VjsBudget): TransactionInstruction[] {
  const b: VjsBudget = typeof budget === 'number' ? { cuLimit: budget, cuPrice: 0n } : budget ?? a.pa.vjsBudget ?? LAUNCH_VJS_BUDGET;
  const era = a.pa.era;
  const keys: AccountMeta[] = [
    s(a.submitter), w(pdas.config(era)), w(pdas.vault(era)), w(pdas.pot(era)), w(a.pa.queue), r(a.pa.cptable), w(pdas.acc(era)),
    w(pdas.tree(era, a.g)), w(a.pa.nfTree(a.g)), w(pdas.tree(era, a.pa.currentTree)), w(pdas.tree(era, a.pa.currentTree + 1)),
    w(pdas.stage(a.submitter)), w(a.recipient), r(SYSVAR_INSTRUCTIONS_PUBKEY), r(VERIFIER_V2), w(a.buffer), w(a.rentTo), r(pdas.consumer()),
    w(a.aggregate),
  ];
  if (a.leaseRecord) keys.push(w(a.leaseRecord));
  for (const k of a.reservations ?? []) keys.push(w(k));
  if ((a.pa.treasuryShare ?? 0n) > 0n) keys.push(w(TREASURY_AUTHORITY));
  return [...vjsBudgetIxs(b), new TransactionInstruction({ programId: ZK_SHIELDED, keys, data: Buffer.from(disc('vp_vjs')) })];
}

/* ---------------- verifier v2 ---------------- */

/** Per-flow tx A: CreateAccount of the 232,896-byte buffer (top level) + init_buffer creating the 20 receipts. */
export function initPerFlowBuffer(authority: PublicKey, buffer: PublicKey, rentLamports: number): TransactionInstruction[] {
  const create = SystemProgram.createAccount({ fromPubkey: authority, newAccountPubkey: buffer, lamports: rentLamports, space: BUFFER_BYTES, programId: VERIFIER_V2 });
  const receipts = Array.from({ length: RECEIPTS }, (_, f) => w(pdas.receipt(buffer, f)));
  const init = new TransactionInstruction({
    programId: VERIFIER_V2,
    keys: [s(authority), { pubkey: buffer, isSigner: true, isWritable: true }, r(SystemProgram.programId), ...receipts],
    data: Buffer.from(disc('init_buffer')),
  });
  return [create, init];
}

/**
 * close_per_flow: an abandoned per-flow flow; the buffer and what it holds close, all rent back to the authority. It
 * holds its 20 receipts until the aggregation and its aggregate after it (D12: never both); `aggregated` picks which.
 */
export function closePerFlow(authority: PublicKey, buffer: PublicKey, aggregated = false): TransactionInstruction {
  return new TransactionInstruction({ programId: VERIFIER_V2, keys: [s(authority), w(buffer), ...heldOf(buffer, undefined, aggregated).map(w)], data: Buffer.from(disc('close_per_flow')) });
}

/** D12: the aggregate receipt of a buffer (per-flow, or leased of the live nonce) */
export function aggregateOf(buffer: PublicKey, nonce?: bigint): PublicKey {
  return nonce === undefined ? pdas.aggregate(buffer) : pdas.leasedAggregate(buffer, nonce);
}

/** D12: what a flow's buffer holds besides itself, for the close paths: its aggregate once aggregated, else its 20 receipts */
export function heldOf(buffer: PublicKey, nonce: bigint | undefined, aggregated: boolean): PublicKey[] {
  return aggregated ? [aggregateOf(buffer, nonce)] : receiptsOf(buffer, nonce);
}

/**
 * D12 (founder 2026-11-04, option c): aggregate_receipts, one transaction after the 16 fragments and 4 parts. The
 * verifier reads the 20 receipts as finalize did, writes the aggregate (rent from `payer`), and closes the 20
 * receipts to `payer` (their rent comes back inside the flow). `payer` MUST be the buffer authority or the live
 * lessee. A legacy transaction: 26 keys, no lookup table needed.
 */
export function aggregateReceipts(payer: PublicKey, buffer: PublicKey, lease?: { record: PublicKey; nonce: bigint }): TransactionInstruction {
  const keys = [s(payer), r(buffer), w(aggregateOf(buffer, lease?.nonce)), r(SystemProgram.programId), ...receiptsOf(buffer, lease?.nonce).map(w)];
  if (lease) keys.push(r(lease.record));
  return new TransactionInstruction({ programId: VERIFIER_V2, keys, data: Buffer.from(disc('aggregate_receipts')) });
}

export function chunkBytes(payload: Uint8Array, chunk: number): Uint8Array {
  if (payload.length !== PAYLOAD_BYTES) throw new Error(`payload ${payload.length} bytes, expected ${PAYLOAD_BYTES}`);
  const len = chunk === CHUNKS - 1 ? LAST_CHUNK_BYTES : CHUNK_BYTES;
  return payload.slice(CHUNK_BYTES * chunk, CHUNK_BYTES * chunk + len);
}

export function writeChunk(signer: PublicKey, buffer: PublicKey, chunk: number, data: Uint8Array, leaseRecord?: PublicKey): TransactionInstruction {
  const keys = [s(signer), w(buffer)];
  if (leaseRecord) keys.push(r(leaseRecord));
  return new TransactionInstruction({ programId: VERIFIER_V2, keys, data: Buffer.from(concat(disc('write_chunk'), Uint8Array.of(chunk), u32le(data.length), data)) });
}

export function verifyFragment(payer: PublicKey, buffer: PublicKey, receipt: PublicKey, digest: Uint8Array, fragment: number, leaseRecord?: PublicKey): TransactionInstruction[] {
  if (digest.length !== 32) throw new Error('digest: 32 bytes');
  const keys = [s(payer), r(buffer), w(receipt)];
  if (leaseRecord) keys.push(r(leaseRecord));
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: VERIFY_CU }),
    new TransactionInstruction({ programId: VERIFIER_V2, keys, data: Buffer.from(concat(disc('verify_fragment'), digest, Uint8Array.of(fragment))) }),
  ];
}

/** verify_phase2_part (wp6 22:50): payer MUST be the buffer authority or the live lessee; submitter = the pool tx signer. */
export function verifyPhase2Part(payer: PublicKey, buffer: PublicKey, publicInputs: readonly bigint[], submitter: PublicKey, part: number, leaseRecord?: PublicKey, nonce?: bigint): TransactionInstruction[] {
  if (publicInputs.length !== 40) throw new Error('40 public inputs');
  if (part < 0 || part >= PHASE2_PARTS) throw new Error('part < 4');
  const receipt = leaseRecord ? pdas.leasedReceipt(buffer, nonce ?? 0n, FRAGMENTS + part) : pdas.receipt(buffer, FRAGMENTS + part);
  const keys = [s(payer), r(buffer), w(receipt)];
  if (leaseRecord) keys.push(r(leaseRecord));
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: VERIFY_CU }),
    new TransactionInstruction({ programId: VERIFIER_V2, keys, data: Buffer.from(concat(disc('verify_phase2_part'), ...publicInputs.map(u64le), submitter.toBytes(), Uint8Array.of(part))) }),
  ];
}

/** The receipts a pool tx names, in order f = 0..19 (per-flow or leased of the live nonce). */
export function receiptsOf(buffer: PublicKey, nonce?: bigint): PublicKey[] {
  return Array.from({ length: RECEIPTS }, (_, f) => (nonce === undefined ? pdas.receipt(buffer, f) : pdas.leasedReceipt(buffer, nonce, f)));
}

/* ---------------- migrate_v1 (wp8-interface 11; founder 2026-10-04 point 4: the 0.1, 1 and 10 SOL pools) ---------------- */

export const MIGRATE_CU = 600_000;
/** The v1 native-SOL pool a v1 note sits in (its PDAs come from the web app's v1 pool table). */
export interface V1PoolRef { denomination: bigint; pool: PublicKey; tree: PublicKey }

export const v1Pdas = {
  nullifierRecord: (pool: PublicKey, nullifier: Uint8Array) => pda([utf8('nullifier'), pool.toBytes(), nullifier]),
  feeEscrow: (pool: PublicKey) => pda([utf8('fee_escrow'), pool.toBytes()]),
};

/** recipient of the C7 proof and of the migration: PDA("P01/v2/migrate", u64le(era), X as 4 u64le limbs) under zk_shielded */
export function migrationPda(era: bigint, x: Uint8Array): PublicKey {
  if (x.length !== 32) throw new Error('X: 32 bytes');
  return pda([utf8('P01/v2/migrate'), u64le(era), x]);
}

export interface MigrateArgs {
  nullifier: Uint8Array; merkleRoot: Uint8Array; subtreeRoot: bigint; siblings: bigint[]; directions: number[];
  era: bigint; x: Uint8Array;
}

/**
 * vp_migrate_v1: the v1 unshield_denominated_stark_v4 accounts (token program,
 * pool vault and recipient token account passed as the program id: none), the
 * migration PDA as remaining[0], then config, vault, pot, queue, current tree,
 * next tree and the instructions sysvar: 18 accounts. Signer = the C7 buffer
 * authority (our relayer).
 */
export function vpMigrateV1(payer: PublicKey, v1: V1PoolRef, c7Buffer: PublicKey, pa: PoolAccounts, a: MigrateArgs): TransactionInstruction[] {
  if (a.nullifier.length !== 32 || a.merkleRoot.length !== 32) throw new Error('nullifier and root: 32 bytes');
  if (a.siblings.length !== a.directions.length) throw new Error('siblings and directions');
  const mig = migrationPda(a.era, a.x);
  const vec64 = concat(u32le(a.siblings.length), ...a.siblings.map(u64le));
  const vec8 = concat(u32le(a.directions.length), Uint8Array.from(a.directions));
  const data = concat(disc('vp_migrate_v1'), a.nullifier, a.merkleRoot, u64le(a.subtreeRoot), vec64, vec8, mig.toBytes(), u64le(a.era), a.x);
  const keys: AccountMeta[] = [
    s(payer), w(v1.pool), r(v1.tree), w(v1Pdas.nullifierRecord(v1.pool, a.nullifier)), r(c7Buffer), r(SystemProgram.programId),
    r(ZK_SHIELDED), r(ZK_SHIELDED), r(ZK_SHIELDED), w(v1Pdas.feeEscrow(v1.pool)),
    w(mig), w(pdas.config(a.era)), w(pdas.vault(a.era)), w(pdas.pot(a.era)), w(pa.queue),
    w(pdas.tree(a.era, pa.currentTree)), w(pdas.tree(a.era, pa.currentTree + 1)), r(SYSVAR_INSTRUCTIONS_PUBKEY),
  ];
  return [ComputeBudgetProgram.setComputeUnitLimit({ units: MIGRATE_CU }), new TransactionInstruction({ programId: ZK_SHIELDED, keys, data: Buffer.from(data) })];
}

/* ---------------- sweep_migrate (wp8-interface 12; founder 2026-10-04 points 4 and 25) ---------------- */

/** WP8 measured 306,008 CU on litesvm (wp8-interface 12) */
export const SWEEP_CU = 400_000;
/** What the v1 unshield pays its recipient for a 10, 1 and 0.1 SOL note (denomination minus 0.5%), largest first (migrate.rs SWEEP_P). */
export const SWEEP_PAYOUTS: readonly bigint[] = [9_950_000_000n, 995_000_000n, 99_500_000n];

/** The payout one sweep_migrate takes from a PDA holding `held` lamports, or null when it holds less than the smallest. */
export function sweepPayout(held: bigint): bigint | null {
  return SWEEP_PAYOUTS.find((a) => held >= a) ?? null;
}

/**
 * vp_sweep_migrate(era, X): [signer, config, vault, pot, queue, current tree, next tree (all of the CURRENT era pa.era),
 * migration PDA of (era, X), instructions sysvar, system]. era is the PDA's own era, at most the current one.
 */
export function vpSweepMigrate(signer: PublicKey, pa: PoolAccounts, era: bigint, x: Uint8Array): TransactionInstruction[] {
  if (x.length !== 32) throw new Error('X: 32 bytes');
  if (era > pa.era) throw new Error('sweep: the PDA era is above the current era');
  const data = concat(disc('vp_sweep_migrate'), u64le(era), x);
  const e = pa.era;
  const keys = [
    s(signer), w(pdas.config(e)), w(pdas.vault(e)), w(pdas.pot(e)), w(pa.queue), w(pdas.tree(e, pa.currentTree)), w(pdas.tree(e, pa.currentTree + 1)),
    w(migrationPda(era, x)), r(SYSVAR_INSTRUCTIONS_PUBKEY), r(SystemProgram.programId),
  ];
  return [ComputeBudgetProgram.setComputeUnitLimit({ units: SWEEP_CU }), new TransactionInstruction({ programId: ZK_SHIELDED, keys, data: Buffer.from(data) })];
}

/** The pool's static addresses for its lookup table (one per era; a claim's v0 pool transaction loads them). */
export function poolLookupAddresses(pa: PoolAccounts): PublicKey[] {
  const e = pa.era;
  return [
    pdas.config(e), pdas.vault(e), pdas.pot(e), pdas.acc(e), pa.queue, pa.cptable, pdas.consumer(), VERIFIER_V2, SYSVAR_INSTRUCTIONS_PUBKEY,
    ...Array.from({ length: 4 }, (_, k) => pdas.tree(e, pa.currentTree + k)), ...Array.from({ length: 4 }, (_, k) => pa.nfTree(pa.currentTree + k)),
  ];
}

/* ---------------- claims: the Ed25519 precompile instruction (SD 7.3 step 4, WP8 claim_sig) ---------------- */

export const ED25519_PROGRAM = new PublicKey('Ed25519SigVerify111111111111111111111111111');

/** One signature with its key and its 32-byte message inside the instruction itself (every instruction index u16::MAX). */
export function ed25519Ix(pk: Uint8Array, sig: Uint8Array, msg: Uint8Array): TransactionInstruction {
  if (pk.length !== 32 || sig.length !== 64 || msg.length !== 32) throw new Error('ed25519: key 32, signature 64, message 32 bytes');
  const PK = 16;
  const SIG = PK + 32;
  const MSG = SIG + 64;
  const head = new Uint8Array(16);
  const dv = new DataView(head.buffer);
  head[0] = 1;
  [SIG, 0xffff, PK, 0xffff, MSG, 32, 0xffff].forEach((v, i) => dv.setUint16(2 + 2 * i, v, true));
  return new TransactionInstruction({ programId: ED25519_PROGRAM, keys: [], data: Buffer.from(concat(head, pk, sig, msg)) });
}
