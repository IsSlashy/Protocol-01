import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { concat, readU64le, u64le, utf8 } from '../../../src/felt';
import { disc, pdas, ZK_SHIELDED } from './ix';

const MAGIC = utf8('P1V2FEE\0');
export const FEE_RESERVE_BYTES = 56;
export const FEE_RESERVE_CONFIG_EXTENSION_BYTES = MAGIC.length;

function hasMagic(bytes: Uint8Array, offset: number): boolean {
  return MAGIC.every((value, index) => bytes[offset + index] === value);
}

/** Call on a validated pool config. A later, unknown extension requires an SDK update. */
export function feeReserveActive(config: Uint8Array): boolean {
  if (config.length <= 920) return false;
  if (config.length !== 920 + MAGIC.length || !hasMagic(config, 920)) throw new Error('Unknown pool fee configuration');
  return true;
}

export function decodeFeeReserve(data: Uint8Array): { era: bigint; relayer: PublicKey; targetLamports: bigint } {
  if (data.length !== FEE_RESERVE_BYTES || !hasMagic(data, 0)) throw new Error('Invalid pool fee reserve');
  return { era: readU64le(data, 8), relayer: new PublicKey(data.subarray(16, 48)), targetLamports: readU64le(data, 48) };
}

export function vpInitFeeReserve(authority: PublicKey, era: bigint, relayer: PublicKey, targetLamports: bigint): TransactionInstruction {
  if (targetLamports <= 0n || targetLamports > 0xffff_ffff_ffff_ffffn) throw new RangeError('Invalid relayer funding target');
  if (relayer.equals(SystemProgram.programId) || !PublicKey.isOnCurve(relayer)) throw new Error('Expected a relayer signing key');
  return new TransactionInstruction({
    programId: ZK_SHIELDED,
    keys: [
      { pubkey: authority, isSigner: true, isWritable: true },
      { pubkey: pdas.config(era), isSigner: false, isWritable: true },
      { pubkey: pdas.feeReserve(era), isSigner: false, isWritable: true },
      { pubkey: relayer, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(concat(disc('vp_init_fee_reserve'), u64le(targetLamports))),
  });
}

export function vpRefillRelayer(caller: PublicKey, era: bigint, relayer: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: ZK_SHIELDED,
    keys: [
      { pubkey: caller, isSigner: true, isWritable: true },
      { pubkey: pdas.config(era), isSigner: false, isWritable: false },
      { pubkey: pdas.feeReserve(era), isSigner: false, isWritable: true },
      { pubkey: relayer, isSigner: false, isWritable: true },
    ],
    data: Buffer.from(disc('vp_refill_relayer')),
  });
}
