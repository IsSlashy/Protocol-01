/**
 * Audit 2026-12-04 (P-3), on the real program: the attack of P-3 scenario A against a zeroed account the pool owns
 * (what a nullifier tree, the queue or the checkpoint table is between its creation and its init when they are sent
 * apart). IdlCreateBuffer writes the IdlAccount discriminator and the caller as authority into the account, then
 * IdlCloseAccount sends its rent to the caller. On a build with `no-idl` (Cargo.toml since 2026-12-04) both answer
 * IdlInstructionStub (1000) and the account keeps its rent; the relayer's own opening is one transaction anyway
 * (chain/admin.ts openTreeIxs).
 * Needs P01_ZK_SO built from the program tree at b74c5c05 or later (no-idl); written 2026-12-04, not run yet (the PC
 * was under a RAM diagnostic, the SBF build waits for the SBPF v3 rebuild).
 */
import { describe, expect, it } from 'vitest';
import { Keypair, PublicKey, TransactionInstruction } from '@solana/web3.js';
import { createOwned, NFT_BYTES, openTreeIxs } from '../../src/chain/admin.js';
import { pdas, ZK_SHIELDED } from '../../src/chain/ix.js';
import { fund } from './wallets.js';
import { ERA, startWorld } from './world.js';

/** anchor-lang 0.32.1 src/idl.rs: IDL_IX_TAG 0x0a69e9a778bcf440, little endian */
const IDL_TAG = Buffer.from([0x40, 0xf4, 0xbc, 0x78, 0xa7, 0xe9, 0x69, 0x0a]);

describe('P-3 on litesvm: a zeroed pool account cannot be seized through the IDL instructions', () => {
  it('IdlCreateBuffer + IdlCloseAccount on it fail with IdlInstructionStub and move no lamport; the next tree opens in one transaction', async () => {
    const W = await startWorld({});
    try {
      const rent = (await W.bridge.call<{ lamports: number }>('rent', { len: NFT_BYTES })).lamports;
      const victim = Keypair.generate();
      await W.must([createOwned(W.operator.publicKey, victim.publicKey, NFT_BYTES, rent)], 'a zeroed account the pool owns');
      const attacker = await fund(W, 1_000_000_000);
      const createBuffer = new TransactionInstruction({
        programId: ZK_SHIELDED, data: Buffer.concat([IDL_TAG, Buffer.from([1])]),
        keys: [{ pubkey: victim.publicKey, isSigner: false, isWritable: true }, { pubkey: attacker.publicKey, isSigner: true, isWritable: false }],
      });
      const close = new TransactionInstruction({
        programId: ZK_SHIELDED, data: Buffer.concat([IDL_TAG, Buffer.from([5])]),
        keys: [
          { pubkey: victim.publicKey, isSigner: false, isWritable: true }, { pubkey: attacker.publicKey, isSigner: true, isWritable: false },
          { pubkey: attacker.publicKey, isSigner: false, isWritable: true },
        ],
      });
      const err = await W.must([createBuffer, close], 'the seizure', attacker).then(() => null, (e: Error) => e.message);
      expect(err).not.toBeNull();
      expect(err!).toMatch(/Custom.{0,4}1000|0x3e8/);
      const after = await W.bridge.get(victim.publicKey);
      expect(after?.lamports).toBe(rent);
      expect(after && new PublicKey(after.owner).equals(ZK_SHIELDED)).toBe(true);
      expect(after?.data.subarray(0, 8).every((b) => b === 0)).toBe(true);

      // the relayer's opening of the next tree: creation and vp_open_tree in one transaction
      const nft = Keypair.generate();
      await W.must(openTreeIxs(W.relayerKey.publicKey, ERA, 1, nft.publicKey, rent), 'create + vp_open_tree 1', W.relayerKey);
      const t = await W.bridge.get(pdas.tree(ERA, 1));
      expect(t && String.fromCharCode(...t.data.subarray(0, 7))).toBe('P1V2TRE');
      expect(new PublicKey(t!.data.subarray(24, 56)).equals(nft.publicKey)).toBe(true);
    } finally {
      await W.close();
    }
  }, 180_000);
});
