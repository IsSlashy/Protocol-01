/**
 * The wallet guard (principal goal (b), SD 9 exit-guard row) and the adversarial
 * RECEIVER test (principal goal (d)): given exactly what a receiver sees (the
 * amount, the landing second, the tree, plus the bulk pool data), independent
 * attackers try to find the sender among the depositors. Every case an attacker
 * wins must be one the guard holds; a link found on a sent payment fails the test.
 */
import { describe, expect, it } from 'vitest';
import { guardSend, coverR, sumMatches, type GuardInput, type PoolDeposit } from '../src/guard.js';
import { attackReceiverView, type ReceiverView } from '../src/adversary.js';
import { DEFAULT_POOL_PARAMS, F, V_MIN } from '../src/constants.js';

const SOL = 1_000_000_000n;
const p = DEFAULT_POOL_PARAMS;

/** deterministic PRNG for the simulations (not a wallet secret) */
function prng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function baseInput(over: Partial<GuardInput> = {}): GuardInput {
  return {
    kind: 'internal',
    amount: 300_000_000n,
    landingTime: 1_000_000,
    g: 0,
    params: p,
    own: { addresses: ['me'], deposits: [], exits: [], inflows: [], payees: [] },
    pool: { deposits: [], exits: [] },
    ...over,
  };
}

function crowdOf(n: number, t0: number, spacing: number, door: bigint, g = 0): PoolDeposit[] {
  return Array.from({ length: n }, (_, k) => ({ address: `f${k}`, door, time: t0 + k * spacing, g }));
}

