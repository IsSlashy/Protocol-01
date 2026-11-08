/**
 * Option d (wallet-2026-11-04) in the wallet core: the core draws a one-time deposit key from the 24 words for each
 * deposit, never hands one out twice (not after a restore, not when the chain shows it used), spaces one-time deposits
 * like the deposits of one wallet, reads the key's funders once the funding arrived, and finishes a deposit whose page
 * closed while it waited.
 */
import { describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import { fresh, world } from './world.js';
import { depositKeySeed, msFromWords } from '../src/keys.js';
import type { DepositSigner, OneTimeKeys } from '../src/wallet/types.js';

type W = ReturnType<typeof world>;
const DOOR = 50_000_000n;
const addressOf = (words: string[], i: bigint) => Keypair.fromSeed(depositKeySeed(msFromWords(words), i)).publicKey.toBase58();

/** a source whose keys "receive" their funding at once and land their deposit in the simulated pool */
function source(W: W, o: { funders?: () => Promise<string[]>; fresh?: (a: string) => Promise<boolean>; send?: (key: { index: bigint; address: string }, door: bigint, x: Uint8Array) => Promise<string> } = {}) {
  const bound: { index: bigint; address: string; resume: boolean }[] = [];
  const freshAsked: string[] = [];
  const keys: OneTimeKeys = {
    fresh: async (a) => {
      freshAsked.push(a);
      return o.fresh ? o.fresh(a) : true;
    },
    bind(key, b): DepositSigner {
      bound.push({ index: key.index, address: key.address, resume: !!b?.resume });
      const kp = Keypair.fromSeed(key.seed);
      expect(kp.publicKey.toBase58()).toBe(key.address);
      return {
        address: key.address,
        oneTime: { index: key.index },
        funders: o.funders ?? (async () => ['FunderWa11et1111111111111111111111111111111']),
        sendDeposit: (door, x) => (o.send ? o.send(key, door, x) : Promise.resolve(W.sim.deposit(kp.publicKey.toBytes(), door, x))),
      };
    },
  };
  return { signer: { address: '', oneTimeKeys: keys, sendDeposit: async () => { throw new Error('a source never signs'); } } as DepositSigner, bound, freshAsked };
}

const deposits = (A: { wal: { vault(): { all(): { type: string; data: Record<string, string>; status: string }[] } } }) => A.wal.vault().all().filter((e) => e.type === 'deposit');

describe('one-time deposit keys in the core', () => {
  it('draws key 0 of the words, records it, lands, and reads the funders after the funding', async () => {
    const W = world();
    const A = W.mk();
    const { words } = await A.wal.create({ mode: 'recoverable' });
    await A.wal.sync();
    const src = source(W);
    await A.wal.deposit(DOOR, src.signer);
    expect(src.bound).toEqual([{ index: 0n, address: addressOf(words, 0n), resume: false }]);
    const [d] = deposits(A);
    expect(d.data.address).toBe(addressOf(words, 0n));
    expect(d.data.otk).toBe('0');
    expect(d.data.funders).toBe('FunderWa11et1111111111111111111111111111111');
    expect(d.data.fundersUnknown).toBe('');
    // sent: it no longer waits for its funding, before any sync, and it cannot be finished again
    expect(d.data.depositedAt).toBeTruthy();
    expect(A.wal.pendingOneTime()).toEqual([]);
    const id = A.wal.vault().all().find((e) => e.type === 'deposit')!.id;
    await expect(A.wal.resumeOneTime(id, src.signer.oneTimeKeys!)).rejects.toMatchObject({ code: 'deposit-key' });
    W.sim.endEpoch();
    await A.wal.sync();
    expect(A.wal.notes().map((n) => n.v)).toEqual([DOOR]);
  }, 120_000);

  it('funders that cannot be read stay unknown, and the deposit still goes', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create({ mode: 'recoverable' });
    await A.wal.sync();
    await A.wal.deposit(DOOR, source(W, { funders: async () => { throw new Error('read failed'); } }).signer);
    const [d] = deposits(A);
    expect(d.data.fundersUnknown).toBe('1');
    expect(d.data.funders).toBe('');
  }, 120_000);

  it('while the funding is awaited the funders are unknown (an exit asks first)', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create({ mode: 'recoverable' });
    await A.wal.sync();
    let seen: Record<string, string> | null = null;
    const src = source(W, { send: async (key, door, x) => { seen = { ...deposits(A)[0].data }; return W.sim.deposit(new Keypair().publicKey.toBytes(), door, x); } });
    await A.wal.deposit(DOOR, src.signer);
    expect(seen!.fundersUnknown).toBe('1');
    expect(seen!.otk).toBe('0');
  }, 120_000);

  it('never hands a key out twice: each deposit takes the next index, an hour apart', async () => {
    const W = world();
    const A = W.mk();
    const { words } = await A.wal.create({ mode: 'recoverable' });
    await A.wal.sync();
    const src = source(W);
    await A.wal.deposit(DOOR, src.signer);
    // one-time deposits are spaced like one wallet's: the second waits out the hour, and no key is drawn for it
    await expect(A.wal.deposit(DOOR, src.signer)).rejects.toMatchObject({ code: 'deposit-spacing' });
    expect(src.bound).toHaveLength(1);
    W.setClock(W.clock() + 3_601);
    await A.wal.deposit(DOOR, src.signer);
    expect(src.bound.map((b) => b.index)).toEqual([0n, 1n]);
    expect(new Set(deposits(A).map((d) => d.data.address))).toEqual(new Set([addressOf(words, 0n), addressOf(words, 1n)]));
    // the counter kept on the device moved past every key drawn (mutation pass: a key whose entry is lost is still
    // never drawn again from this device)
    expect(new TextDecoder().decode(await A.storage.get('wallet:otkctr'))).toBe('2');
  }, 120_000);

  it('finishes a deposit only with the key its entry names: an entry whose address is not the key of these words is refused', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create({ mode: 'recoverable' });
    await A.wal.sync();
    const partly = Object.assign(new Error('stopped after part of it arrived'), { code: 'funding-stopped-partly' });
    await expect(A.wal.deposit(DOOR, source(W, { send: async () => { throw partly; } }).signer)).rejects.toBe(partly);
    const [p] = A.wal.pendingOneTime();
    await A.wal.vault().update(p.id, { data: { address: new Keypair().publicKey.toBase58() } });
    const src = source(W);
    await expect(A.wal.resumeOneTime(p.id, src.signer.oneTimeKeys!)).rejects.toMatchObject({ code: 'deposit-key' });
    expect(src.bound).toHaveLength(0);
  }, 120_000);

  it('a wallet deposit and a one-time deposit hold each other for the hour, a stranger wallet does not', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create({ mode: 'recoverable' });
    await A.wal.sync();
    const wallet = fresh();
    const walletSigner: DepositSigner = { address: wallet.toBase58(), sendDeposit: async (d, x) => W.sim.deposit(wallet.toBytes(), d, x) };
    await A.wal.deposit(DOOR, walletSigner);
    await expect(A.wal.deposit(DOOR, source(W).signer)).rejects.toMatchObject({ code: 'deposit-spacing' });
    W.setClock(W.clock() + 3_601);
    await A.wal.deposit(DOOR, source(W).signer);
    await expect(A.wal.deposit(DOOR, walletSigner)).rejects.toMatchObject({ code: 'deposit-spacing' });
    // a wallet that never deposited here is held by the one-time deposit too
    const other = fresh();
    await expect(A.wal.deposit(DOOR, { address: other.toBase58(), sendDeposit: async (d, x) => W.sim.deposit(other.toBytes(), d, x) })).rejects.toMatchObject({ code: 'deposit-spacing' });
  }, 120_000);

  it('a key the chain shows used is skipped; a failed read stops before anything is written', async () => {
    const W = world();
    const A = W.mk();
    const { words } = await A.wal.create({ mode: 'recoverable' });
    await A.wal.sync();
    const used = new Set([addressOf(words, 0n), addressOf(words, 1n)]);
    const src = source(W, { fresh: async (a) => !used.has(a) });
    await A.wal.deposit(DOOR, src.signer);
    expect(src.bound.map((b) => b.index)).toEqual([2n]);
    expect(src.freshAsked).toEqual([addressOf(words, 0n), addressOf(words, 1n), addressOf(words, 2n)]);
    W.setClock(W.clock() + 3_601);
    const n = deposits(A).length;
    await expect(A.wal.deposit(DOOR, source(W, { fresh: async () => { throw new Error('read failed'); } }).signer)).rejects.toThrow('read failed');
    expect(deposits(A)).toHaveLength(n);
  }, 120_000);

  it('gives up after 64 used keys, with nothing written', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create({ mode: 'recoverable' });
    await A.wal.sync();
    const src = source(W, { fresh: async () => false });
    await expect(A.wal.deposit(DOOR, src.signer)).rejects.toMatchObject({ code: 'deposit-key' });
    expect(src.freshAsked).toHaveLength(64);
    expect(src.bound).toHaveLength(0);
    expect(deposits(A)).toHaveLength(0);
  }, 120_000);

  it('a signer for another key than the one drawn is refused', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create({ mode: 'recoverable' });
    await A.wal.sync();
    const liar: OneTimeKeys = { bind: (key) => ({ address: fresh().toBase58(), oneTime: { index: key.index }, sendDeposit: async () => 'x' }) };
    await expect(A.wal.deposit(DOOR, { address: '', oneTimeKeys: liar, sendDeposit: async () => 'x' })).rejects.toThrow('not the key asked');
    const liar2: OneTimeKeys = { bind: (key) => ({ address: key.address, oneTime: { index: key.index + 1n }, sendDeposit: async () => 'x' }) };
    await expect(A.wal.deposit(DOOR, { address: '', oneTimeKeys: liar2, sendDeposit: async () => 'x' })).rejects.toThrow('not the key asked');
    expect(deposits(A)).toHaveLength(0);
  }, 120_000);

  it('after a restore from the words, the keys found again are skipped with no read', async () => {
    const W = world();
    const A = W.mk();
    const { words } = await A.wal.create({ mode: 'recoverable' });
    await A.wal.sync();
    await A.wal.deposit(DOOR, source(W).signer);
    W.setClock(W.clock() + 3_601);
    await A.wal.deposit(DOOR, source(W).signer);
    W.sim.endEpoch();
    const B = W.mk();
    await B.wal.restore({ words, mode: 'recoverable' });
    await B.wal.sync();
    W.setClock(W.clock() + 3_601);
    const src = source(W);
    await B.wal.deposit(DOOR, src.signer);
    // keys 0 and 1 are named by the deposits the words found: no read for them, key 2 is the next
    expect(src.freshAsked).toEqual([addressOf(words, 2n)]);
    expect(src.bound.map((b) => b.index)).toEqual([2n]);
  }, 120_000);

  it('a deposit whose funding stopped part way stays pending and is finished later with the same key and secrets', async () => {
    const W = world();
    const A = W.mk();
    const { words } = await A.wal.create({ mode: 'recoverable' });
    await A.wal.sync();
    const partly = Object.assign(new Error('stopped after part of it arrived'), { code: 'funding-stopped-partly' });
    await expect(A.wal.deposit(DOOR, source(W, { send: async () => { throw partly; } }).signer)).rejects.toBe(partly);
    const pend = A.wal.pendingOneTime();
    expect(pend).toHaveLength(1);
    expect(pend[0]).toMatchObject({ door: DOOR, address: addressOf(words, 0n), index: 0n });
    const x0 = deposits(A)[0].data.x;
    let usedX = '';
    const src = source(W, { send: async (key, door, x) => { usedX = Buffer.from(x).toString('hex'); return W.sim.deposit(Keypair.fromSeed(depositKeySeed(msFromWords(words), key.index)).publicKey.toBytes(), door, x); } });
    await A.wal.resumeOneTime(pend[0].id, src.signer.oneTimeKeys!);
    expect(src.bound).toEqual([{ index: 0n, address: addressOf(words, 0n), resume: true }]);
    expect(usedX).toBe(x0);
    W.sim.endEpoch();
    await A.wal.sync();
    expect(A.wal.notes().map((n) => n.v)).toEqual([DOOR]);
    expect(A.wal.pendingOneTime()).toHaveLength(0);
    await expect(A.wal.resumeOneTime(pend[0].id, src.signer.oneTimeKeys!)).rejects.toMatchObject({ code: 'deposit-key' });
  }, 120_000);

  it('a funding stopped before anything arrived is not pending, holds nothing and no hour', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create({ mode: 'recoverable' });
    await A.wal.sync();
    const none = Object.assign(new Error('stopped'), { code: 'funding-stopped', depositNotSent: true });
    await expect(A.wal.deposit(DOOR, source(W, { send: async () => { throw none; } }).signer)).rejects.toBe(none);
    expect(A.wal.pendingOneTime()).toHaveLength(0);
    expect(deposits(A)[0].data.notSentAt).toBeTruthy();
    const id = A.wal.vault().all().find((e) => e.type === 'deposit')!.id;
    await expect(A.wal.resumeOneTime(id, source(W).signer.oneTimeKeys!)).rejects.toMatchObject({ code: 'deposit-key' });
    // the next deposit goes at once, on the next key
    const src = source(W);
    await A.wal.deposit(DOOR, src.signer);
    expect(src.bound.map((b) => b.index)).toEqual([1n]);
  }, 120_000);

  it('create takes the master secret it is given (words mode)', async () => {
    const W = world();
    const A = W.mk();
    const ms = new Uint8Array(32).fill(7);
    const { words } = await A.wal.create({ mode: 'recoverable', ms });
    expect(msFromWords(words)).toEqual(ms);
    await expect(W.mk().wal.create({ ms: new Uint8Array(31) })).rejects.toThrow('32 bytes');
  }, 120_000);
});
