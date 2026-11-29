/**
 * Option d (wallet-2026-11-04): the one-time deposit key's derivation, what it is funded with, the Solana Pay request
 * and the funding states; words mode's local key and store tag.
 */
import { describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import { depositKeySeed, deriveKeys, wordsLocalKey, wordsStoreTag, xwingSeed } from '../src/keys.js';
import { depositTxFee, fundingState, LAMPORTS_PER_SIGNATURE, oneTimeFunding, solanaPayUrl, solText } from '../src/oneTimeDeposit.js';
import { DEPOSIT_CU, DEPOSIT_CU_PRICE_MICROLAMPORTS } from '../src/chain/ix.js';
import { DOORS, KAPPA } from '../src/constants.js';
import { toHex } from '../src/felt.js';

const ms = new Uint8Array(32).map((_, i) => i + 1);
const ms2 = new Uint8Array(32).map((_, i) => 255 - i);

describe('one-time deposit key', () => {
  it('is a fixed HKDF of the words and the index, different per index and per words', () => {
    const a = depositKeySeed(ms, 0n);
    expect(a).toHaveLength(32);
    expect(toHex(depositKeySeed(ms, 0n))).toBe(toHex(a));
    const seen = new Set<string>();
    for (let i = 0n; i < 50n; i++) seen.add(toHex(depositKeySeed(ms, i)));
    expect(seen.size).toBe(50);
    expect(toHex(depositKeySeed(ms2, 0n))).not.toBe(toHex(a));
    // pinned (checked against an independent HKDF-SHA256 in Python, 2026-11-04): a change of label or encoding moves
    // every user's keys, and their stranded funds would no longer be found from the words
    expect(toHex(a)).toBe('d615655dd2cf3e7c7741496e970a6170fb941181b26b63f815ca687e7a7acdaf');
    expect(Keypair.fromSeed(a).publicKey.toBase58()).toBe('BrfGrDZrjPvJVasfx9GMYqFaXNuaVRXSJdzp9ubkW4yF');
  });

  it('shares nothing with the other derivations of the words', () => {
    const k = deriveKeys(ms);
    const others = [k.sk, k.bk, k.self, xwingSeed(ms, 0), xwingSeed(ms, 1), wordsLocalKey(ms), wordsStoreTag(ms)].map(toHex);
    for (let i = 0n; i < 4n; i++) expect(others).not.toContain(toHex(depositKeySeed(ms, i)));
  });

  it('takes a u64 index only', () => {
    expect(() => depositKeySeed(ms, -1n)).toThrow();
    expect(() => depositKeySeed(ms, 1n << 64n)).toThrow();
    expect(depositKeySeed(ms, (1n << 64n) - 1n)).toHaveLength(32);
  });
});

describe('words mode keys', () => {
  it('a local key and a store tag of their own, fixed by the words', () => {
    expect(wordsLocalKey(ms)).toHaveLength(32);
    expect(wordsStoreTag(ms)).toHaveLength(8);
    // pinned like the deposit key (independent HKDF in Python): a change would strand every words-mode store
    expect(toHex(wordsLocalKey(ms))).toBe('78c2a683f95fdb2ce7b105178e384963ac906a50edb8f3b2d71c395310c0934c');
    expect(toHex(wordsStoreTag(ms))).toBe('219be984b499d101');
    expect(toHex(wordsLocalKey(ms))).not.toBe(toHex(wordsLocalKey(ms2)));
    expect(toHex(wordsStoreTag(ms))).not.toBe(toHex(wordsStoreTag(ms2)));
    expect(toHex(wordsLocalKey(ms)).slice(0, 16)).not.toBe(toHex(wordsStoreTag(ms)));
    expect(() => wordsLocalKey(new Uint8Array(31))).toThrow();
    expect(() => wordsStoreTag(new Uint8Array(33))).toThrow();
  });
});

describe('what a one-time key is funded with', () => {
  it('the transaction fee: one signature and the fixed priority on the fixed limit, rounded up', () => {
    expect(LAMPORTS_PER_SIGNATURE).toBe(5_000n);
    // today's constants (chain/ix.ts): 364,000 CU at 1,000 micro-lamports = 364 lamports (D36, founder 2026-11-10)
    expect(depositTxFee()).toBe(5_000n + BigInt(Math.ceil((DEPOSIT_CU * DEPOSIT_CU_PRICE_MICROLAMPORTS) / 1_000_000)));
    expect(depositTxFee()).toBe(5_364n);
    expect(depositTxFee(5_000n, 363_000, 1_000)).toBe(5_363n);
    expect(depositTxFee(5_000n, 310_000, 1_000)).toBe(5_310n);
    expect(depositTxFee(5_000n, 332_000, 1_000)).toBe(5_332n);
    expect(depositTxFee(5_000n, 310_001, 1_000)).toBe(5_311n);
    expect(depositTxFee(5_000n, 1, 1)).toBe(5_001n);
    expect(depositTxFee(10_000n, 0, 0)).toBe(10_000n);
  });

  it('the door, KAPPA to the fee pot and the fee: the key ends at 0', () => {
    expect(KAPPA).toBe(469n);
    for (const d of DOORS) expect(oneTimeFunding(d)).toBe(d + 469n + depositTxFee());
    expect(oneTimeFunding(500_000_000n, 5_000n)).toBe(500_000_000n + 469n + depositTxFee(5_000n));
    // the one-time ask above the door at today's constants: 469 + 5,000 + 364 = 5,833 lamports (D36, 2026-11-10)
    expect(oneTimeFunding(500_000_000n) - 500_000_000n).toBe(5_833n);
    expect(() => oneTimeFunding(0n)).toThrow();
  });

  it('SOL text with the decimals it needs', () => {
    expect(solText(500_005_779n)).toBe('0.500005779');
    expect(solText(1_000_000_000n)).toBe('1');
    expect(solText(5_000_000n)).toBe('0.005');
    expect(solText(1n)).toBe('0.000000001');
    expect(solText(12_340_000_000n)).toBe('12.34');
    expect(solText(0n)).toBe('0');
    expect(() => solText(-1n)).toThrow();
  });

  it('a Solana Pay transfer request with the amount only', () => {
    const a = Keypair.fromSeed(depositKeySeed(ms, 3n)).publicKey.toBase58();
    const url = solanaPayUrl(a, 500_005_779n);
    expect(url).toBe(`solana:${a}?amount=0.500005779`);
    // nothing a wallet app could read about Styx, nothing written on chain beside the transfer
    for (const p of ['label', 'message', 'memo', 'reference', 'spl-token']) expect(url).not.toContain(p);
    expect(() => solanaPayUrl(a, 0n)).toThrow();
    expect(() => solanaPayUrl('not-an-address', 1n)).toThrow();
    expect(() => solanaPayUrl(`${a} `, 1n)).toThrow();
  });

  it('the funding states', () => {
    const need = 100n;
    expect(fundingState(0n, need)).toEqual({ kind: 'waiting' });
    expect(fundingState(1n, need)).toEqual({ kind: 'short', missing: 99n });
    expect(fundingState(99n, need)).toEqual({ kind: 'short', missing: 1n });
    expect(fundingState(100n, need)).toEqual({ kind: 'exact' });
    expect(fundingState(101n, need)).toEqual({ kind: 'over', excess: 1n });
    expect(() => fundingState(1n, 0n)).toThrow();
  });
});
