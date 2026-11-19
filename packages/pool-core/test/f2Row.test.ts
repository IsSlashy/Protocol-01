/**
 * F2 (reports/run2-t6.md item 4, 2026-11-10): the guard counted every deposit mature by the landing time, also those
 * the payment's public bound excludes. A payment names one checkpoint row (T_LO) and its leaf count (B_DEP): only the
 * deposits below that count can have funded it, and every receiver reads that. The guard now counts at the proof's row:
 * a deposit at or past the row's count is in no crowd, whatever its age; the user's own deposits never count.
 */
import { describe, expect, it } from 'vitest';
import { guardSend, type GuardInput, type PoolDeposit } from '../src/guard.js';
import { DEFAULT_POOL_PARAMS, HOLD_SPREAD_SECONDS } from '../src/constants.js';
import { GuardHoldError } from '../src/wallet.js';
import { decodeStatement } from '../src/vjs.js';
import { decodeSubmission } from '../src/relayer/submission.js';
import { crowd, fresh, world } from './world.js';

const SOL = 1_000_000_000n;
const p = DEFAULT_POOL_PARAMS;
const T = 2_000_000;

function others(n: number, from: number, time: number, tag: string): PoolDeposit[] {
  return Array.from({ length: n }, (_, i) => ({ address: `${tag}${i}`, door: SOL, time: time + i, g: 0, idx: from + i }));
}

function input(over: Partial<GuardInput> = {}): GuardInput {
  return {
    kind: 'exit', amount: 300_000_000n, landingTime: T, g: 0, params: p, recipient: 'mine-out', ownWithdrawal: true,
    own: { addresses: ['me'], deposits: [{ address: 'me', door: SOL, time: T - 40_000, g: 0 }], exits: [], inflows: [], payees: [] },
    pool: { deposits: [], exits: [] },
    ...over,
  };
}

const crowdOf = (v: ReturnType<typeof guardSend>, code: string) => v.reasons.find((r) => r.code === code)?.crowd;

describe('F2: the guard counts at the proof\'s row', () => {
  // the own deposit is leaf 0; 15 others below the row (leaves 1..15), 10 others after it (leaves 16..25), all mature
  const pool = { deposits: [{ address: 'me', door: SOL, time: T - 40_000, g: 0, idx: 0 }, ...others(15, 1, T - 30_000, 'a'), ...others(10, 16, T - 20_000, 'b')], exits: [] };
  const row = { tree: 0, count: 16, unixTs: T - 25_000 };

  it('without a row (as before) every mature deposit counts: 25 others, the own withdrawal leaves', () => {
    const v = guardSend(input({ pool }));
    expect(crowdOf(v, 'crowd')).toBe(26);
    expect(v.verdict).toBe('send');
  });

  it('with the row, the deposits at or past its count are in no crowd: 15 others, the own withdrawal holds', () => {
    const v = guardSend(input({ pool, row }));
    expect(crowdOf(v, 'crowd')).toBe(16);
    expect(crowdOf(v, 'timing')).toBe(16);
    expect(v.verdict).toBe('hold');
  });

  it('the bound is exact: the leaf at the row\'s count is out, the one before it is in', () => {
    expect(crowdOf(guardSend(input({ pool, row: { ...row, count: 17 } })), 'crowd')).toBe(17);
    expect(crowdOf(guardSend(input({ pool, row: { ...row, count: 15 } })), 'crowd')).toBe(15);
  });

  it('a deposit below the row still needs the maturity at the landing', () => {
    const young = { deposits: [...pool.deposits.slice(0, 16), ...others(10, 16, T - 200, 'y')], exits: [] };
    const v = guardSend(input({ pool: young, row: { tree: 0, count: 26, unixTs: T - 100 } }));
    expect(crowdOf(v, 'crowd')).toBe(16);
  });

  it('a deposit whose leaf index is not known is placed by its time against the row\'s time', () => {
    const noIdx = { deposits: pool.deposits.map((d) => { const c = { ...d }; delete c.idx; return c; }), exits: [] };
    expect(crowdOf(guardSend(input({ pool: noIdx, row })), 'crowd')).toBe(16);
    expect(crowdOf(guardSend(input({ pool: noIdx, row: { ...row, unixTs: T - 10_000 } })), 'crowd')).toBe(26);
  });

  it('a later landing of the discreet send adds nothing past the row', () => {
    const v = guardSend(input({ pool, row, discreetEarliestLanding: T + 300 }));
    expect(v.verdict).toBe('hold');
  });

  it('the user\'s own deposits never count, below the row or not, under any of its addresses or funders', () => {
    const mine: PoolDeposit[] = [
      { address: 'me', door: SOL, time: T - 40_000, g: 0, idx: 0 },
      { address: 'me2', door: SOL, time: T - 39_000, g: 0, idx: 1 },
      { address: 'ot1', door: SOL, time: T - 38_000, g: 0, idx: 2, funder: 'me' },
      { address: 'ot2', door: SOL, time: T - 37_000, g: 0, idx: 3, funder: 'me' },
    ];
    const v = guardSend(input({
      pool: { deposits: mine, exits: [] }, row: { tree: 0, count: 4, unixTs: T - 30_000 },
      own: { addresses: ['me', 'me2'], deposits: [{ address: 'me', door: SOL, time: T - 40_000, g: 0 }], exits: [], inflows: [], payees: [] },
    }));
    expect(crowdOf(v, 'crowd')).toBe(1);
    expect(crowdOf(v, 'timing')).toBe(1);
  });
});

