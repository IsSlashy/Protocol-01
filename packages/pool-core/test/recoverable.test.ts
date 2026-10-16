/**
 * Recoverable mode as SPEC-DELTA 4.1 says (founder 2026-10-07 points 78 and 79): every own secret is a hash of ms and an
 * index (a deposit takes beta_i with dep_i, a request beta_i with req_i, a static address beta_d), and "recovery from the
 * 24 words finds everything by scanning". Before this, a recoverable deposit drew its beta from the CSPRNG and a request
 * drew S and beta, so the words alone found nothing a vault did not hold.
 */
import { describe, expect, it } from 'vitest';
import { crowd, fresh, world } from './world.js';
import { shortLinkKeys } from '../src/shortLink.js';

const SOL = 1_000_000_000n;
type W = ReturnType<typeof world>;

function depositor(W: W) {
  const a = fresh();
  return { address: a.toBase58(), sendDeposit: async (door: bigint, x: Uint8Array) => W.sim.deposit(a.toBytes(), door, x) };
}

describe('recoverable mode: the words alone (SPEC-DELTA 4.1)', () => {
  it('a deposit is found again on a new device from the 24 words, with the same commitment and value', async () => {
    const W = world();
    const A = W.mk();
    const { words } = await A.wal.create({ mode: 'recoverable' });
    await A.wal.sync();
    await A.wal.deposit(SOL, depositor(W));
    await A.wal.deposit(200_000_000n, depositor(W));
    W.sim.endEpoch();
    await A.wal.sync();
    const before = A.wal.notes().map((n) => [n.cm && Buffer.from(n.cm).toString('hex'), n.v]).sort();
    expect(before).toHaveLength(2);
    const B = W.mk();
    await B.wal.restore({ words, mode: 'recoverable' });
    await B.wal.sync();
    expect(B.wal.notes().map((n) => [n.cm && Buffer.from(n.cm).toString('hex'), n.v]).sort()).toEqual(before);
  }, 120_000);

  it('a static address is the same again after a restore (its blind beta_d derives from the words)', async () => {
    const W = world();
    const A = W.mk();
    const { words } = await A.wal.create({ mode: 'recoverable' });
    const text = (await A.wal.staticAddress()).text;
    const B = W.mk();
    await B.wal.restore({ words, mode: 'recoverable' });
    expect((await B.wal.staticAddress()).text).toBe(text);
  }, 120_000);

  it('short links (founder 2026-10-16): the Styx address keeps its short link after a restore from the words; another wallet\'s links share nothing with it, and no link shows another', async () => {
    const W = world();
    const A = W.mk();
    const { words } = await A.wal.create({ mode: 'recoverable' });
    const text = (await A.wal.staticAddress()).text;
    const req = (await A.wal.createRequest({})).text;
    const a = A.wal.shortLinkSecrets('address', text);
    const B = W.mk();
    await B.wal.restore({ words, mode: 'recoverable' });
    expect((await B.wal.staticAddress()).text).toBe(text);
    expect(B.wal.shortLinkSecrets('address', text)).toEqual(a);
    const C = W.mk();
    await C.wal.create({ mode: 'recoverable' });
    const all = (x: { s: Uint8Array; owner: Uint8Array; r: Uint8Array }) => { const k = shortLinkKeys(x.s); return [x.s, x.owner, x.r, k.id, k.key]; };
    const windows = (bs: Uint8Array[]) => new Set(bs.flatMap((b) => Array.from({ length: b.length - 7 }, (_, i) => Buffer.from(b.subarray(i, i + 8)).toString('hex'))));
    // the same address text in another wallet, that wallet's own address, and A's request: no 8-byte window in common
    const theirs = [C.wal.shortLinkSecrets('address', text), C.wal.shortLinkSecrets('address', (await C.wal.staticAddress()).text)];
    const mine = windows(all(a));
    for (const x of [...theirs, A.wal.shortLinkSecrets('request', req)]) for (const w of windows(all(x))) expect(mine.has(w)).toBe(false);
    // nor with the payload itself
    for (const w of windows([new TextEncoder().encode(text)])) expect(mine.has(w)).toBe(false);
  }, 120_000);

  it('after a restore, a request handed out before is never handed out again', async () => {
    const W = world();
    const A = W.mk();
    const { words } = await A.wal.create({ mode: 'recoverable' });
    const old = await A.wal.createRequest({});
    const B = W.mk();
    await B.wal.restore({ words, mode: 'recoverable' });
    await B.wal.sync();
    const texts = new Set([old.text]);
    for (let k = 0; k < 5; k++) texts.add((await B.wal.createRequest({})).text);
    expect(texts.size).toBe(6);
  }, 120_000);

  it('an open-amount request paid after the restore is found from the words', async () => {
    const W = world();
    const A = W.mk();
    const { words } = await A.wal.create({ mode: 'recoverable' });
    const req = await A.wal.createRequest({});
    const B = W.mk();
    await B.wal.restore({ words, mode: 'recoverable' });
    const P = W.mk();
    await P.wal.create();
    await P.wal.deposit(SOL, depositor(W));
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await P.wal.sync();
    await P.wal.send(await P.wal.prepare(P.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 300_000_000n })), { waitLandingMs: 30_000 });
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await B.wal.sync();
    expect(B.wal.balance().v2.lamports).toBe(300_000_000n);
  }, 600_000);
});

