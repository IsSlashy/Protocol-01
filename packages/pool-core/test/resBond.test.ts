/**
 * P-2 (audit 2026-12-04), relayer side of the growing reservation bond (zk_shielded value_pool/reserve_bond.rs): the
 * bond a takeover posts is read from the account's strikes before anything is sent, counted in what the key has out,
 * and refused above the key's ceiling. The reaper waits for the quiet time, during which the program refuses the close.
 */
import { describe, expect, it } from 'vitest';
import { Keypair, type PublicKey, type TransactionInstruction } from '@solana/web3.js';
import { createChainRunner, type RpcLike } from '../src/relayer/runner.js';
import { createOperatorPool } from '../src/relayer/operatorPool.js';
import { reapReservations } from '../src/relayer/reaper.js';
import { NfModel } from '../src/chain/nft.js';
import { pdas, ZK_SHIELDED } from '../src/chain/ix.js';
import { decodeReservation, LEASE_BOND, RES_BOND, RES_BOND_MAX, RES_BYTES, RES_RENT, resBondFor, resQuietEnd, takeoverBond } from '../src/chain/operator.js';
import { PROOF_BYTES_V61, RECORD_BYTES } from '../src/constants.js';
import { platformCsprng, randomBytes, randomCanonicalLimbs } from '../src/rng.js';
import type { Submission } from '../src/relayer/submission.js';

function sub(): Submission {
  const statement = randomCanonicalLimbs(platformCsprng, 40);
  statement.fill(0, 21 * 8, 22 * 8);
  statement.fill(0, 28 * 8, 33 * 8);
  return { mode: 'immediate', kind: 'real', statement, proof: randomBytes(platformCsprng, PROOF_BYTES_V61), records: [new Uint8Array(RECORD_BYTES), new Uint8Array(RECORD_BYTES)], recipient: new Uint8Array(32) };
}

function resAccount(payer: PublicKey, expiry: bigint, strikes: number, bond = RES_BOND): Uint8Array {
  const d = new Uint8Array(RES_BYTES);
  d.set(new TextEncoder().encode('P1V2RES'), 0);
  const dv = new DataView(d.buffer);
  dv.setBigUint64(8, 0n, true);
  d.set(payer.toBytes(), 16);
  dv.setBigUint64(48, expiry, true);
  dv.setBigUint64(56, bond, true);
  d[64] = 254;
  d[65] = strikes;
  return d;
}

const NOW = 100n;

/** `res(me)`: the two reservation accounts of the flow's nullifiers, in order (null = none) */
function world(o: { res?: (me: PublicKey) => [Uint8Array | null, Uint8Array | null]; window?: bigint; ceiling?: bigint; canHold?: (extra: bigint) => boolean } = {}) {
  const signer = Keypair.generate();
  const buf = Keypair.generate().publicKey;
  const lease = new Uint8Array(104);
  lease.set(new TextEncoder().encode('P1V2LSE'), 0);
  new DataView(lease.buffer).setBigUint64(72, 5n, true);
  let leased = false;
  let n = 0;
  const sent: TransactionInstruction[][] = [];
  const out: bigint[] = [];
  let windowReads = 0;
  const seen: string[] = [];
  const win = o.window;
  const hold = o.canHold;
  const rpc: RpcLike = {
    name: 'a',
    latestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1_000 }),
    sendRaw: async () => `a-${n++}`,
    confirmed: async () => {},
  };
  const r = createChainRunner({
    rpcs: [rpc], signer, bufferRentLamports: 1_228_000_000, digest: () => new Uint8Array(32), rowOf: async () => 3n,
    nfModel: async () => new NfModel(),
    pa: async () => ({ era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 }),
    operatorPool: createOperatorPool([buf]),
    account: async (k) => {
      if (k.equals(pdas.lease(buf))) { const d = lease.slice(); d.set(signer.publicKey.toBytes(), 40); d[96] = leased ? 1 : 0; if (leased) new DataView(d.buffer).setBigUint64(72, 6n, true); return d; }
      const id = k.toBase58();
      if (!seen.includes(id)) seen.push(id);
      return (o.res ? o.res(signer.publicKey) : [null, null])[seen.indexOf(id)] ?? null;
    },
    slot: async () => NOW,
    precheck: async () => null,
    onSend: (_rpc, ixs) => { if (sent.length === 0) leased = true; else out.push(r.lockedRent!()); sent.push(ixs); },
    rebroadcastMs: 0,
    era: 0n,
    ...(win !== undefined ? { window: async () => { windowReads++; return win; } } : {}),
    ...(o.ceiling !== undefined ? { resBondCeiling: o.ceiling } : {}),
    ...(hold ? { canHold: async (x: bigint) => hold(x) } : {}),
  });
  const run = () => r.runFlow(sub(), { openNextTree: false, endpoints: [] });
  /** the vp_reserve instruction of tx A: its last two accounts are the previous payers */
  const reserveIx = () => sent[0].find((ix) => ix.programId.equals(ZK_SHIELDED));
  return { r, run, sent, out, signer, reserveIx, windowReads: () => windowReads };
}

