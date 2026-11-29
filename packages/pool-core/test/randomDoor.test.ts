/**
 * privacy-2026-11 fix 2 (plan review of 2026-10-19, "the door is deterministic"): the top-up of a scheduled send is
 * drawn uniformly with the CSPRNG among the quiet covering top-ups of the best class whose door sum is at most twice
 * the smallest one. The telling rule, the change rule and the one-door mode stay as they were; the wallet keeps its draw
 * for one payment until its next deposit, so the screen's door and fee are the ones deposited.
 */
import { describe, expect, it } from 'vitest';
import { drawIndex, planPaymentTopUp, topUpChoices } from '../src/topup';
import { DEFAULT_POOL_PARAMS as P, mintedValue, type PoolParams } from '../src/constants';
import { sumMatches } from '../src/guard';
import { platformCsprng, type Csprng } from '../src/rng';
import { PublicKey } from '@solana/web3.js';
import type { DepositSigner, OneTimeKeys } from '../src/wallet/types';
import { fresh, world } from './world.js';

const SOL = 1_000_000_000n;
const key = (xs: bigint[]) => xs.join('+');

/**
 * The rule written again from the brief, without the planner's code: every top-up of one door (or two when not
 * oneDoor), alone or beside one held note, that covers amount + F with a change within C_note; its class is
 * (telling, a change of neither 0 nor at least V_min, the number of doors); the best class wins; inside it, when it is
 * quiet, every door list whose door sum is at most twice the class's smallest door sum.
 */
function expected(amount: bigint, p: PoolParams, notes: bigint[], oneDoor = false): string[] | null {
  const need = amount + p.F;
  const held = notes.filter((v) => v > 0n);
  if (held.some((v) => v >= need) || held.some((v, i) => held.some((w, j) => j > i && v + w >= need))) return [''];
  const lists: bigint[][] = [];
  for (const d of p.doors) lists.push([d]);
  if (!oneDoor) for (const d of p.doors) for (const e of p.doors) if (e <= d) lists.push([d, e]);
  type Row = { list: bigint[]; cls: string; sum: bigint; minted: bigint };
  const rows: Row[] = [];
  for (const list of lists) {
    for (const withNote of [0n, ...held]) {
      if (withNote > 0n && list.length !== 1) continue;
      const sum = list.reduce((a, b) => a + b, 0n);
      const minted = list.reduce((a, b) => a + mintedValue(b, p.depositFeeBps), 0n);
      const total = minted + withNote;
      if (total < need || total - need > p.C_note) continue;
      const tells = [sum, minted, ...list, ...list.map((d) => mintedValue(d, p.depositFeeBps)), ...(withNote ? [total] : [])].some((x) => sumMatches(x, amount, p));
      const ch = total - need;
      rows.push({ list, cls: `${tells ? 1 : 0}${ch === 0n || ch >= p.V_min ? 0 : 1}${list.length}`, sum, minted });
    }
  }
  if (!rows.length) return null;
  const best = rows.map((r) => r.cls).sort()[0];
  const inCls = rows.filter((r) => r.cls === best);
  if (best[0] === '1') {
    const m = inCls.reduce((a, r) => (r.minted < a.minted ? r : a));
    return [key(m.list)];
  }
  const min = inCls.reduce((a, r) => (r.sum < a ? r.sum : a), inCls[0].sum);
  return [...new Set(inCls.filter((r) => r.sum <= 2n * min).map((r) => key([...r.list].sort((a, b) => (a < b ? 1 : -1)))))].sort();
}

const asSet = (c: bigint[][] | null) => (c === null ? null : c.map((x) => key([...x].sort((a, b) => (a < b ? 1 : -1)))).sort());

