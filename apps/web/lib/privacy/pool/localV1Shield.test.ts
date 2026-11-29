/**
 * Local-only legacy shielding. Set P01_V1_SHIELD_SBF=1 and provide the bridge,
 * pool and V1 verifier binaries via the three paths below. From apps/web run
 * vitest run -c vitest.pool.config.mts lib/privacy/pool/localV1Shield.test.ts.
 * Uses the real web prover and SBF programs. LiteSVM's test bridge omits wire
 * signature verification; it executes the actual program instructions.
 */
import { randomBytes, createHash } from 'node:crypto';
import { access } from 'node:fs/promises';
import {
  Connection,
  Keypair,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  Transaction,
  TransactionInstruction,
  type TransactionConfirmationStrategy,
} from '@solana/web3.js';
import { expect, it, vi } from 'vitest';
import { Bridge, startShim } from '../../../../../packages/pool-core/test/litesvm/shim';
import { DEFAULT_STARK_VERIFIER_PROGRAM_ID } from '../../../../../packages/stark-prover/src/types';
import { initStarkWasm } from '@protocol-01/stark-prover/wasm-loader';
import { starkProver } from './starkProver';
import { STARK_WASM_BASE64 } from './starkWasmData';
import {
  deriveFeeEscrowPDA,
  findPoolV3,
  goldilocksToLeBytes32,
  parsePoolV3Account,
  prepareShieldInsert,
  shieldV3,
  ZK_SHIELDED_PROGRAM_ID,
} from './denominatedPool';

