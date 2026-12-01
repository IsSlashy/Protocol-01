/**
 * D75 (founder 2026-11-30), lane program 2026-12-01: the deposit instructions of a door + F era and of a door + 3F era,
 * byte for byte. vp_deposit_envelope_prepaid(face, expected fee, expected credit) + X is 64 data bytes with its
 * discriminator; the program (value_pool/ix.rs deposit) rechecks the credit, face + 3F. The builder is the D75 client
 * lane's (v1/received-20261130, envelope-runtime/src/chain/ix.ts), the same text. The program side:
 * test/litesvm/envelopePrepaid.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { Keypair, PublicKey } from '@solana/web3.js';
import { DEPOSIT_CU, disc, pdas, vpDeposit, vpDepositEnvelope, ZK_SHIELDED } from '../src/chain/ix.js';
import { launchParams } from '../src/chain/admin.js';
import { F } from '../src/constants.js';
import { ENVELOPE_FACE_CAP, ENVELOPE_NOTE_CAP, PREPAID_ENVELOPE_NOTE_CAP } from '../src/fixedEnvelope.js';

const SOL = 1_000_000_000n;
const key = () => Keypair.generate().publicKey;
const pa = (feeReserveActive = false) => ({ era: 0n, queue: key(), cptable: key(), nfTree: () => key(), currentTree: 3, feeReserveActive });
const anchorDisc = (name: string) => createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);
const u64 = (b: Buffer, o: number) => b.readBigUInt64LE(o);

describe('D75: the envelope deposit of a door + 3F era', () => {
  it('names face, fee, credit (face + 3F) and X: 64 data bytes; the door + F one keeps its 56', () => {
    const signer = key();
    const x = [11n, 22n, 33n, 44n];
    for (const face of [1n, 2n, 3n, 4n, 5n, 10n, 20n, 50n, 100n].map((f) => f * SOL)) {
      const fee = face / 100n;
      const p = pa();
      const prepaid = vpDepositEnvelope(signer, p, face, fee, x, 3n * F).at(-1)!;
      const d = Buffer.from(prepaid.data);
      expect(d.length).toBe(64);
      expect(d.subarray(0, 8)).toEqual(anchorDisc('vp_deposit_envelope_prepaid'));
      expect(Buffer.from(disc('vp_deposit_envelope_prepaid'))).toEqual(anchorDisc('vp_deposit_envelope_prepaid'));
      expect([u64(d, 8), u64(d, 16), u64(d, 24)]).toEqual([face, fee, face + 3n * F]);
      expect([0, 1, 2, 3].map((i) => u64(d, 32 + 8 * i))).toEqual(x);
      const plain = vpDepositEnvelope(signer, p, face, fee, x).at(-1)!;
      const e = Buffer.from(plain.data);
      expect(e.length).toBe(56);
      expect(e.subarray(0, 8)).toEqual(anchorDisc('vp_deposit_envelope'));
      expect([u64(e, 8), u64(e, 16)]).toEqual([face, fee]);
      expect(vpDepositEnvelope(signer, p, face, fee, x, F).at(-1)!.data).toEqual(plain.data);
      // the same accounts, program and limit: the two eras differ only in the data
      expect(prepaid.keys).toEqual(plain.keys);
      expect(prepaid.programId.equals(ZK_SHIELDED)).toBe(true);
      expect(vpDepositEnvelope(signer, p, face, fee, x, 3n * F).slice(0, 2)).toEqual(vpDepositEnvelope(signer, p, face, fee, x).slice(0, 2));
    }
    expect(Buffer.from(vpDeposit(signer, pa(), SOL, x).at(-1)!.data).length).toBe(48);
    expect(DEPOSIT_CU).toBe(364_000);
  });

  it('the fee reserve is the fee destination when the era installed it, as for the door + F deposit', () => {
    const signer = key();
    const ixs = vpDepositEnvelope(signer, pa(true), SOL, 10_000_000n, [1n, 2n, 3n, 4n], 3n * F);
    const keys = ixs.at(-1)!.keys.map((k) => k.pubkey.toBase58());
    expect(keys).toHaveLength(10);
    expect(keys[1]).toBe(pdas.config(0n).toBase58());
    expect(keys[9]).toBe(pdas.feeReserve(0n).toBase58());
    // no fee: no destination
    expect(vpDepositEnvelope(signer, pa(true), SOL, 0n, [1n, 2n, 3n, 4n], 3n * F).at(-1)!.keys).toHaveLength(9);
  });

  it('refuses any credit but F and 3F, and a face whose credit leaves u64', () => {
    const s = key();
    for (const prepaid of [0n, 2n * F, 3n * F + 1n, 4n * F, F - 1n]) {
      expect(() => vpDepositEnvelope(s, pa(), SOL, 0n, [0n, 0n, 0n, 0n], prepaid), String(prepaid)).toThrow(/Unsupported envelope deposit credit/);
    }
    expect(() => vpDepositEnvelope(s, pa(), 0n, 0n, [0n, 0n, 0n, 0n], 3n * F)).toThrow(/Invalid envelope face/);
    expect(() => vpDepositEnvelope(s, pa(), 0xffff_ffff_ffff_ffffn - 3n * F + 1n, 0n, [0n, 0n, 0n, 0n], 3n * F)).toThrow(/Invalid envelope face/);
    expect(vpDepositEnvelope(s, pa(), 0xffff_ffff_ffff_ffffn - 3n * F, 0n, [0n, 0n, 0n, 0n], 3n * F)).toHaveLength(3);
  });

  it('launch parameters of a door + 3F era: cap and exit limit 100 SOL + 3F, the nine doors; nothing else changes', () => {
    expect(ENVELOPE_FACE_CAP).toBe(100n * SOL);
    expect(ENVELOPE_NOTE_CAP).toBe(100n * SOL + F);
    expect(PREPAID_ENVELOPE_NOTE_CAP).toBe(100n * SOL + 3n * F);
    const f = launchParams({ fixedEnvelopes: true });
    const p3 = launchParams({ fixedEnvelopes: true, envelopePrepaid: 3n * F });
    expect(launchParams({ fixedEnvelopes: true, envelopePrepaid: F })).toEqual(f);
    expect([p3[2], p3[13]]).toEqual([PREPAID_ENVELOPE_NOTE_CAP, PREPAID_ENVELOPE_NOTE_CAP]);
    expect(p3.filter((_, i) => i !== 2 && i !== 13)).toEqual(f.filter((_, i) => i !== 2 && i !== 13));
    expect(p3[21]).toBe(9n);
    expect(() => launchParams({ envelopePrepaid: 3n * F })).toThrow(/F or 3F/);
    expect(() => launchParams({ fixedEnvelopes: true, envelopePrepaid: 2n * F })).toThrow(/F or 3F/);
    expect(PublicKey.isOnCurve(pdas.config(0n).toBytes())).toBe(false);
  });
});