describe('privacy-2026-11 fix 2: the candidates', () => {
  it('match the rule written again, over 600 amounts with and without a held note and a deposit fee, one and two doors', () => {
    let several = 0;
    for (const params of [P, { ...P, depositFeeBps: 100n }]) {
      for (const notes of [[], [300_000_000n], [2_250_000n], [1_234_567_890n]] as bigint[][]) {
        for (let k = 0; k < 75; k++) {
          const a = P.V_min + (BigInt(k) * 9_989_000_000n) / 75n + BigInt(k * 7_919);
          for (const oneDoor of [false, true]) {
            const got = asSet(topUpChoices({ amountLamports: a, params, notes, oneDoor }));
            const want = expected(a, params, notes, oneDoor);
            expect(got, `${a} ${notes} ${oneDoor}`).toEqual(want);
            if (got && got.length > 1) several++;
          }
        }
      }
    }
    // the draw is real for a share of the amounts (118 of these 1,200 cases on 2026-11-03; on a geometric sweep of
    // 651 amounts from V_min to 10 SOL, 308 have two candidates or more: the bound of twice the smallest keeps one
    // candidate when the smallest door is a 2, the next door being 2.5 times larger)
    expect(several).toBeGreaterThan(100);
  });

  it('a telling top-up is never a candidate when a quiet one covers the payment', () => {
    const doorsSum = (xs: bigint[]) => xs.reduce((s, d) => s + d, 0n);
    for (let a = P.V_min; a < 9_990_000_000n; a += 13_370_011n) {
      const c = topUpChoices({ amountLamports: a, params: P, notes: [] })!;
      if (c === null || c.length === 0 || c[0].length === 0) continue;
      const quiet = (xs: bigint[]) => !sumMatches(doorsSum(xs), a, P) && !xs.some((d) => sumMatches(d, a, P));
      // a quiet cover of at most two doors exists: every candidate is quiet
      const anyQuiet = P.doors.some((x) => [0n, ...P.doors].some((y) => {
        const xs = y ? [x, y] : [x];
        return doorsSum(xs) >= a + P.F && doorsSum(xs) - a - P.F <= P.C_note && quiet(xs);
      }));
      if (anyQuiet) for (const xs of c) expect(quiet(xs), `${a}: ${xs}`).toBe(true);
    }
  });

  it('only telling top-ups cover it: one candidate, the smallest, as before (7 SOL from an empty balance)', () => {
    expect(topUpChoices({ amountLamports: 7n * SOL, params: P, notes: [] })).toEqual([[5n * SOL, 5n * SOL]]);
    expect(topUpChoices({ amountLamports: SOL, params: P, notes: [2n * SOL] })).toEqual([[]]);
    expect(topUpChoices({ amountLamports: 7n * SOL, params: P, notes: [], oneDoor: true })).toBeNull();
    // a grid where the telling class holds several top-ups within twice the smallest (both doors fall in the
    // near-exact range of 4 SOL + F, so every cover tells): never a draw among them, the smallest, every time
    const near = { ...P, doors: [4_001_000_000n, 4_002_000_000n] };
    expect(asSet(topUpChoices({ amountLamports: 4n * SOL, params: near, notes: [] }))).toEqual(expected(4n * SOL, near, []));
    expect(topUpChoices({ amountLamports: 4n * SOL, params: near, notes: [] })).toEqual([[4_001_000_000n, 4_001_000_000n]]);
    for (let i = 0; i < 50; i++) expect(planPaymentTopUp({ amountLamports: 4n * SOL, params: near, notes: [] })).toEqual([4_001_000_000n, 4_001_000_000n]);
  });

  it('the wallet cap keeps the candidates within what the wallet holds, and all of them when none fits', () => {
    // 0.35 SOL from an empty balance: 0.5 SOL, and 1 SOL (twice 0.5); 2 SOL is above twice the smallest
    expect(topUpChoices({ amountLamports: 350_000_000n, params: P, notes: [] })).toEqual([[SOL / 2n], [SOL]]);
    expect(topUpChoices({ amountLamports: 350_000_000n, params: P, notes: [], maxDoorSum: 750_000_000n })).toEqual([[SOL / 2n]]);
    expect(topUpChoices({ amountLamports: 350_000_000n, params: P, notes: [], maxDoorSum: SOL })).toEqual([[SOL / 2n], [SOL]]);
    expect(topUpChoices({ amountLamports: 350_000_000n, params: P, notes: [], maxDoorSum: 100_000_000n })).toEqual([[SOL / 2n], [SOL]]);
    // 0.12 SOL: 0.2 SOL only (0.5 SOL is 2.5 times larger)
    expect(topUpChoices({ amountLamports: 120_000_000n, params: P, notes: [] })).toEqual([[SOL / 5n]]);
  });
});

describe('privacy-2026-11 fix 2: the draw', () => {
  const cases: { a: bigint; notes: bigint[]; oneDoor?: boolean; params?: PoolParams }[] = [
    { a: 350_000_000n, notes: [] },
    { a: 4_000_000n, notes: [], oneDoor: true },
    { a: 500_000_000n, notes: [300_000_000n] },
    { a: 5_000_000_000n, notes: [] },
    { a: SOL, notes: [600_000_000n] },
  ];
  it('is uniform over the candidates and never outside them (3,000 draws per case)', () => {
    for (const c of cases) {
      const params = c.params ?? P;
      const choices = topUpChoices({ amountLamports: c.a, params, notes: c.notes, oneDoor: c.oneDoor })!;
      expect(choices.length, `${c.a}`).toBeGreaterThan(1);
      const count = new Map(choices.map((x) => [key(x), 0]));
      const N = 3_000;
      for (let i = 0; i < N; i++) {
        const d = planPaymentTopUp({ amountLamports: c.a, params, notes: c.notes, oneDoor: c.oneDoor })!;
        expect(count.has(key(d)), `${c.a}: ${d} outside ${[...count.keys()]}`).toBe(true);
        count.set(key(d), count.get(key(d))! + 1);
      }
      for (const [k, n] of count) {
        const e = N / choices.length;
        expect(n, `${c.a} ${k}: ${n} of ${N}`).toBeGreaterThan(0.75 * e);
        expect(n, `${c.a} ${k}: ${n} of ${N}`).toBeLessThan(1.25 * e);
      }
    }
  });

  it('drawIndex: uniform without modulo bias, from the CSPRNG bytes', () => {
    const seq = (xs: number[][]): Csprng => { let i = 0; return { fill: (o) => void o.set(xs[i++]) }; };
    expect(drawIndex(seq([[0, 0, 0, 5]]), 3)).toBe(2);
    // 2^32 - 1 is above the largest multiple of 3 below 2^32 (it is refused), then 4 gives 1
    expect(drawIndex(seq([[0xff, 0xff, 0xff, 0xff], [0, 0, 0, 4]]), 3)).toBe(1);
    expect(drawIndex(platformCsprng, 1)).toBe(0);
  });
});

