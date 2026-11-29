/**
 * Option d (wallet-2026-11-04) in the wallet core: the core draws a one-time deposit key from the 24 words for each
 * deposit, never hands one out twice (not after a restore, not when the chain shows it used), spaces one-time deposits
 * like the deposits of one wallet, reads the key's funders once the funding arrived, and finishes a deposit whose page
 * closed while it waited.
 */
import { describe, expect, it, vi } from 'vitest';
import { Keypair } from '@solana/web3.js';
import { crowd, fresh, world } from './world.js';
import { depositKeySeed, msFromWords } from '../src/keys.js';
import type { DepositSigner, OneTimeKeys } from '../src/wallet/types.js';
import { DEFAULT_POOL_PARAMS } from '../src/constants';
import { ENVELOPE_FUNDING_DOORS, ENVELOPE_NOTE_CAP } from '../src/fixedEnvelope';

type W = ReturnType<typeof world>;
const DOOR = 50_000_000n;
const addressOf = (words: string[], i: bigint) => Keypair.fromSeed(depositKeySeed(msFromWords(words), i)).publicKey.toBase58();

it.each(['six-to-nine', 'fee-change'])('keeps partly funded keys pending before binding a signer if the approved terms changed: %s', async (change) => {
  const face = 1_000_000_000n;
  const nine = { ...DEFAULT_POOL_PARAMS, C_note: ENVELOPE_NOTE_CAP, claimsOn: true, doors: ENVELOPE_FUNDING_DOORS, depositFeeBps: 100n };
  const six = { ...nine, doors: nine.doors.filter(d => d === face || d >= 5n * face) };
  let live = change === 'six-to-nine' ? six : nine;
  const W = world();
  const A = W.mk({ wrapChain: chain => ({ ...chain, params: async () => live }) });
  await A.wal.create();
  const held = source(W, { send: async () => { throw new Error('funding stopped partway'); } });
  await expect(A.wal.deposit(face, held.signer)).rejects.toThrow('funding stopped partway');
  const [pending] = A.wal.pendingOneTime();
  live = { ...nine, depositFeeBps: 125n };
  const resume = source(W);
  await expect(A.wal.resumeOneTime(pending.id, resume.signer.oneTimeKeys!)).rejects.toThrow('deposit terms changed');
  expect(resume.bound).toHaveLength(0);
  expect(A.wal.pendingOneTime()).toEqual([pending]);
  const old = A.wal.vault().get(pending.id)!;
  const accepted = { address: pending.address, expectedFee: 12_500_000n };
  const verified = vi.fn(async () => {});
  const send = vi.fn(async (_door: bigint, _x: Uint8Array, _fee?: bigint) => 'repriced-sig');
  const signer: OneTimeKeys = {
    verifyRequote: verified,
    bind(key) {
      expect(key.address).toBe(pending.address);
      return { address: key.address, oneTime: { index: key.index }, sendDeposit: send };
    },
  };
  await expect(A.wal.resumeOneTime(pending.id, signer, { ...accepted, expectedFee: 0n })).rejects.toMatchObject({ code: 'deposit-quote', quote: { fee: accepted.expectedFee } });
  await expect(A.wal.resumeOneTime(pending.id, signer, { ...accepted, address: 'other' })).rejects.toMatchObject({ code: 'deposit-quote' });
  expect(verified).not.toHaveBeenCalled();
  verified.mockRejectedValueOnce(Object.assign(new Error('already spent'), { code: 'key-used' }));
  await expect(A.wal.resumeOneTime(pending.id, signer, accepted)).rejects.toMatchObject({ code: 'key-used' });
  expect(A.wal.vault().get(pending.id)).toEqual(old);
  verified.mockImplementationOnce(async () => { live = { ...live, depositFeeBps: 150n }; });
  await expect(A.wal.resumeOneTime(pending.id, signer, accepted)).rejects.toMatchObject({ code: 'deposit-quote' });
  expect(A.wal.vault().get(pending.id)).toEqual(old);
  live = { ...live, depositFeeBps: 125n };
  let finishCheck!: () => void;
  let started!: () => void;
  const checking = new Promise<void>(resolve => { started = resolve; });
  verified.mockImplementationOnce(() => new Promise(resolve => { finishCheck = resolve; started(); }));
  const running = A.wal.resumeOneTime(pending.id, signer, accepted);
  await checking;
  await expect(A.wal.resumeOneTime(pending.id, signer, accepted)).rejects.toMatchObject({ code: 'funding-busy' });
  expect(send).not.toHaveBeenCalled();
  finishCheck();
  await expect(running).resolves.toBe('repriced-sig');
  expect(verified).toHaveBeenCalledWith(pending.address, pending.sentAt);
  expect(send.mock.calls).toHaveLength(1);
  const [door, x, fee] = send.mock.calls[0];
  expect([door, Buffer.from(x).toString('hex'), fee]).toEqual([face, old.data.x, accepted.expectedFee]);
  expect(A.wal.vault().get(pending.id)).toMatchObject({ value: '1000650000', data: { expectedEnvelopeFee: '12500000', address: pending.address } });
  expect(A.wal.pendingOneTime()).toEqual([]);
});