describe('guard: single checks', () => {
  it('holds on a quiet pool (crowd below 20) and never returns send', () => {
    const own = { address: 'me', door: SOL, time: 900_000, g: 0 };
    const v = guardSend(baseInput({
      own: { addresses: ['me'], deposits: [own], exits: [], inflows: [], payees: [] },
      pool: { deposits: [own, ...crowdOf(5, 800_000, 100, SOL)], exits: [] },
    }));
    expect(v.verdict).toBe('hold');
    expect(v.crowd).toBeLessThan(20);
    expect(v.threshold).toBe(20);
  });

  it('the crowd check alone holds a received note (no own deposit in the tree) on a quiet pool', () => {
    const v = guardSend(baseInput({ pool: { deposits: crowdOf(5, 800_000, 100, SOL), exits: [] } }));
    expect(v.verdict).toBe('hold');
    expect(v.reasons.find((r) => r.code === 'crowd')!.blocking).toBe(true);
    expect(v.reasons.some((r) => r.code === 'timing')).toBe(false);
  });

  it('the timing check alone holds: a large old crowd but few funders since the sender\'s deposit', () => {
    const own = { address: 'me', door: 2n * SOL, time: 900_000, g: 0 };
    const v = guardSend(baseInput({
      own: { addresses: ['me'], deposits: [own], exits: [], inflows: [], payees: [] },
      pool: { deposits: [...crowdOf(30, 700_000, 60, SOL), own, ...crowdOf(3, 900_100, 60, SOL).map((d) => ({ ...d, address: `n${d.address}` }))], exits: [] },
    }));
    expect(v.verdict).toBe('hold');
    expect(v.reasons.find((r) => r.code === 'crowd')!.blocking).toBe(false);
    expect(v.reasons.find((r) => r.code === 'timing')!.blocking).toBe(true);
  });

  it('sends when 20+ distinct funders entered since the sender and no sum matches', () => {
    const own = { address: 'me', door: 2n * SOL, time: 900_000, g: 0 };
    const v = guardSend(baseInput({
      amount: 300_000_000n,
      own: { addresses: ['me'], deposits: [own], exits: [], inflows: [], payees: [] },
      pool: { deposits: [own, ...crowdOf(30, 900_100, 60, SOL)], exits: [] },
    }));
    expect(v.verdict).toBe('send');
    expect(v.crowd).toBeGreaterThanOrEqual(20);
  });

  it('counts only funders in the tree the VJS names (crowd never across trees)', () => {
    const own = { address: 'me', door: 2n * SOL, time: 900_000, g: 0 };
    const v = guardSend(baseInput({
      own: { addresses: ['me'], deposits: [own], exits: [], inflows: [], payees: [] },
      pool: { deposits: [own, ...crowdOf(5, 900_100, 60, SOL, 0), ...crowdOf(40, 900_100, 60, SOL, 1).map((d, k) => ({ ...d, address: `t1-${k}` }))], exits: [] },
    }));
    expect(v.verdict).toBe('hold');
  });

  it('a deposit younger than the maturity is not in the crowd', () => {
    const own = { address: 'me', door: 2n * SOL, time: 900_000, g: 0 };
    const T = 1_000_000;
    const fresh = crowdOf(30, T - 200, 5, SOL); // all within the last 300 s
    const v = guardSend(baseInput({
      landingTime: T,
      own: { addresses: ['me'], deposits: [own], exits: [], inflows: [], payees: [] },
      pool: { deposits: [own, ...fresh], exits: [] },
    }));
    expect(v.verdict).not.toBe('send');
  });

  it('any subset of own recent deposits summing to R(a + F) holds when few others match (two addresses, two pieces)', () => {
    // 1.2 SOL = 1 + 0.2 from two one-time addresses minutes apart, paying 1.1267 SOL
    const a = 1_126_700_000n;
    expect(coverR(a + F, p.doors)).toBe(1_200_000_000n);
    const mine = [
      { address: 'me1', door: SOL, time: 500_000, g: 0 },
      { address: 'me2', door: 200_000_000n, time: 500_120, g: 0 },
    ];
    // a big crowd entered since, with doors that never sum to 1.2 SOL
    const others = crowdOf(60, 600_000, 60, 50_000_000n);
    const v = guardSend(baseInput({
      amount: a,
      own: { addresses: ['me1', 'me2'], deposits: mine, exits: [], inflows: [], payees: [] },
      pool: { deposits: [...mine, ...others], exits: [] },
    }));
    expect(v.verdict).toBe('hold');
    expect(v.reasons.some((r) => r.code === 'top-up-combo' && r.blocking)).toBe(true);
  });

  it('a top-up sum is fine when 20+ other funders have the same sum in the window', () => {
    const a = 1_126_700_000n;
    const mine = [{ address: 'me', door: SOL, time: 500_000, g: 0 }, { address: 'me', door: 200_000_000n, time: 500_300, g: 0 }];
    const others: PoolDeposit[] = [];
    for (let k = 0; k < 30; k++) {
      others.push({ address: `o${k}`, door: SOL, time: 600_000 + 100 * k, g: 0 });
      others.push({ address: `o${k}`, door: 200_000_000n, time: 600_050 + 100 * k, g: 0 });
    }
    const v = guardSend(baseInput({
      amount: a,
      own: { addresses: ['me'], deposits: mine, exits: [], inflows: [], payees: [] },
      pool: { deposits: [...mine, ...others], exits: [] },
    }));
    expect(v.verdict).toBe('send');
  });

  it('exit: refuses an amount equal to a declared exchange inflow (plus or minus F)', () => {
    const own = { address: 'me', door: 2n * SOL, time: 100_000, g: 0 };
    const v = guardSend(baseInput({
      kind: 'exit',
      amount: 1_499_400_000n - F,
      recipient: 'payee',
      own: { addresses: ['me'], deposits: [own], exits: [], inflows: [{ time: 90_000, amount: 1_499_400_000n }], payees: [] },
      pool: { deposits: [own, ...crowdOf(40, 200_000, 60, SOL)], exits: [] },
    }));
    expect(v.verdict).toBe('hold');
    expect(v.reasons.some((r) => r.code === 'exchange-inflow')).toBe(true);
  });

  it('exit: refuses a recipient that is one of the wallet\'s own deposit addresses', () => {
    const own = { address: 'me', door: 2n * SOL, time: 100_000, g: 0 };
    const v = guardSend(baseInput({
      kind: 'exit', amount: 500_000_000n, recipient: 'me',
      own: { addresses: ['me'], deposits: [own], exits: [], inflows: [], payees: [] },
      pool: { deposits: [own, ...crowdOf(40, 200_000, 60, SOL)], exits: [] },
    }));
    expect(v.verdict).toBe('hold');
    expect(v.reasons.some((r) => r.code === 'payee-edge')).toBe(true);
  });

  it('v1 path goes through the guard too', () => {
    const own = { address: 'me', door: SOL, time: 999_000, g: 0 };
    const v = guardSend(baseInput({
      kind: 'v1', amount: SOL,
      own: { addresses: ['me'], deposits: [own], exits: [], inflows: [], payees: [] },
      pool: { deposits: [own, ...crowdOf(3, 800_000, 60, SOL)], exits: [] },
    }));
    expect(v.verdict).toBe('hold');
  });

  it('young note: the verdict carries the crowd and a plain warning', () => {
    const T = 1_000_000;
    const own = { address: 'me', door: 2n * SOL, time: T - 400, g: 0 };
    const v = guardSend(baseInput({
      landingTime: T,
      own: { addresses: ['me'], deposits: [own], exits: [], inflows: [], payees: [] },
      pool: { deposits: [own], exits: [] },
    }));
    expect(v.youngNote).toBe(true);
    expect(v.verdict).toBe('hold');
    expect(typeof v.crowd).toBe('number');
  });

  it('discreet: a hold that a later landing (fresh deposits maturing) clears becomes discreet', () => {
    const T = 1_000_000;
    const own = { address: 'me', door: 2n * SOL, time: 900_000, g: 0 };
    // 25 others deposited in the last 4 minutes: immature now, mature in the discreet window
    const fresh = crowdOf(25, T - 240, 5, SOL);
    const v = guardSend(baseInput({
      landingTime: T,
      discreetEarliestLanding: T + 600,
      own: { addresses: ['me'], deposits: [own], exits: [], inflows: [], payees: [] },
      pool: { deposits: [own, ...fresh], exits: [] },
    }));
    expect(v.verdict).toBe('discreet');
  });
});

