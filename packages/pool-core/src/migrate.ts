/**
 * migrate_v1 (founder decision 2026-10-04 point 4): a v1 note the user holds,
 * in the 0.1, 1 or 10 SOL native pool, pays only by moving into v2 first. The
 * wallet draws a fresh v2 deposit note X (everlasting secrets), writes it to
 * its backups, has the v1 prover make the C7 proof bound to PDA(era, X), and
 * hands our relayer the request: the relayer uploads the C7 proof as the
 * buffer authority and submits vp_migrate_v1, which consumes the v1 note and
 * queues S_262(denomination, a, 1, seq, X). The residual is shown first.
 */
import { PublicKey, Transaction } from '@solana/web3.js';
import { concat, fromHex, limbsCanonical, readU64le, toHex, u64le } from './felt';
import { V1_POOL_DENOMINATIONS } from './constants';
import { migrationPda, sweepPayout, type MigrateArgs, type V1PoolRef } from './chain/ix';

/** The v1 verifier program (C7 proof buffers): the only program an upload transaction may call, with ComputeBudget. */
export const V1_VERIFIER = new PublicKey('DGY37k3Jt7cbrfNa9rxyLZVcFB7S7A2NqtVpkh9fWQvs');
const COMPUTE_BUDGET = new PublicKey('ComputeBudget111111111111111111111111111111');

/** What the v1 prover of the web app returns for a note, bound to `recipient` (the migration PDA). */
export interface V1MigrationProof {
  pool: V1PoolRef;
  nullifier: Uint8Array; merkleRoot: Uint8Array; subtreeRoot: bigint; siblings: bigint[]; directions: number[];
  /** the C7 buffer (the v1 verifier PDA of the relayer key) and its upload transactions, unsigned, fee payer = the relayer */
  c7Buffer: PublicKey;
  uploads: Transaction[];
}

export interface V1Prover {
  proveToRecipient(noteId: string, recipient: PublicKey, relayerKey: PublicKey): Promise<V1MigrationProof>;
}

export interface MigrationRequest { pool: V1PoolRef; args: MigrateArgs; c7Buffer: PublicKey; uploads: Transaction[] }

export function encodeMigration(m: MigrationRequest): Uint8Array {
  const j = {
    v: 1, denomination: m.pool.denomination.toString(), pool: m.pool.pool.toBase58(), tree: m.pool.tree.toBase58(),
    nullifier: toHex(m.args.nullifier), merkleRoot: toHex(m.args.merkleRoot), subtreeRoot: m.args.subtreeRoot.toString(),
    siblings: m.args.siblings.map(String), directions: m.args.directions, era: m.args.era.toString(), x: toHex(m.args.x),
    c7Buffer: m.c7Buffer.toBase58(),
    uploads: m.uploads.map((t) => Buffer.from(t.serialize({ requireAllSignatures: false, verifySignatures: false })).toString('base64')),
  };
  return new TextEncoder().encode(JSON.stringify(j));
}

/** The upload transactions one migration may make our relayer pay for: a real C7 batch is about 100 (1,000-byte
 * legacy chunks of the proof, its resizes, init and finalize; WP10 devnet finding, 64 refused it). */
export const MAX_MIGRATION_UPLOADS = 160;

export function decodeMigration(b: Uint8Array): MigrationRequest {
  const j = JSON.parse(new TextDecoder().decode(b));
  if (j.v !== 1 || !Array.isArray(j.uploads) || j.uploads.length > MAX_MIGRATION_UPLOADS) throw new Error('migration request');
  return {
    pool: { denomination: BigInt(j.denomination), pool: new PublicKey(j.pool), tree: new PublicKey(j.tree) },
    args: {
      nullifier: fromHex(j.nullifier), merkleRoot: fromHex(j.merkleRoot), subtreeRoot: BigInt(j.subtreeRoot),
      siblings: (j.siblings as string[]).map(BigInt), directions: j.directions as number[], era: BigInt(j.era), x: fromHex(j.x),
    },
    c7Buffer: new PublicKey(j.c7Buffer),
    uploads: (j.uploads as string[]).map((t) => Transaction.from(Buffer.from(t, 'base64'))),
  };
}