/**
 * a source whose keys "receive" their funding at once (or once `funded` settles) and land their deposit in the
 * simulated pool, first funded by `funder` in the windows (fix 6); like oneTimeSigner, a key runs the core's spacing
 * gate (beforeBroadcast) once funded, right before it signs
 */
function source(W: W, o: { funders?: () => Promise<string[]>; fresh?: (a: string) => Promise<boolean>; send?: (key: { index: bigint; address: string }, door: bigint, x: Uint8Array) => Promise<string>; funded?: Promise<void>; waiting?: () => void; funder?: Uint8Array; sent?: () => void; confirmed?: Promise<void> } = {}) {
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
        sendDeposit: async (door, x) => {
          if (o.send) return o.send(key, door, x);
          o.waiting?.();
          await o.funded;
          b?.beforeBroadcast?.();
          const sig = W.sim.deposit(kp.publicKey.toBytes(), door, x, o.funder);
          // broadcast; the confirmation may take a while
          o.sent?.();
          await o.confirmed;
          return sig;
        },
      };
    },
  };
  return { signer: { address: '', oneTimeKeys: keys, sendDeposit: async () => { throw new Error('a source never signs'); } } as DepositSigner, bound, freshAsked };
}

/** the wallet's clock and the chain's move together */
const wait = (W: W, s: number) => { W.sim.unixTs += s; W.setClock(W.sim.unixTs); };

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

  it('D17 (merge-2026-11-08 repair): a key whose funding arrives late goes out an hour after the last deposit went out, not before; until then it waits, pending', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create({ mode: 'recoverable' });
    await A.wal.sync();
    let fund!: () => void;
    let waiting!: () => void;
    const isWaiting = new Promise<void>((ok) => { waiting = ok; });
    const first = A.wal.deposit(DOOR, source(W, { funded: new Promise<void>((ok) => { fund = ok; }), waiting }).signer);
    first.catch(() => {});
    await isWaiting;
    // an hour after the first press, its funding still awaited: the next deposit is allowed and goes out at once
    wait(W, 3_601);
    const n0 = W.sim.seq;
    await A.wal.deposit(DOOR, source(W).signer);
    expect(W.sim.seq - n0).toBe(1n);
    // the first key's funding arrives 99 s later: going out then would put two deposits of the balance 99 s apart
    wait(W, 99);
    fund();
    await expect(first).rejects.toMatchObject({ code: 'deposit-spacing' });
    expect(W.sim.seq - n0).toBe(1n);
    const pend = A.wal.pendingOneTime();
    expect(pend).toHaveLength(1);
    expect(pend[0].index).toBe(0n);
    // "Finish it" counts from the second deposit's broadcast: refused before the hour, then it goes with the same key
    await expect(A.wal.resumeOneTime(pend[0].id, source(W).signer.oneTimeKeys!)).rejects.toMatchObject({ code: 'deposit-spacing' });
    wait(W, 3_600);
    await A.wal.resumeOneTime(pend[0].id, source(W).signer.oneTimeKeys!);
    expect(W.sim.seq - n0).toBe(2n);
    expect(A.wal.pendingOneTime()).toHaveLength(0);
  }, 120_000);

  it('D17 (merge-2026-11-08 repair): finishing a pending deposit is a deposit too, never within the hour of another one', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create({ mode: 'recoverable' });
    await A.wal.sync();
    const partly = Object.assign(new Error('stopped after part of it arrived'), { code: 'funding-stopped-partly' });
    await expect(A.wal.deposit(DOOR, source(W, { send: async () => { throw partly; } }).signer)).rejects.toBe(partly);
    const [pend] = A.wal.pendingOneTime();
    wait(W, 3_601);
    const n0 = W.sim.seq;
    await A.wal.deposit(DOOR, source(W).signer);
    wait(W, 49);
    const src = source(W);
    await expect(A.wal.resumeOneTime(pend.id, src.signer.oneTimeKeys!)).rejects.toMatchObject({ code: 'deposit-spacing' });
    expect(src.bound).toHaveLength(0);
    expect(W.sim.seq - n0).toBe(1n);
    wait(W, 3_600);
    await A.wal.resumeOneTime(pend.id, src.signer.oneTimeKeys!);
    expect(src.bound.map((b) => b.resume)).toEqual([true]);
    expect(W.sim.seq - n0).toBe(2n);
  }, 120_000);

  it('D17 (merge-2026-11-08 repair): a resumed key whose rest arrives late waits too, when another deposit went out meanwhile', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create({ mode: 'recoverable' });
    await A.wal.sync();
    const partly = Object.assign(new Error('stopped after part of it arrived'), { code: 'funding-stopped-partly' });
    await expect(A.wal.deposit(DOOR, source(W, { send: async () => { throw partly; } }).signer)).rejects.toBe(partly);
    const [pend] = A.wal.pendingOneTime();
    wait(W, 3_601);
    let fund!: () => void;
    let waiting!: () => void;
    const isWaiting = new Promise<void>((ok) => { waiting = ok; });
    const resumed = A.wal.resumeOneTime(pend.id, source(W, { funded: new Promise<void>((ok) => { fund = ok; }), waiting }).signer.oneTimeKeys!);
    resumed.catch(() => {});
    await isWaiting;
    const n0 = W.sim.seq;
    await A.wal.deposit(DOOR, source(W).signer);
    wait(W, 99);
    fund();
    await expect(resumed).rejects.toMatchObject({ code: 'deposit-spacing' });
    expect(W.sim.seq - n0).toBe(1n);
    expect(A.wal.pendingOneTime().map((p) => p.id)).toEqual([pend.id]);
  }, 120_000);

  it('D17 (merge-2026-11-08 repair): two keys funded together: the second to reach its gate waits, even while the first is still being confirmed', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create({ mode: 'recoverable' });
    await A.wal.sync();
    const later = () => { let ok!: () => void; const p = new Promise<void>((r) => { ok = r; }); return { p, ok }; };
    const [fundA, waitsA, sentA, confirmA, fundB, waitsB] = [later(), later(), later(), later(), later(), later()];
    const n0 = W.sim.seq;
    const first = A.wal.deposit(DOOR, source(W, { funded: fundA.p, waiting: waitsA.ok, sent: sentA.ok, confirmed: confirmA.p }).signer);
    await waitsA.p;
    wait(W, 3_601);
    const second = A.wal.deposit(DOOR, source(W, { funded: fundB.p, waiting: waitsB.ok }).signer);
    second.catch(() => {});
    await waitsB.p;
    fundA.ok();
    await sentA.p;
    wait(W, 10);
    fundB.ok();
    await expect(second).rejects.toMatchObject({ code: 'deposit-spacing' });
    confirmA.ok();
    await first;
    expect(W.sim.seq - n0).toBe(1n);
    expect(A.wal.pendingOneTime()).toHaveLength(1);
  }, 120_000);

  it('D17: the pieces of one chained funding pass each other\'s gates; another deposit waits for them', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create({ mode: 'recoverable' });
    await A.wal.sync();
    const chain = 'c'.repeat(32);
    const n0 = W.sim.seq;
    await A.wal.deposit(DOOR, source(W).signer, { chain });
    await A.wal.deposit(DOOR, source(W).signer, { chain });
    expect(W.sim.seq - n0).toBe(2n);
    await expect(A.wal.deposit(DOOR, source(W).signer)).rejects.toMatchObject({ code: 'deposit-spacing' });
  }, 120_000);

  it('after a restore from the words, the first funder the synced windows show for a key found again is its funder; other wallets stay unknown (merge-2026-11-08 repair)', async () => {
    const W = world();
    const A = W.mk();
    const { words } = await A.wal.create({ mode: 'recoverable' });
    await A.wal.sync();
    const P = fresh();
    await A.wal.deposit(DOOR, source(W, { funder: P.toBytes(), funders: async () => [P.toBase58()] }).signer);
    expect(A.wal.selfLinkFor(P.toBase58())).toEqual({ kind: 'funder', address: P.toBase58() });
    W.sim.endEpoch();
    W.sim.endEpoch();
    const B = W.mk();
    await B.wal.restore({ words, mode: 'recoverable' });
    await B.wal.sync();
    expect(B.wal.selfLinkFor(addressOf(words, 0n))).toEqual({ kind: 'own-deposit-wallet', address: addressOf(words, 0n) });
    // an exit to P is the user's own withdrawal (the exit guard, the dilution), as before the restore
    expect(B.wal.selfLinkFor(P.toBase58())).toEqual({ kind: 'funder', address: P.toBase58() });
    // the key's other funders could not come back with the words: any other wallet still asks first (fix3)
    expect(B.wal.selfLinkFor(fresh().toBase58())).toMatchObject({ kind: 'funders-unknown' });
  }, 120_000);

  it('fix 6 with option d (merge-2026-11-08 repair): two one-time deposits one wallet funded are that wallet one hop back, so the payment they would make together carries the notice', async () => {
    // a payment of 0.08 SOL: R(a + F) = 0.1 SOL, the two 0.05 SOL deposits. 25 strangers of 0.05 SOL (their pairs make
    // the sum, by address), then 25 of 0.5 SOL (the crowd and the timing): only the sum one hop back is short
    const guardOf = async (window: (Uint8Array | undefined)[], read: (string | null)[]) => {
      const W = world();
      const A = W.mk();
      await A.wal.create({ mode: 'recoverable' });
      await A.wal.sync();
      for (let i = 0; i < 2; i++) {
        if (i) wait(W, 3_601);
        const r = read[i];
        await A.wal.deposit(DOOR, source(W, { funder: window[i], funders: async () => { if (r === null) throw new Error('read failed'); return [r]; } }).signer);
      }
      crowd(W.sim, 25, DOOR);
      crowd(W.sim, 25, 500_000_000n);
      W.sim.endEpoch(); W.sim.endEpoch(); W.sim.endEpoch();
      wait(W, 400);
      await A.wal.sync();
      expect(A.wal.balance().v2.ready).toBe(2n * DOOR);
      return A.wal.planPayment({ to: { kind: 'claim' }, amountLamports: 80_000_000n }).guard;
    };
    const sum = (g: { reasons: { code: string; blocking: boolean; crowd?: number }[] }) => g.reasons.find((r) => r.code === 'top-up-sum');
    const P = fresh();
    // the windows show P as both keys' first funder
    const byWindow = await guardOf([P.toBytes(), P.toBytes()], [P.toBase58(), P.toBase58()]);
    expect(sum(byWindow)).toMatchObject({ blocking: true, crowd: 1 });
    expect(byWindow).toMatchObject({ verdict: 'send', notice: true });
    // windows without funders: the funders the wallet read after each funding link them (own.links)
    const byRecord = await guardOf([undefined, undefined], [P.toBase58(), P.toBase58()]);
    expect(sum(byRecord)).toMatchObject({ blocking: true, crowd: 1 });
    expect(byRecord.notice).toBe(true);
    // funders that could not be read, windows without them: they may be one wallet (fix3: unknown is not none)
    const unread = await guardOf([undefined, undefined], [null, null]);
    expect(sum(unread)).toMatchObject({ blocking: true, crowd: 1 });
    expect(unread.notice).toBe(true);
    // positive control: two funders nothing links, the same pool: no notice (the crowd, the timing and the pairs pass)
    const P2 = fresh();
    const apart = await guardOf([P.toBytes(), P2.toBytes()], [P.toBase58(), P2.toBase58()]);
    expect(sum(apart)).toBeUndefined();
    expect(apart.verdict).toBe('send');
    expect(apart.notice).toBeFalsy();
  }, 240_000);

  it('the wallet route and a one-time address with a funder in common carry the notice; the crowd stays (merge-2026-11-08 repair, review session 3)', async () => {
    // a payment of 0.08 SOL: R(a + F) = 0.1 SOL, one 0.05 SOL deposit from the connected wallet P (first funder E in the
    // windows) and one from a one-time key Q funded. Q also paid P: one hop back, read through every funder, both
    // deposits sit under Q. Same pool as above: only that sum is short
    const P = fresh();
    const E = fresh();
    const Q = fresh();
    const guardOf = async (paidP: string) => {
      const W = world();
      const A = W.mk();
      await A.wal.create({ mode: 'recoverable' });
      await A.wal.sync();
      const wallet: DepositSigner = { address: P.toBase58(), funders: async () => [paidP], sendDeposit: async (door, x) => W.sim.deposit(P.toBytes(), door, x, E.toBytes()) };
      await A.wal.deposit(DOOR, wallet);
      wait(W, 3_601);
      await A.wal.deposit(DOOR, source(W, { funder: Q.toBytes(), funders: async () => [Q.toBase58()] }).signer);
      crowd(W.sim, 25, DOOR);
      crowd(W.sim, 25, 500_000_000n);
      W.sim.endEpoch(); W.sim.endEpoch(); W.sim.endEpoch();
      wait(W, 400);
      await A.wal.sync();
      expect(A.wal.balance().v2.ready).toBe(2n * DOOR);
      expect(deposits(A).map((e) => e.data.funders)).toEqual([paidP, Q.toBase58()]);
      return A.wal.planPayment({ to: { kind: 'claim' }, amountLamports: 80_000_000n }).guard;
    };
    const sum = (g: { reasons: { code: string; blocking: boolean; crowd?: number }[] }) => g.reasons.find((r) => r.code === 'top-up-sum');
    const crowds = (g: { reasons: { code: string; crowd?: number }[] }) => g.reasons.filter((r) => r.code === 'crowd' || r.code === 'timing').map((r) => r.crowd);
    const joined = await guardOf(Q.toBase58());
    expect(sum(joined)).toMatchObject({ blocking: true, crowd: 1 });
    expect(joined).toMatchObject({ verdict: 'send', notice: true });
    // positive control: P paid by someone else, the same pool: no notice, and the same crowd and timing as above
    const apart = await guardOf(fresh().toBase58());
    expect(sum(apart)).toBeUndefined();
    expect(apart.notice).toBeFalsy();
    expect(crowds(joined)).toEqual(crowds(apart));
  }, 240_000);

  it('create takes the master secret it is given (words mode)', async () => {
    const W = world();
    const A = W.mk();
    const ms = new Uint8Array(32).fill(7);
    const { words } = await A.wal.create({ mode: 'recoverable', ms });
    expect(msFromWords(words)).toEqual(ms);
    await expect(W.mk().wal.create({ ms: new Uint8Array(31) })).rejects.toThrow('32 bytes');
  }, 120_000);
});