describe('guard: own addresses, the window, the near-exact sum, the fee, wide subsets, the discreet re-check', () => {
  const own = (addresses: string[], deposits: PoolDeposit[] = []) => ({ addresses, deposits, exits: [], inflows: [], payees: [] });
  it('the crowd never counts the own addresses of the sender (X01)', () => {
    // 25 of the wallet's own earlier one-time addresses and 5 others: the crowd is 6, not 31
    // (WP10d point 57: every deposit here can fund the 0.3 SOL payment, so only the own-address rule leaves 25 out)
    const mine = Array.from({ length: 25 }, (_, k) => ({ address: `old${k}`, door: 500_000_000n, time: 900_000 + k, g: 0 }));
    const others = crowdOf(5, 900_100, 10, 500_000_000n);
    const v = guardSend(baseInput({ own: own(mine.map((d) => d.address)), pool: { deposits: [...mine, ...others], exits: [] } }));
    expect(v.reasons.find((r) => r.code === 'crowd')?.crowd).toBe(6);
    expect(v.verdict).toBe('hold');
  });
  it('the crowd counts only funders of the last 7 days (X02)', () => {
    // mutant v04 of the WP10d verify: each old funder can pay the 0.3 SOL payment (0.5 SOL door), so only the
    // 7-day window leaves the 30 of them out
    const T = 2_000_000;
    const old = crowdOf(30, T - 8 * 24 * 3600, 60, 500_000_000n);
    const v = guardSend(baseInput({ landingTime: T, pool: { deposits: old, exits: [] } }));
    expect(v.reasons.find((r) => r.code === 'crowd')?.crowd).toBe(1);
    expect(v.verdict).toBe('hold');
    // the same 30 funders inside the window make the crowd
    const recent = crowdOf(30, T - 24 * 3600, 60, 500_000_000n);
    expect(guardSend(baseInput({ landingTime: T, pool: { deposits: recent, exits: [] } })).reasons.find((r) => r.code === 'crowd')?.crowd).toBe(31);
  });
  it('the crowd threshold is exact: 18 eligible funders (crowd 19) hold, 19 (crowd 20) send (mutant v01)', () => {
    const T = 2_000_000;
    const at = (n: number) => guardSend(baseInput({ landingTime: T, pool: { deposits: crowdOf(n, T - 24 * 3600, 60, 500_000_000n), exits: [] } }));
    const lo = at(18);
    expect(lo.reasons.find((r) => r.code === 'crowd')).toMatchObject({ crowd: 19, blocking: true });
    expect(lo.verdict).toBe('hold');
    const hi = at(19);
    expect(hi.reasons.find((r) => r.code === 'crowd')).toMatchObject({ crowd: 20, blocking: false });
    expect(hi.verdict).toBe('send');
  });
  it('WP10e point 64: the threshold and the window are constants of the core: a caller-supplied threshold or window changes nothing', () => {
    const T = 2_000_000;
    const inp = baseInput({ landingTime: T, pool: { deposits: crowdOf(18, T - 24 * 3600, 60, 500_000_000n), exits: [] } });
    const loose = guardSend({ ...inp, threshold: 1, windowSeconds: 10 * 365 * 86_400 } as GuardInput);
    expect(loose.threshold).toBe(20);
    expect(loose.verdict).toBe('hold');
    expect(loose).toEqual(guardSend(inp));
  });
  it('timing counts from the LATEST own deposit: 25 eligible funders between two own deposits, none after, block (mutant v07)', () => {
    const T = 2_000_000;
    const t1 = T - 20_000; const t2 = T - 5_000;
    const mine = [{ address: 'me', door: SOL, time: t1, g: 0 }, { address: 'me', door: SOL, time: t2, g: 0 }];
    const between = crowdOf(25, t1 + 100, 100, 500_000_000n);
    const v = guardSend(baseInput({ landingTime: T, own: own(['me'], mine), pool: { deposits: [...mine, ...between], exits: [] } }));
    expect(v.reasons.find((r) => r.code === 'crowd')).toMatchObject({ crowd: 26, blocking: false });
    expect(v.reasons.find((r) => r.code === 'timing')).toMatchObject({ crowd: 1, blocking: true });
    expect(v.verdict).toBe('hold');
  });
  it('sumMatches: the near-exact range (change below V_min) gives the amount away (X04)', () => {
    // 0.8 SOL of deposits paying need = 0.799 SOL: R(need) is 1 SOL, but the 0.001 SOL left is below V_min
    const a = 799_000_000n - F;
    expect(coverR(a + F, p.doors)).toBe(SOL);
    expect(sumMatches(800_000_000n, a, p)).toBe(true);
    expect(sumMatches(799_000_000n + V_MIN, a, p)).toBe(false);
  });
  it('sumMatches: the fee is part of the need (X05)', () => {
    // paying exactly 1 SOL needs 1 SOL + F: R = 1.005 SOL matches, 1 SOL alone does not
    expect(sumMatches(1_005_000_000n, SOL, p)).toBe(true);
    expect(sumMatches(SOL, SOL, p)).toBe(false);
  });
  it('a wide subset (4 deposits from 4 addresses) that matches holds when no other funder deposited in its interval (X07)', () => {
    const mine = [
      { address: 'm1', door: 500_000_000n, time: 500_000, g: 0 },
      { address: 'm2', door: 200_000_000n, time: 500_100, g: 0 },
      { address: 'm3', door: 100_000_000n, time: 500_200, g: 0 },
      { address: 'm4', door: 50_000_000n, time: 500_300, g: 0 },
    ];
    const others = crowdOf(30, 600_000, 60, 5_000_000n);
    const v = guardSend(baseInput({ amount: 849_000_000n - F, own: own(mine.map((d) => d.address), mine), pool: { deposits: [...mine, ...others], exits: [] } }));
    expect(v.reasons.find((r) => r.code === 'top-up-combo')?.blocking).toBe(true);
    expect(v.verdict).toBe('hold');
  });
  it('discreet only when the later landing clears every check: a quiet pool stays on hold (X08)', () => {
    const T = 1_000_000;
    const v = guardSend(baseInput({ landingTime: T, discreetEarliestLanding: T + 600, pool: { deposits: crowdOf(5, T - 50_000, 100, SOL), exits: [] } }));
    expect(v.verdict).toBe('hold');
  });
  it('own addresses never cover a per-address sum (X09)', () => {
    // the wallet's single 1 SOL deposit pays 0.9 SOL (R = 1 SOL); 25 of its own old addresses hold 1 SOL each
    const me = { address: 'me', door: SOL, time: 500_000, g: 0 };
    const old = Array.from({ length: 25 }, (_, k) => ({ address: `old${k}`, door: SOL, time: 500_100 + k, g: 0 }));
    const others = crowdOf(30, 600_000, 60, 5_000_000n);
    const v = guardSend(baseInput({ amount: 900_000_000n, own: own(['me', ...old.map((d) => d.address)], [me]), pool: { deposits: [me, ...old, ...others], exits: [] } }));
    expect(v.reasons.find((r) => r.code === 'top-up-sum')?.crowd).toBe(1);
    expect(v.verdict).toBe('hold');
  });
  it('own addresses never cover a combination (X10)', () => {
    const a = 1_126_700_000n;
    const mine = [{ address: 'me1', door: SOL, time: 500_000, g: 0 }, { address: 'me2', door: 200_000_000n, time: 500_120, g: 0 }];
    const oldPairs: PoolDeposit[] = [];
    for (let k = 0; k < 12; k++) {
      oldPairs.push({ address: `oa${k}`, door: SOL, time: 520_000 + 1_000 * k, g: 0 });
      oldPairs.push({ address: `ob${k}`, door: 200_000_000n, time: 520_060 + 1_000 * k, g: 0 });
    }
    const others = crowdOf(30, 600_000, 60, 5_000_000n);
    const v = guardSend(baseInput({ amount: a, own: own(['me1', 'me2', ...oldPairs.map((d) => d.address)], mine), pool: { deposits: [...mine, ...oldPairs, ...others], exits: [] } }));
    expect(v.reasons.find((r) => r.code === 'top-up-combo')?.crowd).toBe(1);
    expect(v.verdict).toBe('hold');
  });
});

