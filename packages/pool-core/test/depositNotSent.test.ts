/**
 * [2026-10-09] A deposit the wallet refused to sign (cancelled, or not enough SOL) was never broadcast: it must not
 * hold the wallet's next deposit for the hour of WP10f item 2, nor count as money at risk. Seen live on styx.cash: a
 * 2 SOL door refused by Phantom for lack of SOL blocked the retry with "this wallet deposited less than an hour ago".
 * A failure after the broadcast carries no flag and keeps the spacing: that deposit may still land.
 */
import { describe, expect, it } from 'vitest';
import { fresh, world } from './world.js';
import { ENVELOPE_FUNDING_DOORS, ENVELOPE_NOTE_CAP } from '../src/fixedEnvelope';

const refused = () => Object.assign(new Error('User rejected the request.'), { depositNotSent: true });

describe('a deposit that never left', () => {
  it('allows two separately authorized 1 SOL envelope deposits from the same wallet at the same time on the clock', async () => {
    const params = { C_note: ENVELOPE_NOTE_CAP, doors: ENVELOPE_FUNDING_DOORS, claimsOn: true, depositFeeBps: 100n };
    const W = world({ params });
    const { wal } = W.mk();
    await wal.create();
    const payer = fresh();
    const signer = { address: payer.toBase58(), sendDeposit: async (door: bigint, x: Uint8Array, fee?: bigint) => {
      expect(fee).toBe(10_000_000n);
      return W.sim.deposit(payer.toBytes(), door, x);
    } };
    const start = W.clock();
    const first = await wal.deposit(1_000_000_000n, signer, { expectedFee: 10_000_000n });
    await wal.vault().restoreTest();
    const second = await wal.deposit(1_000_000_000n, signer, { expectedFee: 10_000_000n });
    expect(second).not.toBe(first);
    expect(W.clock()).toBe(start);
    expect(wal.vault().all().filter(entry => entry.type === 'deposit')).toHaveLength(2);
    expect(wal.depositSpreadSeconds()).toBe(0);
  });

  it('binds the displayed fee and profile before persisting the new pending credit', async () => {
    const p = { C_note: ENVELOPE_NOTE_CAP, doors: ENVELOPE_FUNDING_DOORS, claimsOn: true, depositFeeBps: 100n };
    const { wal } = world({params: p}).mk();
    await wal.create();
    const fees: (bigint | undefined)[] = [];
    const signer = { address: fresh().toBase58(), async sendDeposit(_door: bigint, _x: Uint8Array, fee?: bigint) { fees.push(fee); return 'testsig'; } };
    const face = 1_000_000_000n;
    for (const expectedFee of [null, 20_000_000n]) {
      await expect(wal.deposit(face, signer, { expectedFee })).rejects.toMatchObject({code: 'deposit-quote'});
    }
    expect(wal.vault().all().filter(e => e.type === 'deposit')).toHaveLength(0);
    await wal.deposit(face, signer, { expectedFee: 10_000_000n });
    expect(fees).toEqual([10_000_000n]);
    const entry = wal.vault().all().find(e => e.type === 'deposit')!;
    expect(entry.value).toBe('1000650000');
    expect(entry.data.expectedEnvelopeFee).toBe('10000000');
  });
  it('a refused signature does not hold the next deposit, and holds no money', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const dep = fresh();
    const n0 = W.sim.seq;
    await expect(A.wal.deposit(50_000_000n, { address: dep.toBase58(), sendDeposit: async () => { throw refused(); } })).rejects.toMatchObject({ depositNotSent: true });
    expect(W.sim.seq).toBe(n0);
    const kept = A.wal.vault().all().filter((e) => e.type === 'deposit');
    expect(kept).toHaveLength(1);
    expect(kept[0].data.notSentAt).toBeTruthy();
    expect(A.wal.vault().backupState().unbackedLamports + A.wal.vault().backupState().backedLamports).toBe(0n);
    W.setClock(W.clock() + 1);
    await A.wal.deposit(50_000_000n, { address: dep.toBase58(), sendDeposit: async (d, x) => W.sim.deposit(dep.toBytes(), d, x) });
    expect(W.sim.seq - n0).toBe(1n);
  }, 120_000);

  it('a failure after the broadcast keeps the one-hour spacing', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const dep = fresh();
    await expect(A.wal.deposit(50_000_000n, { address: dep.toBase58(), sendDeposit: async () => { throw new Error('confirmation timed out'); } })).rejects.toThrow('confirmation timed out');
    W.setClock(W.clock() + 1);
    await expect(A.wal.deposit(50_000_000n, { address: dep.toBase58(), sendDeposit: async (d, x) => W.sim.deposit(dep.toBytes(), d, x) })).rejects.toMatchObject({ code: 'deposit-spacing' });
  }, 120_000);
});
