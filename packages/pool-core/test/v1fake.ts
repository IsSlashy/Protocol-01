/** A stand-in for the web app's v1 prover (C7 proof bound to a recipient): test code only. */
import { ComputeBudgetProgram, Keypair, PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js';
import { V1_VERIFIER, type V1MigrationProof, type V1Prover } from '../src/migrate.js';
import { platformCsprng, randomBytes } from '../src/rng.js';

export const V1_POOLS = new Map<bigint, { pool: PublicKey; tree: PublicKey }>(
  [100_000_000n, 1_000_000_000n, 10_000_000_000n, 500_000_000n].map((d) => [d, { pool: Keypair.generate().publicKey, tree: Keypair.generate().publicKey }]),
);

export function fakeV1Prover(notes: () => { id: string; lamports: bigint }[], seen: { recipient: PublicKey; at: number }[] = [], onProve?: () => void): V1Prover {
  return {
    async proveToRecipient(noteId, recipient, relayerKey): Promise<V1MigrationProof> {
      seen.push({ recipient, at: performance.now() });
      onProve?.();
      const n = notes().find((x) => x.id === noteId);
      if (!n) throw new Error('no such v1 note');
      const p = V1_POOLS.get(n.lamports)!;
      const c7Buffer = PublicKey.findProgramAddressSync([new TextEncoder().encode('proof_buffer'), relayerKey.toBytes(), Uint8Array.of(7)], V1_VERIFIER)[0];
      const t = new Transaction({ feePayer: relayerKey, blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 0 });
      t.add(
        ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
        new TransactionInstruction({ programId: V1_VERIFIER, keys: [{ pubkey: relayerKey, isSigner: true, isWritable: true }, { pubkey: c7Buffer, isSigner: false, isWritable: true }], data: Buffer.from(randomBytes(platformCsprng, 64)) }),
      );
      return {
        pool: { denomination: n.lamports, ...p }, nullifier: randomBytes(platformCsprng, 32), merkleRoot: randomBytes(platformCsprng, 32), subtreeRoot: 5n,
        siblings: [1n, 2n, 3n, 4n], directions: [0, 1, 0, 1], c7Buffer, uploads: [t],
      };
    },
  };
}
