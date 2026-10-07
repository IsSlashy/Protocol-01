/** The treasury fee on v2 deposits (founder 2026-10-04 points 30 and 34): 100 bps at launch, rounded up, the note minted for door - fee. */
import { describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import { TREASURY_AUTHORITY, vpDeposit, type PoolAccounts } from '../src/chain/ix.js';
import { paramsFromConfig } from '../src/chain/poolChain.js';
import { DEFAULT_POOL_PARAMS as P, depositFee, mintedValue } from '../src/constants';
import { planPaymentTopUp } from '../src/topup';

const SOL = 1_000_000_000n;

describe('deposit fee', () => {
  it('rounds up like the program, never in the depositor favour', () => {
    expect(depositFee(SOL, 100n)).toBe(10_000_000n);
    expect(depositFee(5_000_000n, 100n)).toBe(50_000n);
    expect(depositFee(1n, 1n)).toBe(1n);
    expect(depositFee(10_001n, 1n)).toBe(2n);
    expect(depositFee(SOL, undefined)).toBe(0n);
    expect(mintedValue(SOL, 100n)).toBe(990_000_000n);
  });
  it('vp_deposit names the treasury last only when the fee is not 0', () => {
    const k = () => Keypair.generate().publicKey;
    const pa: PoolAccounts = { era: 0n, queue: k(), cptable: k(), nfTree: () => k(), currentTree: 0 };
    const keys = (p: PoolAccounts) => vpDeposit(k(), p, SOL, [1n, 2n, 3n, 4n]).at(-1)!.keys.map((m) => m.pubkey.toBase58());
    expect(keys(pa)).not.toContain(TREASURY_AUTHORITY.toBase58());
    expect(keys({ ...pa, depositFeeBps: 0n })).toHaveLength(9);
    const withFee = keys({ ...pa, depositFeeBps: 100n });
    expect(withFee).toHaveLength(10);
    expect(withFee[9]).toBe(TREASURY_AUTHORITY.toBase58());
  });
  it('the config parser reads deposit_fee_bps at byte 904', () => {
    const b = new Uint8Array(920);
    b.set(new TextEncoder().encode('P1V2CFG'), 0);
    new DataView(b.buffer).setBigUint64(48 + 8 * 11, 750n, true);
    new DataView(b.buffer).setBigUint64(904, 100n, true);
    expect(paramsFromConfig(b).depositFeeBps).toBe(100n);
    expect(paramsFromConfig(b.slice(0, 904)).depositFeeBps).toBe(0n);
  });
  it('a scheduled send counts what its doors mint after the fee', () => {
    const fee = { ...P, depositFeeBps: 100n };
    for (const amount of [400_000_000n, 980_000_000n, 995_000_000n - P.F, 3_700_000_000n, 7n * SOL]) {
      const plan = planPaymentTopUp({ amountLamports: amount, params: fee, notes: [] })!;
      const minted = plan.reduce((a, d) => a + mintedValue(d, 100n), 0n);
      expect(minted >= amount + P.F, `${amount}`).toBe(true);
    }
    // 0.995 SOL - F needs more than a 1 SOL door once the door mints 0.99 SOL
    expect(planPaymentTopUp({ amountLamports: 995_000_000n - P.F, params: fee, notes: [] })).not.toEqual([SOL]);
  });
});