/* ---------------- the adversarial RECEIVER simulation ---------------- */

interface Sim { deposits: PoolDeposit[]; sender: string; ownDeps: PoolDeposit[]; amount: bigint; T: number }

function simulate(seed: number, crowd: number, spanSeconds: number, senderOffset: number, sumTrap: boolean): Sim {
  const r = prng(seed);
  const T = 2_000_000;
  const deps: PoolDeposit[] = [];
  const doors = p.doors;
  for (let k = 0; k < crowd; k++) {
    const n = 1 + Math.floor(r() * 2);
    for (let j = 0; j < n; j++) deps.push({ address: `f${k}`, door: doors[Math.floor(r() * doors.length)], time: Math.floor(T - spanSeconds * r()), g: 0 });
  }
  let ownDeps: PoolDeposit[];
  let amount: bigint;
  if (sumTrap) {
    amount = 1_126_700_000n;
    ownDeps = [
      { address: 'S1', door: SOL, time: T - senderOffset, g: 0 },
      { address: 'S2', door: 200_000_000n, time: T - senderOffset + 90, g: 0 },
    ];
  } else {
    amount = BigInt(Math.floor(r() * 4_000)) * 100_000n + V_MIN;
    ownDeps = [{ address: 'S1', door: 5n * SOL, time: T - senderOffset, g: 0 }];
  }
  return { deposits: [...deps, ...ownDeps], sender: 'S', ownDeps, amount, T };
}

function viewOf(s: Sim): ReceiverView {
  return { amount: s.amount, landingTime: s.T, g: 0, kind: 'internal', poolDeposits: s.deposits, params: p };
}

/** the attacker's candidate sets are over addresses; the sender owns S1 and S2 */
function attackerWins(s: Sim): boolean {
  const sets = attackReceiverView(viewOf(s));
  const mine = new Set(s.ownDeps.map((d) => d.address));
  return sets.some((c) => c.addresses.length < 20 && c.addresses.some((a) => mine.has(a)));
}

function guardOf(s: Sim) {
  return guardSend({
    kind: 'internal', amount: s.amount, landingTime: s.T, g: 0, params: p,
    own: { addresses: s.ownDeps.map((d) => d.address), deposits: s.ownDeps, exits: [], inflows: [], payees: [] },
    pool: { deposits: s.deposits, exits: [] },
  });
}