describe('the reservation bond arithmetic, as reserve_bond.rs has it', () => {
  it('doubles per strike up to ten doublings', () => {
    expect(resBondFor(0)).toBe(1_000_000n);
    expect(resBondFor(1)).toBe(2_000_000n);
    expect(resBondFor(10)).toBe(1_024_000_000n);
    expect(resBondFor(11)).toBe(1_024_000_000n);
    expect(resBondFor(255)).toBe(1_024_000_000n);
    expect(RES_BOND_MAX).toBe(1_024_000_000n);
  });

  it('refuses a strikes count that is not one byte', () => {
    for (const s of [-1, 256, 1.5, Number.NaN]) expect(() => resBondFor(s)).toThrow(/one byte/);
  });

  it('the quiet time is sixteen windows after the expiry', () => {
    expect(resQuietEnd(50n, 10n)).toBe(210n);
  });

  it('a takeover: refused while live, one more strike inside the quiet time, the base bond after it', () => {
    const x = { expiry: 50n, strikes: 3 };
    expect(() => takeoverBond(x, 50n, 10n)).toThrow(/live/);
    expect(takeoverBond(x, 51n, 10n)).toBe(16_000_000n);
    expect(takeoverBond(x, 210n, 10n)).toBe(16_000_000n);
    expect(takeoverBond(x, 211n, 10n)).toBe(1_000_000n);
    expect(takeoverBond({ expiry: 50n, strikes: 255 }, 60n, 10n)).toBe(1_024_000_000n);
  });

  it('without the window the larger case is taken, however late', () => {
    expect(takeoverBond({ expiry: 50n, strikes: 3 }, 1_000_000n)).toBe(16_000_000n);
  });

  it('the strikes byte is read from the account', () => {
    const who = Keypair.generate().publicKey;
    expect(decodeReservation(resAccount(who, 9n, 7))!.strikes).toBe(7);
    expect(decodeReservation(resAccount(who, 9n, 0))!.strikes).toBe(0);
  });
});

