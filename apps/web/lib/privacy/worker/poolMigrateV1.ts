/**
 * migrate_v1 inside the privacy worker (founder 2026-10-04 point 4): the C7 proof of a held v1 note of the 0.1, 1 or
 * 10 SOL native pool, bound to the migration PDA, with its upload batch (fee payer and buffer authority = our v2
 * relayer). The note's secrets never leave the worker; the answer carries only the public proof inputs and the
 * unsigned uploads, serialized for postMessage.
 */
import { PublicKey } from '@solana/web3.js';
import { createV1MigrationProver } from '@/lib/v2/v1MigrationProver';
import type { PoolToken } from '@/lib/privacy/pool/denominatedPool';

export interface PoolMigrateV1ProveRequest {
  kind: 'poolMigrateV1Prove';
  meta: string;
  token: PoolToken;
  denomination: number;
  leafIndex: number;
  encryptedNotes?: string[];
  /** the migration PDA (era, X), base58 */
  recipient: string;
  /** our v2 relayer's key (fee payer of the uploads), base58 */
  relayerKey: string;
}

export interface PoolMigrateV1ProveResponse {
  kind: 'poolMigrateV1Prove';
  denomination: string;
  pool: string;
  tree: string;
  nullifier: Uint8Array;
  merkleRoot: Uint8Array;
  subtreeRoot: string;
  siblings: string[];
  directions: number[];
  c7Buffer: string;
  /** unsigned upload transactions, base64 of the wire bytes */
  uploads: string[];
}

type Locate = (req: { meta: string; token: PoolToken; denomination: number; leafIndex: number; encryptedNotes?: string[] }) => Promise<{
  conn: import('@solana/web3.js').Connection;
  note: { receipt: import('@/lib/privacy/pool/denominatedPool').ShieldReceipt };
}>;

export async function handlePoolMigrateV1Prove(req: PoolMigrateV1ProveRequest, locate: Locate): Promise<PoolMigrateV1ProveResponse> {
  if (req.token !== 'SOL') throw new Error('only a SOL note moves into the value pool');
  const { conn, note } = await locate(req);
  const prover = createV1MigrationProver({ connection: conn, receiptOf: () => note.receipt });
  const p = await prover.proveToRecipient(`${req.denomination}:${req.leafIndex}`, new PublicKey(req.recipient), new PublicKey(req.relayerKey));
  return {
    kind: 'poolMigrateV1Prove',
    denomination: p.pool.denomination.toString(),
    pool: p.pool.pool.toBase58(),
    tree: p.pool.tree.toBase58(),
    nullifier: p.nullifier,
    merkleRoot: p.merkleRoot,
    subtreeRoot: p.subtreeRoot.toString(),
    siblings: p.siblings.map(String),
    directions: p.directions,
    c7Buffer: p.c7Buffer.toBase58(),
    uploads: p.uploads.map((tx) => Buffer.from(tx.serialize({ requireAllSignatures: false, verifySignatures: false })).toString('base64')),
  };
}
