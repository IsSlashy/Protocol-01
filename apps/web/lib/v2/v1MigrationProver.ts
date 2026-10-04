/**
 * The web app's v1 prover behind migrate_v1 (founder decision 2026-10-04
 * point 4): the C7 proof of a held v1 note of the 0.1, 1 or 10 SOL native
 * pool, bound to the migration PDA, and its upload batch with our v2 relayer
 * as fee payer and buffer authority. The v2 relayer signs the uploads and
 * submits vp_migrate_v1 (pool-core relayer/runner.ts); the client never sends
 * a public v1 withdrawal to anyone.
 */
import { PublicKey, type Connection } from '@solana/web3.js';
import type { V1MigrationProof, V1Prover } from '@protocol-01/pool-core/migrate';
import {
  findPoolV3, goldilocksToLeBytes32, prepareUnshieldV4, type ShieldReceipt,
} from '@/lib/privacy/pool/denominatedPool';
import { buildStarkProofUploadBatch } from '@/lib/privacy/pool/stark';

const CIRCUIT_SPEND = 7;
const MIGRATABLE_SOL = [0.1, 1, 10];

export function createV1MigrationProver(o: { connection: Connection; receiptOf: (noteId: string) => ShieldReceipt | null }): V1Prover {
  return {
    async proveToRecipient(noteId, recipient, relayerKey): Promise<V1MigrationProof> {
      const receipt = o.receiptOf(noteId);
      if (!receipt) throw new Error('no such v1 note on this device');
      const sol = Number(receipt.denomination);
      if (!MIGRATABLE_SOL.includes(sol)) throw new Error('only a v1 note of the 0.1, 1 or 10 SOL pool moves into v2');
      const pool = findPoolV3('SOL', sol);
      if (!pool) throw new Error(`no v1 pool of ${sol} SOL`);
      const prepared = await prepareUnshieldV4(receipt, recipient, pool, o.connection);
      const { transactions, proofBuffer } = buildStarkProofUploadBatch({
        proofBytes: prepared.c7ProofResult.proofBytes, circuitId: CIRCUIT_SPEND,
        publicInputs: prepared.c7ProofResult.publicInputs, proofSize: prepared.c7ProofResult.proofSize,
      }, relayerKey, { closeStaleBufferFirst: true });
      return {
        pool: { denomination: pool.denominationAtomic, pool: pool.poolPDA, tree: pool.treePDA },
        nullifier: Uint8Array.from(goldilocksToLeBytes32(prepared.nullifierGoldilocks)),
        merkleRoot: Uint8Array.from(goldilocksToLeBytes32(prepared.merkleRoot)),
        subtreeRoot: prepared.subtreeRoot, siblings: prepared.siblings, directions: prepared.directions,
        c7Buffer: new PublicKey(proofBuffer), uploads: transactions,
      };
    },
  };
}
