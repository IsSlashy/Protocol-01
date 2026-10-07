/**
 * Recoverable mode as SPEC-DELTA 4.1 says (founder 2026-10-07 points 78 and 79): every own secret is a hash of ms and an
 * index (a deposit takes beta_i with dep_i, a request beta_i with req_i, a static address beta_d), and "recovery from the
 * 24 words finds everything by scanning". Before this, a recoverable deposit drew its beta from the CSPRNG and a request
 * drew S and beta, so the words alone found nothing a vault did not hold.
 */
import { describe, expect, it } from 'vitest';
import { crowd, fresh, world } from './world.js';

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