type W = ReturnType<typeof world>;
type M = ReturnType<W['mk']>;
const signerOf = (W: W) => { const dep = fresh(); return { address: dep.toBase58(), sendDeposit: async (door: bigint, x: Uint8Array) => W.sim.deposit(dep.toBytes(), door, x) }; };
const relays = (W: W, from: number) => W.requests.slice(from).filter((r) => r.body && r.url.includes('/api/v2/relay'));

/**
 * A deposits 1 SOL, then 40 others deposit; one row holds them all and they are mature: A's own withdrawal may leave
 * whatever its secret count (D49: 1 to 40 others since the deposit; it was the fixed 19, and 25 others here).
 * D50 (2026-11-19): the own withdrawal is under the hold on money just added as well, so the 40 others come 7 days
 * later on the chain's clock: the deposit is through its hold whatever its two draws, and the 40 are inside the exit
 * guard's 7 day window.
 */
async function funded(W: W, A: M) {
  await A.wal.create();
  await A.wal.deposit(SOL, signerOf(W));
  W.sim.unixTs += HOLD_SPREAD_SECONDS;
  crowd(W.sim, 40);
  W.sim.endEpoch(); W.sim.endEpoch();
  W.setClock(W.sim.unixTs + 400);
  await A.wal.sync();
}

describe('F2 in the wallet: the re-check before the hand-over counts at the row the proof names', () => {
  it('the replica holds deposits newer than the proof\'s row at the re-check, and they are not counted', async () => {
    const W = world();
    const A = W.mk();
    await funded(W, A);
    const own = fresh().toBase58();
    A.wal.connect(own);
    const plan = A.wal.planPayment({ to: { kind: 'address', address: own }, amountLamports: 300_000_000n });
    expect(plan.guard.verdict).toBe('send');
    expect(plan.guard.reasons.find((r) => r.code === 'crowd')?.crowd).toBe(41);
    const pp = await A.wal.prepare(plan, { confirmExactExit: true });
    const rowAtProof = A.wal.replica.latestCheckpoint()!;
    // 30 more wallets deposit after the proof's row; a sync brings them and a newer row into the replica
    crowd(W.sim, 30);
    W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    const newest = A.wal.replica.latestCheckpoint()!;
    expect(newest.slot).toBeGreaterThan(rowAtProof.slot);
    expect(newest.count - rowAtProof.count).toBe(30);
    const before = W.requests.length;
    const r = await A.wal.send(pp, { waitLandingMs: 30_000 });
    expect(r.slot).toBeGreaterThan(0n);
    // the proof that left names the older row, whose bound excludes the 30
    const sub = decodeSubmission(relays(W, before)[0].body!);
    const st = decodeStatement(sub.statement);
    expect(st.tLo).toBe(rowAtProof.slot);
    expect(st.bDep).toBe(BigInt(rowAtProof.count));
    // every guard decision of the send was taken on the 40 others below that row, never on the 70 the replica holds
    const ds = A.events.filter((e) => e.kind === 'guardDecision' && (e.phase === 'send' || e.phase === 'recheck'));
    expect(ds.length).toBeGreaterThanOrEqual(2);
    for (const d of ds) expect(d.kind === 'guardDecision' && d.reasons.find((x) => x.code === 'crowd')?.crowd).toBe(41);
  }, 600_000);

  it('an own withdrawal whose crowd is only there past the proof\'s row is held at the re-check, nothing is handed over', async () => {
    const W = world();
    const A = W.mk();
    await funded(W, A);
    const own = fresh().toBase58();
    A.wal.connect(own);
    const plan = A.wal.planPayment({ to: { kind: 'address', address: own }, amountLamports: 300_000_000n });
    expect(plan.guard.verdict).toBe('send');
    const pp = await A.wal.prepare(plan, { confirmExactExit: true });
    // A deposits again (an hour later on its clock), 20 others follow, a newer row holds them: none of it is below
    // the row the proof names, so no one entered since A's last deposit as far as that payment shows
    W.setClock(W.clock() + 3_700);
    await A.wal.deposit(SOL, signerOf(W));
    crowd(W.sim, 20);
    W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    const before = W.requests.length;
    await expect(A.wal.send(pp, { waitLandingMs: 30_000 })).rejects.toBeInstanceOf(GuardHoldError);
    expect(relays(W, before)).toHaveLength(0);
    const d = A.events.filter((e) => e.kind === 'guardDecision' && e.phase === 'send').at(-1);
    expect(d && d.kind === 'guardDecision' && d.reasons.find((x) => x.code === 'timing')?.crowd).toBe(1);
  }, 600_000);
});
