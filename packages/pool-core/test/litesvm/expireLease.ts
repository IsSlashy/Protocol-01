import { TransactionInstruction } from '@solana/web3.js';
import { disc, pdas, receiptsOf, VERIFIER_V2, ZK_SHIELDED } from '../../src/chain/ix.js';
import type { PublicKey } from '@solana/web3.js';

/** zk_shielded vp_expire_lease (permissionless): [signer, config, pot (w), verifier, buffer, lease record (w), consumer, receipts of the nonce (w)] */
export function vpExpireLeaseIx(signer: PublicKey, era: bigint, buffer: PublicKey, nonce: bigint): TransactionInstruction {
  return new TransactionInstruction({
    programId: ZK_SHIELDED,
    keys: [
      { pubkey: signer, isSigner: true, isWritable: true },
      { pubkey: pdas.config(era), isSigner: false, isWritable: false },
      { pubkey: pdas.pot(era), isSigner: false, isWritable: true },
      { pubkey: VERIFIER_V2, isSigner: false, isWritable: false },
      { pubkey: buffer, isSigner: false, isWritable: false },
      { pubkey: pdas.lease(buffer), isSigner: false, isWritable: true },
      { pubkey: pdas.consumer(), isSigner: false, isWritable: false },
      ...receiptsOf(buffer, nonce).map((pubkey) => ({ pubkey, isSigner: false, isWritable: true })),
    ],
    data: Buffer.from(disc('vp_expire_lease')),
  });
}
