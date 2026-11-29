/**
 * Option d (founder pick 2026-10-15; plan review 2026-10-19 W3; wallet-2026-11-04): a deposit from a ONE-TIME key the
 * 24 words derive (keys.ts depositKeySeed), funded by a plain Solana Pay transfer from any wallet or exchange, so the
 * deposit is never signed by the wallet that holds the user's public life. The key holds exactly what its one deposit
 * spends and ends at 0; it is used for that deposit alone.
 *
 * What a one-time deposit costs the key, from the program and the client's own constants (no network read):
 * - the door: vp_deposit pays door - fee to the vault and the fee to the treasury (value_pool/ix.rs deposit);
 * - KAPPA to the fee pot (same function);
 * - the transaction fee: one signature, plus the fixed priority price on the fixed limit every deposit asks
 *   (chain/ix.ts vpDeposit: DEPOSIT_CU at DEPOSIT_CU_PRICE_MICROLAMPORTS), rounded up as the runtime does.
 * vp_deposit creates no account, so the key pays no rent.
 *
 * The Solana Pay request carries the amount only: no label or message (the funding wallet's app would read them), no
 * memo and no reference (both would be written on chain next to the funding transfer).
 */
import { PublicKey } from '@solana/web3.js';
import { KAPPA, LAMPORTS_PER_SOL } from './constants';
import { DEPOSIT_CU, DEPOSIT_CU_PRICE_MICROLAMPORTS } from './chain/ix';

/** The base fee of one signature on devnet and mainnet (the runtime's lamports_per_signature). */
export const LAMPORTS_PER_SIGNATURE = 5_000n;

/** The fee of one deposit transaction signed by its one key: the signature, plus the priority on the fixed limit. */
export function depositTxFee(lamportsPerSignature: bigint = LAMPORTS_PER_SIGNATURE, cuLimit: number = DEPOSIT_CU, microLamportsPerCu: number = DEPOSIT_CU_PRICE_MICROLAMPORTS): bigint {
  const micro = BigInt(cuLimit) * BigInt(microLamportsPerCu);
  return lamportsPerSignature + (micro + 999_999n) / 1_000_000n;
}

/** What a one-time key must receive to deposit `door` and end at 0. */
export function oneTimeFunding(door: bigint, lamportsPerSignature: bigint = LAMPORTS_PER_SIGNATURE): bigint {
  if (door <= 0n) throw new Error('a door is above 0');
  return door + KAPPA + depositTxFee(lamportsPerSignature);
}

/** Lamports as SOL text with the decimals it needs (Solana Pay's `amount`): 500005779n -> "0.500005779". */
export function solText(lamports: bigint): string {
  if (lamports < 0n) throw new Error('lamports: not negative');
  const whole = lamports / LAMPORTS_PER_SOL;
  const frac = (lamports % LAMPORTS_PER_SOL).toString().padStart(9, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole.toString();
}

/** The Solana Pay transfer request for `lamports` SOL to `address` (a 32-byte base58 key), and nothing else. */
export function solanaPayUrl(address: string, lamports: bigint): string {
  if (lamports <= 0n) throw new Error('a funding request is for more than 0');
  let key: PublicKey;
  try {
    key = new PublicKey(address);
  } catch {
    throw new Error('not a Solana address');
  }
  if (key.toBase58() !== address) throw new Error('not a Solana address');
  return `solana:${address}?amount=${solText(lamports)}`;
}

/**
 * Where a one-time key stands against what its deposit needs:
 * - `waiting`: nothing arrived;
 * - `short`: some arrived, `missing` more is asked (to the same key, from the same wallet or exchange);
 * - `exact`: the deposit can go and the key ends at 0;
 * - `over`: `excess` more than asked arrived; it goes back to the address that sent it, in the deposit transaction.
 */
export type FundingState =
  | { kind: 'waiting' }
  | { kind: 'short'; missing: bigint }
  | { kind: 'exact' }
  | { kind: 'over'; excess: bigint };

export function fundingState(held: bigint, need: bigint): FundingState {
  if (need <= 0n) throw new Error('a funding need is above 0');
  if (held <= 0n) return { kind: 'waiting' };
  if (held < need) return { kind: 'short', missing: need - held };
  if (held === need) return { kind: 'exact' };
  return { kind: 'over', excess: held - need };
}