describe('privacy-2026-11 fix 2: the wallet keeps its draw for one payment until its next deposit', () => {
  /** the CSPRNG, except the 4-byte draws, which come from `draws` while it holds any */
  function steered(draws: number[][]): Csprng {
    return { fill: (o) => { if (o.length === 4 && draws.length) o.set(draws.shift()!); else platformCsprng.fill(o); } };
  }

  it('the same plan at every ask (what the screen shows is what the click deposits); a deposit draws again', async () => {
    const draws: number[][] = [];
    const W = world();
    const A = W.mk({ rng: steered(draws) });
    await A.wal.create();
    await A.wal.sync();
    // 0.35 SOL from an empty balance: candidates 0.5 SOL and 1 SOL
    draws.push([0, 0, 0, 1]);
    const p1 = A.wal.planPaymentTopUp({ amountLamports: 350_000_000n })!;
    expect(p1).toEqual([SOL]);
    draws.push([0, 0, 0, 0]);
    for (let i = 0; i < 5; i++) expect(A.wal.planPaymentTopUp({ amountLamports: 350_000_000n })).toEqual([SOL]);
    // another payment draws on its own (the 4-byte draw queued above), the first keeps its own
    const c36 = topUpChoices({ amountLamports: 360_000_000n, params: P, notes: [] })!;
    expect(A.wal.planPaymentTopUp({ amountLamports: 360_000_000n })).toEqual(c36[0]);
    expect(draws).toHaveLength(0);
    expect(A.wal.planPaymentTopUp({ amountLamports: 350_000_000n })).toEqual([SOL]);
    // within what the deposit wallet holds (read at the click): the doors that fit only
    expect(A.wal.planPaymentTopUp({ amountLamports: 350_000_000n, maxDoorSum: 750_000_000n })).toEqual([SOL / 2n]);
    // a deposit of this wallet ends the draws: the same payment draws again, with the same candidates (the small note
    // changes none of them), so only the end of the draw explains the other door
    for (const v of [5_000_000n, mintedValue(5_000_000n, P.depositFeeBps)]) {
      expect(topUpChoices({ amountLamports: 350_000_000n, params: P, notes: [v] })).toEqual([[SOL / 2n], [SOL]]);
    }
    const dep = fresh();
    await A.wal.deposit(5_000_000n, { address: dep.toBase58(), sendDeposit: async (d, x) => W.sim.deposit(dep.toBytes(), d, x) });
    draws.push([0, 0, 0, 0]);
    expect(A.wal.planPaymentTopUp({ amountLamports: 350_000_000n })).toEqual([SOL / 2n]);
    expect(draws).toHaveLength(0);
  }, 120_000);

  it('finishing a pending one-time deposit ends the draws too: it is a deposit of this wallet (merge-2026-11-08 repair)', async () => {
    const draws: number[][] = [];
    const W = world();
    const A = W.mk({ rng: steered(draws) });
    await A.wal.create({ mode: 'recoverable' });
    await A.wal.sync();
    const keys = (send: (address: string, door: bigint, x: Uint8Array) => Promise<string>): OneTimeKeys => ({
      bind: (k) => ({ address: k.address, oneTime: { index: k.index }, sendDeposit: (door, x) => send(k.address, door, x) }),
    });
    const partly = Object.assign(new Error('stopped after part of it arrived'), { code: 'funding-stopped-partly' });
    const stops: DepositSigner = { address: '', oneTimeKeys: keys(async () => { throw partly; }), sendDeposit: async () => { throw new Error('a source never signs'); } };
    await expect(A.wal.deposit(5_000_000n, stops)).rejects.toBe(partly);
    const [pend] = A.wal.pendingOneTime();
    draws.push([0, 0, 0, 1]);
    expect(A.wal.planPaymentTopUp({ amountLamports: 350_000_000n })).toEqual([SOL]);
    expect(A.wal.planPaymentTopUp({ amountLamports: 350_000_000n })).toEqual([SOL]);
    await A.wal.resumeOneTime(pend.id, keys(async (address, d, x) => W.sim.deposit(new PublicKey(address).toBytes(), d, x)));
    draws.push([0, 0, 0, 0]);
    expect(A.wal.planPaymentTopUp({ amountLamports: 350_000_000n })).toEqual([SOL / 2n]);
    expect(draws).toHaveLength(0);
  }, 120_000);
});