it.skipIf(process.env.P01_V1_SHIELD_SBF !== '1')(
  'verifies a real C6 proof and deposits one historical 1 SOL note',
  async () => {
    const bridgePath = process.env.P01_LITESVM_BRIDGE;
    const poolProgram = process.env.P01_ZK_SO;
    const verifierProgram = process.env.P01_VERIFIER_V1_SO;
    if (!bridgePath || !poolProgram || !verifierProgram)
      throw new Error('Set P01_LITESVM_BRIDGE, P01_ZK_SO and P01_VERIFIER_V1_SO.');
    await Promise.all([bridgePath, poolProgram, verifierProgram].map((path) => access(path)));
    // Node has no browser worker. Run the shipped WASM on the calling thread.
    const wasm = await initStarkWasm({ base64: STARK_WASM_BASE64 });
    const bridge = new Bridge(bridgePath);
    const shim = await startShim(bridge);
    try {
      vi.spyOn(starkProver, 'start').mockResolvedValue();
      vi.spyOn(starkProver, 'generateMerkleUpdateProof').mockImplementation(
        async (oldLeaf, newLeaf, siblings, indices) => {
          const start = performance.now();
          const result = JSON.parse(
            wasm.generate_merkle_update_stark_proof(
              BigInt(oldLeaf),
              BigInt(newLeaf),
              siblings.join(','),
              indices.join(',')
            )
          );
          if (result.error) throw new Error(result.error);
          return {
            circuitId: result.circuit_id,
            proofHex: result.proof_hex,
            proofSize: result.proof_size,
            publicInputs: [
              result.old_leaf,
              result.new_leaf,
              result.old_root,
              result.new_root,
              String(result.depth),
            ],
            durationMs: performance.now() - start,
          };
        }
      );
      await bridge.call('add_program', {
        program: ZK_SHIELDED_PROGRAM_ID.toBase58(),
        path: poolProgram,
      });
      await bridge.call('add_program', {
        program: DEFAULT_STARK_VERIFIER_PROGRAM_ID,
        path: verifierProgram,
      });
      const conn = new Connection(shim.url, { commitment: 'confirmed', wsEndpoint: shim.wsUrl });
      // The in-process validator executes sendTransaction synchronously.
      vi.spyOn(conn, 'confirmTransaction').mockImplementation(
        async (strategy: string | TransactionConfirmationStrategy) => {
          const status = await conn.getSignatureStatus(
            typeof strategy === 'string' ? strategy : strategy.signature
          );
          if (!status.value) throw new Error('Missing execution status in LiteSVM');
          return { context: status.context, value: { err: status.value.err } };
        }
      );
      const payer = Keypair.generate();
      await bridge.call('airdrop', { to: payer.publicKey.toBase58(), lamports: 4_000_000_000 });
      const signer = {
        publicKey: payer.publicKey,
        async signTransaction(tx: Transaction) {
          tx.partialSign(payer);
          return tx;
        },
      };
      const pool = findPoolV3('SOL', 1)!;
      const [feeEscrow] = deriveFeeEscrowPDA(pool.poolPDA);
      // Anchor instruction fields: VK hash, mint, denomination and epoch delay.
      const args = Buffer.alloc(32 + 32 + 8 + 8);
      pool.tokenMint.toBuffer().copy(args, 32);
      args.writeBigUInt64LE(pool.denominationAtomic, 64);
      args.writeBigUInt64LE(1n, 72);
      const init = new TransactionInstruction({
        programId: ZK_SHIELDED_PROGRAM_ID,
        data: Buffer.concat([
          createHash('sha256').update('global:init_denominated_pool_v3').digest().subarray(0, 8),
          args,
        ]),
        keys: [
          payer.publicKey,
          pool.poolPDA,
          pool.treePDA,
          SystemProgram.programId,
          SYSVAR_RENT_PUBKEY,
        ].map((pubkey, index) => ({ pubkey, isSigner: index === 0, isWritable: index < 3 })),
      });
      const tx = new Transaction({
        feePayer: payer.publicKey,
        recentBlockhash: (await conn.getLatestBlockhash()).blockhash,
      }).add(init);
      tx.sign(payer);
      const initialized = await conn.sendRawTransaction(tx.serialize());
      expect((await conn.getSignatureStatus(initialized)).value?.err).toBeNull();
      const [before, feesBefore] = await Promise.all([
        conn.getAccountInfo(pool.poolPDA),
        conn.getBalance(feeEscrow),
      ]);
      const initialState = parsePoolV3Account(before!.data)!;
      expect(initialState.noteCount).toBe(0n);
      expect(initialState.nextLeafIndex).toBe(0n);
      const progress = (stage: string) => {
        if (process.env.P01_LITESVM_VERBOSE) console.log(stage);
      };
      const prepared = await prepareShieldInsert(pool, conn, randomBytes(32), 0, progress);
      const { receipt, txSig, c6ProofBuffer } = await shieldV3(
        pool,
        prepared.c6ProofResult,
        prepared.insertParams,
        signer,
        conn,
        progress
      );
      const [after, feesAfter] = await Promise.all([
        conn.getAccountInfo(pool.poolPDA),
        conn.getBalance(feeEscrow),
      ]);
      const state = parsePoolV3Account(after!.data)!;
      expect(BigInt(after!.lamports - before!.lamports)).toBe(1_000_000_000n);
      expect(feesAfter - feesBefore).toBe(3_000_000);
      expect(state.noteCount).toBe(1n);
      expect(state.nextLeafIndex).toBe(1n);
      expect(receipt.leafIndex).toBe(0);
      expect(receipt.denomination).toBe(1_000_000_000n);
      expect(receipt.commitment).toBe(prepared.c6ProofResult.publicInputs[1]);
      if (receipt.merkleRoot === undefined) throw new Error('The shield receipt must include the Merkle root');
      expect(Buffer.from(state.currentRoot)).toEqual(
        Buffer.from(goldilocksToLeBytes32(receipt.merkleRoot))
      );
      expect(state.currentRoot).not.toEqual(initialState.currentRoot);
      expect(
        shim.landed.some(
          (tx) =>
            tx.keys.includes(DEFAULT_STARK_VERIFIER_PROGRAM_ID) &&
            tx.logs.some((log) => log.includes('DEEP-ALI phase 2 verified'))
        )
      ).toBe(true);
      const deposit = shim.landed.find((tx) => tx.sig === txSig);
      expect(deposit?.keys).toContain(c6ProofBuffer.toBase58());
      expect(deposit?.keys).toContain(pool.poolPDA.toBase58());
      expect(shim.landed.every((landed) => landed.ok)).toBe(true);
      if (process.env.P01_LITESVM_VERBOSE) {
        console.log(
          `C6 proof: ${prepared.c6ProofResult.proofBytes.length} bytes; ${shim.landed.length - 1} shielding transactions including buffer cleanup.`
        );
      }
    } finally {
      vi.restoreAllMocks();
      await shim.close();
    }
  },
  120_000
);