describe('adversarial RECEIVER test (principal goal (d))', () => {
  const cases: { crowd: number; span: number; offset: number; sumTrap: boolean }[] = [];
  for (const crowd of [3, 10, 19, 25, 60, 200])
    for (const span of [3_600, 86_400, 7 * 86_400])
      for (const offset of [301, 900, 3_600, 6 * 3_600, 3 * 86_400])
        for (const sumTrap of [false, true]) cases.push({ crowd, span, offset, sumTrap });

  it(`no link on any sent payment over ${cases.length * 4} simulated pools`, () => {
    let sent = 0;
    let held = 0;
    let attackerWinsHeld = 0;
    const leaks: string[] = [];
    let seed = 1;
    for (const c of cases)
      for (let rep = 0; rep < 4; rep++) {
        const s = simulate(seed++, c.crowd, c.span, c.offset, c.sumTrap);
        const v = guardOf(s);
        const win = attackerWins(s);
        if (v.verdict === 'send') {
          sent++;
          if (win) leaks.push(JSON.stringify({ ...c, rep, crowd: v.crowd }));
        } else {
          held++;
          if (win) attackerWinsHeld++;
        }
      }
    // eslint-disable-next-line no-console
    console.log(`receiver-test: sent ${sent}, held ${held}, attacker wins on held ${attackerWinsHeld}, links on sent ${leaks.length}`);
    expect(leaks).toEqual([]);
    expect(sent).toBeGreaterThan(0);
    expect(attackerWinsHeld).toBeGreaterThan(0);
  });

  it('positive control: guard off, the attacker wins on a quiet pool', () => {
    let wins = 0;
    for (let seed = 1000; seed < 1040; seed++) if (attackerWins(simulate(seed, 8, 86_400, 900, seed % 2 === 0))) wins++;
    expect(wins).toBeGreaterThan(30);
  });
});

/* ---------------- one hop back (merge-2026-11-08 repair: fix 6 with option d) ---------------- */

// Option d deposits from one-time addresses; the user's wallet P often funds them. A receiver who puts each deposit
// under its wallet's first funder (public, one hop back) sees the doors of every address P funded at P. The guard must
// see the same sum there as it sees on P's own deposits.

