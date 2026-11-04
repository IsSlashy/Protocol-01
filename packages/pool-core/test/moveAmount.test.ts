/**
 * privacy-2026-11 fix 5 (plan review W4): a balance brought in from its 24 words moves into the current one by private
 * payments, one VJS each. The amount of the next move is the largest one-VJS payment of its ready notes with a clean
 * change (moveAmount.moveAmount); "everything less F" waits for ever once three notes or two trees are held.
 */
import { describe, expect, it } from 'vitest';
import { moveAmount } from '../src/moveAmount';
import { planVjs, PlanError } from '../src/vjs';
import { DEFAULT_POOL_PARAMS as P } from '../src/constants';
import type { OwnNote } from '../src/notes';
import { PublicKey } from '@solana/web3.js';
import { platformCsprng, randomBytes } from '../src/rng';
import { crowd, world } from './world.js';

const SOL = 1_000_000_000n;
let n = 0;
function note(v: bigint, o: { g?: bigint; era?: bigint; state?: OwnNote['state']; idx?: number } = {}): OwnNote {
  n++;
  return { id: `n${n}`, v, g: o.g ?? 0n, era: o.era ?? 0n, idx: o.idx ?? n, state: o.state ?? 'ready', cm: Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? n & 0xff : i === 1 ? n >> 8 : 0)) } as unknown as OwnNote;
}
const request = (amount: bigint) => ({ kind: 'request', amount, request: {} as never, requestId: 'r' }) as never;

describe('privacy-2026-11 fix 5: the amount of the next move', () => {
  it('one note: all of it less F; two of one tree: both less F; two trees: the larger alone', () => {
    expect(moveAmount([note(SOL)], P)).toBe(SOL - P.F);
    expect(moveAmount([note(SOL), note(SOL / 2n)], P)).toBe(SOL + SOL / 2n - P.F);
    expect(moveAmount([note(SOL, { g: 0n }), note(SOL / 2n, { g: 1n })], P)).toBe(SOL - P.F);
    expect(moveAmount([note(SOL, { era: 0n }), note(SOL / 2n, { era: 1n })], P)).toBe(SOL - P.F);
  });

  it('three notes of one tree: the best pair; the one left moves next', () => {
    const ns = [note(SOL), note(2n * SOL), note(SOL / 5n)];
    expect(moveAmount(ns, P)).toBe(3n * SOL - P.F);
    // positive control: "everything less F" is no VJS (three inputs)
    expect(() => planVjs(ns, request(ns.reduce((s, x) => s + x.v, 0n) - P.F), P, 'x')).toThrow(PlanError);
    expect(moveAmount([ns[2]], P)).toBe(SOL / 5n - P.F);
  });

  it('never above C_note, and never a change between 0 and V_min (it would be abandoned)', () => {
    expect(moveAmount([note(6n * SOL), note(6n * SOL)], P)).toBe(P.C_note);
    const a = moveAmount([note(5n * SOL), note(5n * SOL + 2_000_000n)], P)!;
    expect(a).toBe(10n * SOL + 2_000_000n - P.F - P.V_min);
    expect(a).toBeLessThan(P.C_note);
  });

  it('nothing ready, or too little: null; a maturing or spent note is not counted; one note twice is not a pair', () => {
    expect(moveAmount([], P)).toBeNull();
    expect(moveAmount([note(P.V_min + P.F - 1n)], P)).toBeNull();
    expect(moveAmount([note(P.V_min + P.F)], P)).toBe(P.V_min);
    expect(moveAmount([note(SOL, { state: 'maturing' as OwnNote['state'] })], P)).toBeNull();
    expect(moveAmount([note(SOL, { state: 'spent' })], P)).toBeNull();
    const one = note(SOL);
    expect(moveAmount([one, { ...one, id: 'copy' }], P)).toBe(SOL - P.F);
  });

  it('every amount it gives is a VJS the planner makes with a clean change (nothing abandoned), over 400 random balances', () => {
    let rnd = 7;
    const next = () => ((rnd = (rnd * 1_103_515_245 + 12_345) % 2_147_483_648), rnd);
    for (let k = 0; k < 400; k++) {
      const count = 1 + (next() % 6);
      const ns = Array.from({ length: count }, () => note(BigInt(next() % 7_000) * 1_000_000n + BigInt(next() % 1_000), { g: BigInt(next() % 2) }));
      const a = moveAmount(ns, P);
      if (a === null) {
        // nothing moves: no note or pair reaches V_min + F
        for (const x of ns) expect(x.v < P.V_min + P.F).toBe(true);
        continue;
      }
      expect(a).toBeGreaterThanOrEqual(P.V_min);
      expect(a).toBeLessThanOrEqual(P.C_note);
      const vp = planVjs(ns, request(a), P, 'x');
      expect(vp.delta, `${ns.map((x) => `${x.v}@${x.g}`)} -> ${a}`).toBe(0n);
    }
  });
});

describe('privacy-2026-11 fix 5: a move lands (real proofs, the simulated pool)', () => {
  it('two notes of one tree move in one VJS to a request of the other balance; nothing is left to move', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await A.wal.create(); await B.wal.create();
    for (const door of [SOL, SOL / 2n]) {
      const from = new PublicKey(randomBytes(platformCsprng, 32));
      await A.wal.deposit(door, { address: from.toBase58(), sendDeposit: async (d, x) => W.sim.deposit(from.toBytes(), d, x) });
    }
    W.sim.endEpoch();
    crowd(W.sim);
    W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync(); await B.wal.sync();
    expect(A.wal.balance().v2.ready).toBe(SOL + SOL / 2n);
    const a = A.wal.moveAmount()!;
    expect(a).toBe(SOL + SOL / 2n - P.F);
    const req = await B.wal.createRequest({ amountLamports: a });
    const plan = A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: a });
    expect(plan.route.route).toBe('v2');
    expect(plan.abandonLamports).toBe(0n);
    await A.wal.send(await A.wal.prepare(plan), { waitLandingMs: 30_000 });
    W.sim.endEpoch();
    await A.wal.sync(); await B.wal.sync();
    expect(B.wal.balance().v2.lamports).toBe(a);
    expect(A.wal.balance().v2.lamports).toBe(0n);
    expect(A.wal.moveAmount()).toBeNull();
  }, 300_000);
});