describe('recoverable mode: everything from the words alone (decision 79)', () => {
  const unspent = (m: { wal: { notes(): { cm?: Uint8Array; v: bigint; state: string }[] } }) =>
    m.wal.notes().filter((n) => n.state !== 'spent').map((n) => `${Buffer.from(n.cm!).toString('hex')}:${n.v}`).sort();
  async function settle(W: W, ...ms: { wal: { sync(): Promise<unknown> } }[]) {
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    for (const m of ms) await m.wal.sync();
  }

  it('a deposit, the change of three payments, open and fixed request payments and a static payment come back with the same notes and values, and spend', async () => {
    const W = world();
    const A = W.mk();
    const B = W.mk();
    const { words: wordsA } = await A.wal.create({ mode: 'recoverable' });
    const { words: wordsB } = await B.wal.create({ mode: 'recoverable' });
    await A.wal.sync();
    await B.wal.sync();
    await A.wal.deposit(SOL, depositor(W));
    await A.wal.deposit(SOL, depositor(W));
    const open = await B.wal.createRequest({});
    const fixed = await B.wal.createRequest({ amountLamports: 200_000_000n });
    const stat = (await B.wal.staticAddress()).text;
    await settle(W, A, B);
    const pay = async (to: Parameters<typeof A.wal.planPayment>[0]['to'], amount: bigint) => {
      await A.wal.send(await A.wal.prepare(A.wal.planPayment({ to, amountLamports: amount })), { waitLandingMs: 30_000 });
      await settle(W, A, B);
    };
    await pay({ kind: 'request', text: open.text }, 300_000_000n);
    await pay({ kind: 'request', text: fixed.text }, 200_000_000n);
    await pay({ kind: 'static', text: stat }, 100_000_000n);
    const a = unspent(A);
    const b = unspent(B);
    expect(B.wal.balance().v2.lamports).toBe(600_000_000n);
    expect(a.length).toBeGreaterThan(0);
    // a new device for each, the words alone
    const A2 = W.mk();
    const B2 = W.mk();
    await A2.wal.restore({ words: wordsA, mode: 'recoverable' });
    await B2.wal.restore({ words: wordsB, mode: 'recoverable' });
    await A2.wal.sync();
    await B2.wal.sync();
    expect(unspent(A2)).toEqual(a);
    expect(unspent(B2)).toEqual(b);
    expect(B2.wal.balance().v2.lamports).toBe(600_000_000n);
    // still spendable: the restored payee pays a fresh request of a third wallet
    const C = W.mk();
    await C.wal.create();
    await C.wal.sync();
    const toC = await C.wal.createRequest({});
    await B2.wal.send(await B2.wal.prepare(B2.wal.planPayment({ to: { kind: 'request', text: toC.text }, amountLamports: 150_000_000n })), { waitLandingMs: 30_000 });
    await settle(W, C);
    expect(C.wal.balance().v2.lamports).toBe(150_000_000n);
  }, 900_000);
});