describe('guard: deposits linked by a funder are one wallet one hop back (merge-2026-11-08 repair)', () => {
  const T = 2_000_000;
  const a = 1_300_000_000n; // R(a + F) = 1.5 SOL = 1 SOL + 0.5 SOL
  // a busy pool: 20 pairs of 1 SOL and 0.5 SOL 30 s apart (many cross-address pairs make 1.5 SOL), 25 later 2 SOL
  // deposits (the crowd and the timing pass); every wallet its own first funder
  const others: PoolDeposit[] = [];
  for (let i = 0; i < 20; i++) others.push({ address: `x${i}`, door: SOL, time: T - 29_500 + i * 375, g: 0, funder: `fx${i}` });
  for (let i = 0; i < 20; i++) others.push({ address: `y${i}`, door: SOL / 2n, time: T - 29_470 + i * 375, g: 0, funder: `fy${i}` });
  for (let i = 0; i < 25; i++) others.push({ address: `z${i}`, door: 2n * SOL, time: T - 19_000 + i * 700, g: 0, funder: `fz${i}` });
  const A1 = { address: 'A1', door: SOL, time: T - 30_000, g: 0 };
  const A2 = { address: 'A2', door: SOL / 2n, time: T - 20_000, g: 0 };
  const run = (own: PoolDeposit[], pool: PoolDeposit[], extra: Partial<GuardInput['own']> = {}) =>
    guardSend({ ...baseInput({ amount: a, landingTime: T }), own: { addresses: [...new Set(own.map((d) => d.address))], deposits: own, exits: [], inflows: [], payees: [], ...extra }, pool: { deposits: [...others, ...pool], exits: [] } });
  const sumReason = (v: ReturnType<typeof guardSend>) => v.reasons.find((r) => r.code === 'top-up-sum');
  /** the receiver's view one hop back: every deposit under its wallet's first funder */
  const hop = (ds: PoolDeposit[]) => ds.map((d) => ({ address: d.funder ?? d.address, door: d.door, time: d.time, g: d.g }));
  const hopWins = (pool: PoolDeposit[], who: string) =>
    attackReceiverView({ amount: a, landingTime: T, g: 0, kind: 'internal', poolDeposits: hop([...others, ...pool]), params: p }).some((c) => c.addresses.length < 20 && c.addresses.includes(who));

  it('not vacuous: the two doors pay the amount, the receiver one hop back finds P, by address it finds nothing', () => {
    expect(sumMatches(SOL + SOL / 2n, a, p)).toBe(true);
    const pool = [{ ...A1, funder: 'P' }, { ...A2, funder: 'P' }];
    expect(hopWins(pool, 'P')).toBe(true);
    const flat = attackReceiverView({ amount: a, landingTime: T, g: 0, kind: 'internal', poolDeposits: [...others, ...pool], params: p });
    expect(flat.some((c) => c.addresses.length < 20 && c.addresses.some((x) => x === 'A1' || x === 'A2'))).toBe(false);
  });

  it('two one-time addresses the windows show funded by P: the same top-up-sum hold as P\'s own two deposits', () => {
    const v = run([A1, A2], [{ ...A1, funder: 'P' }, { ...A2, funder: 'P' }]);
    expect(sumReason(v)).toMatchObject({ blocking: true, crowd: 1 });
    expect(v.verdict).toBe('hold');
    const direct = run([{ ...A1, address: 'P' }, { ...A2, address: 'P' }], [{ ...A1, address: 'P' }, { ...A2, address: 'P' }]);
    expect(sumReason(direct)).toMatchObject({ blocking: true, crowd: 1 });
  });

  it('P\'s own deposit and a one-time address P funded (the route toggle): held too', () => {
    const v = run([{ ...A1, address: 'P' }, A2], [{ ...A1, address: 'P' }, { ...A2, funder: 'P' }]);
    expect(sumReason(v)).toMatchObject({ blocking: true, crowd: 1 });
  });

  it('a window without the funders: the funders the wallet read for its one-time addresses link them (own.links)', () => {
    const plain = run([A1, A2], [A1, A2]);
    expect(sumReason(plain)).toBeUndefined();
    expect(plain.verdict).toBe('send');
    // a top-up from P on an address an exchange funded first: the window says E, the wallet's record says E and P
    const v = run([A1, A2], [{ ...A1, funder: 'P' }, { ...A2, funder: 'E' }], { links: [{ address: 'A2', funder: 'E' }, { address: 'A2', funder: 'P' }] });
    expect(sumReason(v)).toMatchObject({ blocking: true, crowd: 1 });
    expect(run([A1, A2], [A1, A2], { links: [{ address: 'A1', funder: 'P' }, { address: 'A2', funder: 'P' }] }).verdict).toBe('hold');
  });

  it('an address whose funders could not be read may be in any group of the sender\'s (fix3: unknown is not none)', () => {
    const v = run([A1, A2], [{ ...A1, funder: 'P' }, A2], { fundersUnknown: ['A2'] });
    expect(sumReason(v)).toMatchObject({ blocking: true, crowd: 1 });
  });

  it('an own deposit address whose funders could not be read may join two of the sender\'s groups: the sum check runs on every subset (merge-2026-11-08 repair, review)', () => {
    // A1 and A2 first funded by P1 and P2, which nothing links; X, an older deposit of the user's in another tree and
    // outside the subset, first funded by P1, its other funders unread: one of them may be P2 (a one-time address
    // topped up from a second wallet), and then the receiver one hop back sees A1, X and A2 as one wallet
    const X = { address: 'X', door: SOL, time: T - 50_000, g: 1 };
    const pool = [{ ...A1, funder: 'P1' }, { ...A2, funder: 'P2' }, { ...X, funder: 'P1' }];
    const v = run([A1, A2, X], pool, { fundersUnknown: ['X'] });
    expect(sumReason(v)).toMatchObject({ blocking: true, crowd: 1 });
    // positive control: X's funders read (P1 only), the two groups stay two, the combination check alone passes
    const known = run([A1, A2, X], pool);
    expect(sumReason(known)).toBeUndefined();
    expect(known.verdict).toBe('send');
    // an address still waiting for its funding (no landed deposit) is no deposit wallet yet: it joins nothing
    const pending = run([A1, A2, X], pool, { addresses: ['A1', 'A2', 'X', 'Y'], fundersUnknown: ['Y'] });
    expect(sumReason(pending)).toBeUndefined();
    expect(pending.verdict).toBe('send');
  });

  it('a funder the record names in common joins the wallet route and a one-time address: the sum check runs one hop back, the crowd stays (merge-2026-11-08 repair, review session 3)', () => {
    // P deposits from the connected wallet (its first funder E); A2 is a one-time address Q funded; Q also paid P (the
    // wallet read Q among P's funders at that deposit). A receiver who reads every funder one hop back, as
    // litesvm/oneTime.test.ts does, puts P's deposit under E and under Q, and A2's under Q: their sum shows at Q
    const atP = { ...A1, address: 'P' };
    const pool = [{ ...atP, funder: 'E' }, { ...A2, funder: 'Q' }];
    const everyFunder = [...hop(others), { ...atP, address: 'E' }, { ...atP, address: 'Q' }, { ...A2, address: 'Q' }];
    expect(attackReceiverView({ amount: a, landingTime: T, g: 0, kind: 'internal', poolDeposits: everyFunder, params: p }).some((c) => c.addresses.length < 20 && c.addresses.includes('Q'))).toBe(true);
    // under first funders alone nothing shows it, and the record without P's funders lets it go (as 9768e556 did)
    expect(hopWins(pool, 'Q') || hopWins(pool, 'E')).toBe(false);
    const without = run([atP, A2], pool);
    expect(sumReason(without)).toBeUndefined();
    expect(without.verdict).toBe('send');
    const v = run([atP, A2], pool, { fundedBy: [{ address: 'P', funder: 'Q' }, { address: 'A2', funder: 'Q' }] });
    expect(sumReason(v)).toMatchObject({ blocking: true, crowd: 1 });
    // the crowd and the timing stay fix 6's: whoever paid the connected wallet is not the sender
    const crowds = (x: ReturnType<typeof guardSend>) => x.reasons.filter((r) => r.code === 'crowd' || r.code === 'timing').map((r) => r.crowd);
    expect(crowds(v)).toEqual(crowds(without));
    // even when the funder they share first funded a stranger the crowd and the timing count (r1, first funder R)
    const r1 = { address: 'r1', door: 2n * SOL, time: T - 15_000, g: 0, funder: 'R' };
    const base = run([atP, A2], [...pool, r1]);
    const viaR = run([atP, A2], [...pool, r1], { fundedBy: [{ address: 'P', funder: 'R' }, { address: 'A2', funder: 'R' }] });
    expect(sumReason(viaR)).toMatchObject({ blocking: true, crowd: 1 });
    expect(crowds(viaR)).toEqual(crowds(base));
    // positive control: a funder named for one address only joins nothing
    const one = run([atP, A2], pool, { fundedBy: [{ address: 'P', funder: 'R' }, { address: 'A2', funder: 'Q' }] });
    expect(sumReason(one)).toBeUndefined();
    expect(one.verdict).toBe('send');
  });

  it('positive control: two addresses with funders nothing links stay two wallets (the combination check alone, which passes here)', () => {
    const pool = [{ ...A1, funder: 'P1' }, { ...A2, funder: 'P2' }];
    const v = run([A1, A2], pool);
    expect(sumReason(v)).toBeUndefined();
    expect(v.verdict).toBe('send');
    expect(hopWins(pool, 'P1') || hopWins(pool, 'P2')).toBe(false);
  });

  it('others are put under their first funders too: 20 funders that each seeded the sum at two wallets hide the sender', () => {
    // the sender's 1.5 SOL from two one-time addresses P funded, and 20 strangers whose funders each seeded 1 SOL and
    // 0.5 SOL at two wallets: by address none of them holds the sum, one hop back each of them does, as P does
    const pool = [{ ...A1, funder: 'P' }, { ...A2, funder: 'P' }];
    for (let i = 0; i < 20; i++) {
      pool.push({ address: `s${i}a`, door: SOL, time: T - 25_000 + i * 10, g: 0, funder: `S${i}` });
      pool.push({ address: `s${i}b`, door: SOL / 2n, time: T - 24_000 + i * 10, g: 0, funder: `S${i}` });
    }
    const v = run([A1, A2], pool);
    expect(sumReason(v)).toMatchObject({ blocking: false, crowd: 21 });
    expect(v.verdict).toBe('send');
    expect(hopWins(pool, 'P')).toBe(false);
    // an address of the sender alone with the sum is seen by address too, where the strangers' halves hide nothing
    const atP = [{ ...A1, address: 'P' }, { ...A2, address: 'P' }];
    expect(sumReason(run(atP, [...atP, ...pool.slice(2)]))).toMatchObject({ blocking: true, crowd: 1 });
  });
});

