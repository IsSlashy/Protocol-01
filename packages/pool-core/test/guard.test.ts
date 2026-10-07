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