describe('the relayer and the growing bond', () => {
  it('two fresh reservations: two rents and two base bonds out with the lease bond', async () => {
    const w = world({ window: 10n });
    await w.run();
    expect(w.out[0]).toBe(LEASE_BOND + 2n * (RES_RENT + RES_BOND));
    expect(w.windowReads()).toBe(0);
  });

  it('a stranger\'s expired reservation with three strikes: the fourth bond and its rent are counted, the stranger named', async () => {
    const stranger = Keypair.generate().publicKey;
    const w = world({ window: 10n, res: () => [resAccount(stranger, 50n, 3), null] });
    await w.run();
    expect(w.out[0]).toBe(LEASE_BOND + (16_000_000n + RES_RENT) + (RES_RENT + RES_BOND));
    const keys = w.reserveIx()!.keys;
    expect(keys[keys.length - 2].pubkey.equals(stranger)).toBe(true);
    expect(keys[keys.length - 1].pubkey.equals(w.signer.publicKey)).toBe(true);
  });

  it('its own expired reservation: the next bond, no second rent', async () => {
    const w = world({ window: 10n, res: (me) => [null, resAccount(me, 50n, 0)] });
    await w.run();
    expect(w.out[0]).toBe(LEASE_BOND + (RES_RENT + RES_BOND) + 2_000_000n);
  });

  it('two live reservations of this key (a resumed flow): nothing is sent for them, what they hold is still counted', async () => {
    const far = (1n << 64n) - 1n; // past any t_hi of a random statement
    const w = world({ window: 10n, res: (me) => [resAccount(me, far, 2, 4_000_000n), resAccount(me, far, 0)] });
    await w.run();
    expect(w.reserveIx()).toBeUndefined();
    expect(w.out[0]).toBe(LEASE_BOND + 2n * RES_RENT + 4_000_000n + RES_BOND);
    expect(w.windowReads()).toBe(0);
  });

  it('a held reservation is never counted below the base bond', async () => {
    const far = (1n << 64n) - 1n;
    const w = world({ res: (me) => [resAccount(me, far, 0, 0n), resAccount(me, far, 0, 999_999n)] });
    await w.run();
    expect(w.out[0]).toBe(LEASE_BOND + 2n * (RES_RENT + RES_BOND));
  });

  it('a bond above the ceiling stops the flow before any transaction; a bond at the ceiling passes', async () => {
    const stranger = Keypair.generate().publicKey;
    const over = world({ window: 10n, ceiling: 15_999_999n, res: () => [null, resAccount(stranger, 50n, 3)] });
    await expect(over.run()).rejects.toThrow(/bond of 16000000 lamports, above this relayer's ceiling of 15999999/);
    expect(over.sent.length).toBe(0);
    const at = world({ window: 10n, ceiling: 16_000_000n, res: () => [null, resAccount(stranger, 50n, 3)] });
    await at.run();
    expect(at.sent.length).toBeGreaterThan(0);
  });

  it('a grown bond the float cannot hold stops the flow before any transaction; the exact extra is asked', async () => {
    const stranger = Keypair.generate().publicKey;
    const asked: bigint[] = [];
    const no = world({ window: 10n, canHold: (x) => { asked.push(x); return false; }, res: () => [resAccount(stranger, 50n, 3), null] });
    await expect(no.run()).rejects.toThrow(/15000000 lamports more than a flow's float/);
    expect(no.sent.length).toBe(0);
    expect(asked).toEqual([15_000_000n]);
    const yes = world({ window: 10n, canHold: () => true, res: () => [resAccount(stranger, 50n, 3), null] });
    await yes.run();
    expect(yes.sent.length).toBeGreaterThan(0);
  });

  it('a flow at or under its planned float never asks', async () => {
    const asked: bigint[] = [];
    const hold = (x: bigint) => { asked.push(x); return false; };
    await world({ window: 10n, canHold: hold }).run();
    const stranger = Keypair.generate().publicKey;
    await world({ window: 2n, canHold: hold, res: () => [resAccount(stranger, 50n, 9), null] }).run();
    await world({ window: 10n, canHold: hold, res: (me) => [null, resAccount(me, 50n, 0)] }).run();
    expect(asked).toEqual([]);
  });

  it('with no ceiling set, the largest bond of the program is posted and counted', async () => {
    const stranger = Keypair.generate().publicKey;
    const w = world({ window: 10n, res: () => [resAccount(stranger, 50n, 200), null] });
    await w.run();
    expect(w.out[0]).toBe(LEASE_BOND + (1_024_000_000n + RES_RENT) + (RES_RENT + RES_BOND));
  });

  it('after the quiet time the base bond is asked again, whatever the strikes', async () => {
    const stranger = Keypair.generate().publicKey;
    const w = world({ window: 2n, ceiling: 1_000_000n, res: () => [resAccount(stranger, 50n, 9), null] });
    await w.run();
    expect(w.out[0]).toBe(LEASE_BOND + (RES_BOND + RES_RENT) + (RES_RENT + RES_BOND));
    expect(w.windowReads()).toBe(1);
  });

  it('with no window reader the larger bond is assumed, so the ceiling still holds', async () => {
    const stranger = Keypair.generate().publicKey;
    const w = world({ ceiling: 1_000_000n, res: () => [resAccount(stranger, 50n, 0), null] });
    await expect(w.run()).rejects.toThrow(/ceiling/);
    expect(w.sent.length).toBe(0);
  });

  it('a live reservation of another key still stops the flow, with no window read', async () => {
    const stranger = Keypair.generate().publicKey;
    const w = world({ window: 10n, res: () => [resAccount(stranger, NOW, 0), null] });
    await expect(w.run()).rejects.toThrow(/reserved until slot 100/);
    expect(w.sent.length).toBe(0);
    expect(w.windowReads()).toBe(0);
  });
});

describe('the reservation reaper and the quiet time', () => {
  it('sends no close before the quiet time has passed, and closes right after it', async () => {
    const mk = () => Keypair.generate().publicKey;
    const inQuiet = mk(); const atEnd = mk(); const past = mk();
    const done: string[] = [];
    const r = await reapReservations({
      list: async () => [{ pubkey: inQuiet, expiry: 9_000n, lamports: 1 }, { pubkey: atEnd, expiry: 8_400n, lamports: 1 }, { pubkey: past, expiry: 8_399n, lamports: 1 }],
      slot: async () => 10_000,
      quietSlots: async () => 1_600n,
      expire: async (p) => { done.push(p.toBase58()); return 'sig'; },
    });
    expect(done).toEqual([past.toBase58()]);
    expect(r).toEqual({ expired: 1, live: 2, failed: 0 });
  });

  it('a negative quiet time is refused', async () => {
    await expect(reapReservations({ list: async () => [{ pubkey: Keypair.generate().publicKey, expiry: 1n, lamports: 1 }], slot: async () => 5, quietSlots: async () => -1n, expire: async () => 'sig' })).rejects.toThrow(/negative/);
  });
});
