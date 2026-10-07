/**
 * Forensics pass 3 (2026-10-07): the founder's deposits carried a third instruction, SetComputeUnitPrice at about
 * 197,600 micro-lamports per CU, added by his wallet extension when it signed; every other deposit had the app's two.
 * The public deposit shape then split depositors by wallet software. The app now sets its own fixed price, so a
 * wallet that only adds a price when none is present leaves every deposit with the same shape.
 */
import { describe, expect, it } from 'vitest';
import { ComputeBudgetProgram, Keypair, PublicKey } from '@solana/web3.js';
import { DEPOSIT_CU, DEPOSIT_CU_PRICE_MICROLAMPORTS, vpDeposit } from '../src/chain/ix';

const pa = { era: 0n, currentTree: 0, queue: new PublicKey(new Uint8Array(32).fill(7)), depositFeeBps: 100n } as never;

describe('deposit shape (forensics pass 3)', () => {
  it('always carries the app limit and the app price, in that order, before the deposit', () => {
    const ix = vpDeposit(Keypair.generate().publicKey, pa, 20_000_000n, [1n, 2n, 3n, 4n]);
    expect(ix).toHaveLength(3);
    expect(ix[0].programId.equals(ComputeBudgetProgram.programId)).toBe(true);
    expect(ix[1].programId.equals(ComputeBudgetProgram.programId)).toBe(true);
    const limit = ComputeBudgetProgram.setComputeUnitLimit({ units: DEPOSIT_CU });
    const price = ComputeBudgetProgram.setComputeUnitPrice({ microLamports: DEPOSIT_CU_PRICE_MICROLAMPORTS });
    expect(Buffer.from(ix[0].data).equals(Buffer.from(limit.data))).toBe(true);
    expect(Buffer.from(ix[1].data).equals(Buffer.from(price.data))).toBe(true);
  });

  it('uses one fixed price for every deposit, whatever the door', () => {
    const a = vpDeposit(Keypair.generate().publicKey, pa, 5_000_000n, [1n, 2n, 3n, 4n]);
    const b = vpDeposit(Keypair.generate().publicKey, pa, 5_000_000_000n, [5n, 6n, 7n, 8n]);
    expect(Buffer.from(a[1].data).equals(Buffer.from(b[1].data))).toBe(true);
  });
});