/** a pool of the receiver simulation with every wallet's first funder (absent: unknown) */
interface HopSim { deposits: PoolDeposit[]; ownDeps: PoolDeposit[]; links: { address: string; funder: string }[]; unknown: string[]; amount: bigint; T: number }

/**
 * The simulation above, one hop back. A share of the crowd (`shared`) has a first funder in common with a few others,
 * most have their own, a fifth none; the sender's deposits come from one-time addresses its wallet P funded, `spread`
 * apart, which the windows show (`seen` 'windows'), or only the wallet's own record holds (own.links: a window built
 * before fix 6, a top-up after another first funder), or nobody but the chain does (`seen` 'unknown': a window without
 * the funder and a read of the wallet that failed, or a restore from the words; own.fundersUnknown). `mixed`: the
 * sender's first deposit comes from P itself (the route toggle), the second from a one-time address P funded.
 */
function simulateHop(seed: number, o: { crowd: number; span: number; offset: number; spread: number; sumTrap: boolean; seen: 'windows' | 'links' | 'unknown'; mixed?: boolean; shared: number; perWallet: number }): HopSim {
  const r = prng(seed);
  const T = 2_000_000;
  const deps: PoolDeposit[] = [];
  const groupsN = Math.max(1, Math.floor(o.crowd / 4));
  for (let k = 0; k < o.crowd; k++) {
    const u = r();
    const funder = u < o.shared ? `g${Math.floor(r() * groupsN)}` : u < 0.8 ? `u${k}` : undefined;
    const n = 1 + Math.floor(r() * o.perWallet);
    for (let j = 0; j < n; j++) deps.push({ address: `f${k}`, door: p.doors[Math.floor(r() * p.doors.length)], time: Math.floor(T - o.span * r()), g: 0, ...(funder ? { funder } : {}) });
  }
  let ownDeps: PoolDeposit[];
  let amount: bigint;
  if (o.sumTrap) {
    amount = 1_126_700_000n;
    ownDeps = [
      { address: o.mixed ? 'P' : 'S1', door: SOL, time: T - o.offset - o.spread, g: 0 },
      { address: 'S2', door: 200_000_000n, time: T - o.offset, g: 0 },
    ];
  } else {
    amount = BigInt(Math.floor(r() * 4_000)) * 100_000n + V_MIN;
    ownDeps = [{ address: 'S1', door: 5n * SOL, time: T - o.offset, g: 0 }];
  }
  // the one-time addresses P funded (P's own deposit has no first funder here)
  const viaP = ownDeps.filter((d) => d.address !== 'P');
  return {
    deposits: [...deps, ...ownDeps.map((d) => (o.seen === 'windows' && d.address !== 'P' ? { ...d, funder: 'P' } : d))],
    ownDeps,
    links: o.seen === 'links' ? viaP.map((d) => ({ address: d.address, funder: 'P' })) : [],
    unknown: o.seen === 'unknown' ? viaP.map((d) => d.address) : [],
    amount,
    T,
  };
}

