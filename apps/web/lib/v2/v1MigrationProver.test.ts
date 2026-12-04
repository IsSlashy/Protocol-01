/**
 * WP10 devnet finding (2026-10-05, liveDevnetMigrateV1): a real 0.1 SOL v1 note was refused "only a v1 note of
 * the 0.1, 1 or 10 SOL pool moves into v2" because the prover read the receipt's denomination, which is in
 * lamports, as SOL. A receipt shaped like the worker's: denomination in lamports, denominationHuman in SOL.
 */
import { describe, expect, it } from 'vitest';
import { Keypair, type Connection } from '@solana/web3.js';
import { createV1MigrationProver } from './v1MigrationProver';
import type { ShieldReceipt } from '@/lib/privacy/pool/denominatedPool';

const offline = new Proxy({}, { get: () => () => { throw new Error('offline-test: the prover reached the chain'); } }) as unknown as Connection;
const receipt = (lamports: bigint, human: number) => ({
  secret: 1n, nullifierPreimage: 2n, noteBlinding: 3n, tokenMint: 0n, commitment: 4n, leafIndex: 82,
  denomination: lamports, pool: 'x', token: 'SOL', denominationHuman: human, shieldedAt: 0,
}) as unknown as ShieldReceipt;

describe('the v1 migration prover reads the pool from the receipt', () => {
  it('a 0.1 SOL note (100,000,000 lamports) is a migratable pool: the prover goes on to the chain', async () => {
    const p = createV1MigrationProver({ connection: offline, receiptOf: () => receipt(100_000_000n, 0.1) });
    // offline, the prover fails at its first chain access; what matters is that the pool check let it get there
    const err = await p.proveToRecipient('0.1:82', Keypair.generate().publicKey, Keypair.generate().publicKey).then(() => null, (e: Error) => e);
    expect(err).not.toBeNull();
    expect(err!.message).not.toMatch(/0\.1, 1 or 10 SOL|no v1 pool/);
  });
  it('a 100 SOL note is refused before any chain read', async () => {
    const p = createV1MigrationProver({ connection: offline, receiptOf: () => receipt(100_000_000_000n, 100) });
    await expect(p.proveToRecipient('100:3', Keypair.generate().publicKey, Keypair.generate().publicKey)).rejects.toThrow(/0\.1, 1 or 10 SOL/);
  });
});

describe('the migration uploads close a stale C7 buffer only when one exists (WP10 devnet finding: 3012 on the first upload)', () => {
  it('no buffer on chain: the batch starts with the init, not a close of a missing account', async () => {
    const { migrationUploads } = await import('./v1MigrationProver');
    const relayer = Keypair.generate().publicKey;
    const proof = { proofBytes: new Uint8Array(3_000), publicInputs: [], proofSize: 3_000 };
    const fresh = migrationUploads(proof, relayer, false);
    const stale = migrationUploads(proof, relayer, true);
    expect(stale.transactions.length).toBe(fresh.transactions.length + 1);
    expect(fresh.proofBuffer.equals(stale.proofBuffer)).toBe(true);
    // the extra first transaction of the stale case is the close; the fresh batch starts like the stale one's second
    expect(Buffer.from(fresh.transactions[0].instructions[0].data).equals(Buffer.from(stale.transactions[1].instructions[0].data))).toBe(true);
  });
  it('the prover reads the chain for the C7 buffer: none there, no close first; one there, the close first (verify:wp10:r3 W2)', async () => {
    const { migrationBatch, migrationUploads } = await import('./v1MigrationProver');
    const relayer = Keypair.generate().publicKey;
    const proof = { proofBytes: new Uint8Array(3_000), publicInputs: [], proofSize: 3_000 };
    const asked: string[] = [];
    const chain = (exists: boolean) => ({ getAccountInfo: async (k: { toBase58(): string }) => { asked.push(k.toBase58()); return exists ? { lamports: 1, data: Buffer.alloc(0), owner: relayer, executable: false } : null; } }) as unknown as Connection;
    const fresh = migrationUploads(proof, relayer, false);
    const none = await migrationBatch({ connection: chain(false) }, proof, relayer);
    expect(none.transactions.length).toBe(fresh.transactions.length);
    expect(Buffer.from(none.transactions[0].instructions[0].data).equals(Buffer.from(fresh.transactions[0].instructions[0].data))).toBe(true);
    const left = await migrationBatch({ connection: chain(true) }, proof, relayer);
    expect(left.transactions.length).toBe(fresh.transactions.length + 1);
    expect(asked).toEqual([none.proofBuffer.toBase58(), none.proofBuffer.toBase58()]);
  });
});

describe('audit 2026-12-04 R-1: the upload batch the prover writes still passes the relayer checks', () => {
  it('fresh or after a stale buffer, with and without resizes: one verifier instruction in each upload, no ComputeBudget but the limit, through the request round trip', async () => {
    const { migrationUploads } = await import('./v1MigrationProver');
    const { checkMigration, decodeMigration, encodeMigration } = await import('@protocol-01/pool-core/migrate');
    const relayer = Keypair.generate().publicKey;
    // 3,000 bytes fit the first allocation; 60,000 need resizes (MAX_INIT_SIZE 10,240 in lib/privacy/pool/stark.ts)
    for (const size of [3_000, 60_000]) {
      for (const stale of [false, true]) {
        const { transactions, proofBuffer } = migrationUploads({ proofBytes: new Uint8Array(size), publicInputs: [], proofSize: size }, relayer, stale);
        const m = {
          pool: { denomination: 1_000_000_000n, pool: Keypair.generate().publicKey, tree: Keypair.generate().publicKey },
          c7Buffer: proofBuffer, uploads: transactions,
          args: { nullifier: new Uint8Array(32), merkleRoot: new Uint8Array(32), subtreeRoot: 0n, siblings: [], directions: [], era: 2n, x: new Uint8Array(32) },
        };
        expect(checkMigration(decodeMigration(encodeMigration(m)), relayer, 2n, new Set()), `${size} bytes, stale ${stale}`).toEqual([]);
      }
    }
  });
});