export type MigrationFailure = 'denomination' | 'era' | 'shape' | 'upload-program' | 'upload-payer' | 'upload-fee' | 'nullifier';

/**
 * Audit 2026-12-04 (R-1): the only ComputeBudget instruction an upload may carry is SetComputeUnitLimit (tag 2 and a
 * u32, 5 bytes), which is what the v1 prover of the web app writes. SetComputeUnitPrice (tag 3) and the deprecated
 * RequestUnits (tag 0, it carries an additional fee) let the sender of the request choose the priority fee of a
 * transaction our relayer signs as fee payer: up to the whole balance of the key in one transaction.
 */
function isCuLimitOnly(data: Uint8Array): boolean {
  return data.length === 5 && data[0] === 2;
}

/** The relayer's checks before it signs anything: the pool, the era, the shapes, and upload transactions that only touch the v1 verifier. */
export function checkMigration(m: MigrationRequest, relayerKey: PublicKey, era: bigint, landedOrInFlight: Set<string>): MigrationFailure[] {
  const f: MigrationFailure[] = [];
  if (!V1_POOL_DENOMINATIONS.includes(m.pool.denomination)) f.push('denomination');
  if (m.args.era !== era) f.push('era');
  if (m.args.nullifier.length !== 32 || m.args.merkleRoot.length !== 32 || m.args.x.length !== 32 || m.args.siblings.length !== m.args.directions.length || m.args.siblings.length > 16) f.push('shape');
  for (const t of m.uploads) {
    if (!t.feePayer?.equals(relayerKey)) f.push('upload-payer');
    // R-1: an upload does something for the migration (one verifier instruction at least); a transaction of
    // ComputeBudget instructions alone only spends the relayer's fee
    if (!t.instructions.some((ix) => ix.programId.equals(V1_VERIFIER))) f.push('upload-program');
    for (const ix of t.instructions) {
      if (ix.programId.equals(COMPUTE_BUDGET)) { if (!isCuLimitOnly(ix.data)) f.push('upload-fee'); }
      else if (!ix.programId.equals(V1_VERIFIER)) f.push('upload-program');
      // the relayer signs only as the buffer authority and fee payer
      for (const k of ix.keys) if (k.isSigner && !k.pubkey.equals(relayerKey)) f.push('upload-payer');
    }
  }
  if (landedOrInFlight.has(toHex(m.args.nullifier))) f.push('nullifier');
  return [...new Set(f)];
}

/* ---------------- sweep_migrate (founder 2026-10-04 points 4 and 25) ---------------- */

/**
 * A request to sweep the migration PDA of (era, X): it lands a v1 payout that reached the PDA by the ordinary
 * v1 unshield (a front-run of the public C7 proof, SD 7.4) as X's v2 note. It carries only what the migrate
 * request already carried (era and X), in a fixed 40-byte body: era u64 LE, X 32 bytes.
 */
export interface SweepRequest { era: bigint; x: Uint8Array }
export const SWEEP_BYTES = 40;

export function encodeSweep(s: SweepRequest): Uint8Array {
  if (s.x.length !== 32) throw new Error('X: 32 bytes');
  return concat(u64le(s.era), s.x);
}

export function decodeSweep(b: Uint8Array): SweepRequest {
  if (b.length !== SWEEP_BYTES) throw new Error('sweep request');
  return { era: readU64le(b, 0), x: b.slice(8, 40) };
}

export type SweepFailure = 'era' | 'x' | 'low';

/** The relayer's checks before it signs a sweep: the PDA's era at most the current one, canonical X limbs, at least one v1 payout held. */
export function checkSweep(s: SweepRequest, era: bigint, held?: bigint): SweepFailure[] {
  const f: SweepFailure[] = [];
  if (s.era > era) f.push('era');
  if (s.x.length !== 32 || !limbsCanonical(s.x)) f.push('x');
  if (held !== undefined && sweepPayout(held) === null) f.push('low');
  return f;
}

export { migrationPda };