/** what the receiver sees by address, and one hop back (the sender's one-time addresses are P's, on chain) */
const plainViewOf = (s: HopSim) => s.deposits.map((d) => ({ address: d.address, door: d.door, time: d.time, g: d.g }));
function hopViewOf(s: HopSim) {
  const own = new Set(s.ownDeps.map((d) => d.address));
  return s.deposits.map((d) => ({ address: own.has(d.address) ? 'P' : (d.funder ?? d.address), door: d.door, time: d.time, g: d.g }));
}
function winsOn(view: ReceiverView['poolDeposits'], s: HopSim, who: Set<string>, only?: RegExp): boolean {
  return attackReceiverView({ amount: s.amount, landingTime: s.T, g: 0, kind: 'internal', poolDeposits: view, params: p })
    .some((c) => (!only || only.test(c.attacker)) && c.addresses.length < 20 && c.addresses.some((x) => who.has(x)));
}
function hopGuardOf(s: HopSim) {
  return guardSend({
    kind: 'internal', amount: s.amount, landingTime: s.T, g: 0, params: p,
    own: { addresses: s.ownDeps.map((d) => d.address), deposits: s.ownDeps, exits: [], inflows: [], payees: [], links: s.links, fundersUnknown: s.unknown },
    pool: { deposits: s.deposits, exits: [] },
  });
}

describe('adversarial RECEIVER test one hop back (merge-2026-11-08 repair)', () => {
  type Case = { crowd: number; span: number; offset: number; spread: number; sumTrap: boolean; shared: number; perWallet: number };
  const mixed: Case[] = [];
  for (const crowd of [10, 25, 60, 200])
    for (const span of [86_400, 7 * 86_400])
      for (const offset of [900, 6 * 3_600])
        for (const spread of [90, 6 * 3_600])
          for (const sumTrap of [false, true]) mixed.push({ crowd, span, offset, spread, sumTrap, shared: 0.35, perWallet: 2 });
  // busy pools of one deposit per wallet, where the combination check alone lets the sender's two deposits go
  const busy: Case[] = [];
  for (const shared of [0, 0.1])
    for (const offset of [6 * 3_600, 12 * 3_600])
      for (const spread of [90, 6 * 3_600])
        for (const sumTrap of [false, true]) busy.push({ crowd: 600, span: 2 * 86_400, offset, spread, sumTrap, shared, perWallet: 1 });

  for (const [name, cases, seed0] of [['mixed', mixed, 5_000], ['busy', busy, 7_000]] as const) {
    it(`${name} pools: no link on any sent payment, by address or one hop back (${cases.length * 4} pools)`, () => {
      let sent = 0;
      let held = 0;
      let hopWinsHeld = 0;
      let heldByOneHopOnly = 0;
      // per view of the sender's funder (windows, the wallet's links, unread) and per route, the pools held by the sum alone
      const sumOnly = new Map<string, number>();
      const leaks: string[] = [];
      let seed = seed0;
      for (const c of cases)
        for (let rep = 0; rep < 4; rep++) {
          // rep 0 and 3 the windows (3 on the mixed route), 1 the wallet's links, 2 unread funders
          const seen = (['windows', 'links', 'unknown'] as const)[rep % 3];
          const s = simulateHop(seed++, { ...c, seen, mixed: rep === 3 });
          const v = hopGuardOf(s);
          const byAddress = winsOn(plainViewOf(s), s, new Set(s.ownDeps.map((d) => d.address)));
          const byHop = winsOn(hopViewOf(s), s, new Set(['P']));
          if (v.verdict === 'send') {
            sent++;
            if (byAddress || byHop) leaks.push(JSON.stringify({ ...c, rep, seen, byAddress, byHop, crowd: v.crowd }));
          } else {
            held++;
            if (byHop) hopWinsHeld++;
            if (v.reasons.filter((r) => r.blocking).every((r) => r.code === 'top-up-sum')) {
              heldByOneHopOnly++;
              const k = rep === 3 ? 'mixed' : seen;
              sumOnly.set(k, (sumOnly.get(k) ?? 0) + 1);
            }
          }
        }
      console.log(`receiver-test one hop (${name}): sent ${sent}, held ${held}, one-hop attacker wins on held ${hopWinsHeld}, held by the top-up sum alone ${heldByOneHopOnly} (${[...sumOnly].map(([k, n]) => `${k} ${n}`).join(', ')}), links on sent ${leaks.length}`);
      expect(leaks).toEqual([]);
      expect(sent).toBeGreaterThan(0);
      expect(hopWinsHeld).toBeGreaterThan(0);
      // on busy pools the sum one hop back is the only thing that holds, in every view of the funder and on both routes
      if (name === 'busy') for (const k of ['windows', 'links', 'unknown', 'mixed']) expect(sumOnly.get(k) ?? 0, k).toBeGreaterThan(0);
    });
  }

  it('positive control: guard off, one hop back the subset attacker finds P on every busy sum-trap pool, by address never', () => {
    let hop = 0;
    let flat = 0;
    for (let seed = 9_000; seed < 9_020; seed++) {
      const s = simulateHop(seed, { crowd: 600, span: 2 * 86_400, offset: 12 * 3_600, spread: 6 * 3_600, sumTrap: true, seen: 'windows', shared: 0, perWallet: 1 });
      if (winsOn(hopViewOf(s), s, new Set(['P']), /^subset-/)) hop++;
      if (winsOn(plainViewOf(s), s, new Set(['S1', 'S2']), /^subset-/)) flat++;
    }
    expect(hop).toBe(20);
    expect(flat).toBe(0);
  });
});
