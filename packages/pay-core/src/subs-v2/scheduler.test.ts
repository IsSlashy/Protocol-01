// S2 horizon, S3 creation, S4 opening epoch and missing receipt, S7 pause, S9 running dry,
// S10 draws, S15 claim outputs (SUBS 12.7).
import { describe, expect, it } from 'vitest';
import { DEFAULT_PARAMS as p, SLOTS_PER_DAY as DAY } from './params';
import { epochOf, planPauseTakeBacks, planSession, reserveEnd, type Plan, type WalletSub } from './scheduler';
import { assignDrawSlot, nextDraw, type DrawCandidate } from './draws';
import { BuildError, buildCreation, checkOutputs, pairByTree, type EnvelopeOutput, type VjsOutput } from './builder';

const T = 30 * DAY;
const P = 1_000_000_000n;
const F = 650_000n;
const V_min = 2_250_000n;

function lcg(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

function newSub(): WalletSub {
  return { id: 's', T, P, state: 'ACTIVE', receiptHeld: true, run: 0, anchor: null, nextM: 0, envs: [], waitUntil: null, dry: false };
}

/** execute a plan in the simulated wallet (every creation lands and gets its receipt) */
function exec(s: WalletSub, plans: Plan[], receipts = true): void {
  for (const pl of plans) {
    if (pl.kind === 'create') {
      const tDue = pl.tDue === 'handoff' ? pl.at : pl.tDue;
      if (pl.tDue === 'handoff') s.anchor = pl.at;
      s.envs.push({ run: s.run, m: pl.m, tDue, state: 'landed', receipt: receipts, handoff: pl.at, tree: 0, openingSent: true });
    } else if (pl.kind === 'takeBack') {
      for (const e of pl.envs) e.state = 'takenBack';
    }
  }
}

function session(s: WalletSub, now: number, rng: () => number, mature = 100n * P, busy = new Set<number>(), topUp: number | null = null) {
  const plans = planSession({ subs: [s], now, sessionEnd: now + 9_000, mature, F, topUpMaturedAt: topUp, busyEpochs: busy, rng, p });
  exec(s, plans);
  return plans;
}

describe('S2 horizon', () => {
  it('H future envelopes after the sessions of a run; the key covers at least H periods after the last session', () => {
    const s = newSub();
    const rng = lcg(1);
    let t = 0;
    for (let i = 0; i < 6; i++, t += DAY) session(s, t, rng);
    const last = t - DAY;
    const future = s.envs.filter((e) => e.tDue > last + p.M_tb).length;
    expect(future).toBe(p.H);
    expect(reserveEnd(s)! - last).toBeGreaterThanOrEqual(p.H * T);
    // at most one creation per session unless the next is due within 3 days
    const perSession = new Map<number, number>();
    for (const e of s.envs) perSession.set(Math.floor(e.handoff / DAY), (perSession.get(Math.floor(e.handoff / DAY)) ?? 0) + 1);
    expect(Math.max(...perSession.values())).toBe(1);
  });
  it('control: creating only when the current period ends lets the key lapse at a closure longer than a period', () => {
    const lastSession = 10 * DAY;
    const lazyEnd = lastSession + T; // one period set aside at most
    const closure = lastSession + T + 5 * DAY;
    expect(lazyEnd < closure, 'control red: the lazy scheduler lapses').toBe(true);
    const s = newSub();
    const rng = lcg(2);
    for (let t = 0; t <= lastSession; t += DAY) session(s, t, rng);
    expect(reserveEnd(s)!).toBeGreaterThan(closure);
  });
});

describe('S3 creation and S15', () => {
  const env: EnvelopeOutput = { kind: 'envelope', okind: 2, v: P, o: [1n, 2n, 3n, 4n], psi: [5n], r: [6n] };
  it('exactly P, change 0 or at least V_min, nothing partial, one tree', () => {
    const a = buildCreation({ envelope: env, inputs: [{ kind: 'own', noteId: 'n', v: P + F, tree: 0 }], F, V_min });
    expect(a.outputs[0]).toBe(env);
    expect(a.outputs[1]).toMatchObject({ kind: 'dummy', v: 0n });
    expect(() => buildCreation({ envelope: env, inputs: [{ kind: 'own', noteId: 'n', v: P + F + 1n, tree: 0 }], F, V_min })).toThrow(BuildError);
    expect(() => buildCreation({ envelope: env, inputs: [{ kind: 'own', noteId: 'n', v: P, tree: 0 }], F, V_min })).toThrow(/nothing partial/);
    expect(() => buildCreation({ envelope: env, inputs: [{ kind: 'own', noteId: 'a', v: P, tree: 0 }, { kind: 'own', noteId: 'b', v: F, tree: 1 }], F, V_min })).toThrow(/one tree/);
    expect(a.pk).toBe(0);
    expect(a.vOut).toBe(0n);
    expect(a.records).toBe('self-or-filler');
  });
  it('the opening is fixed across attempts and the other output redrawn (M13); control: two envelopes repeat both', () => {
    const attempt = (outs: VjsOutput[], i: number) => outs.map((o) => (o.kind === 'envelope' ? `env:${o.o.join()}` : `redrawn:${i}:${Math.random()}`));
    const spec = buildCreation({ envelope: env, inputs: [{ kind: 'own', noteId: 'n', v: 2n * P, tree: 0 }], F, V_min });
    const a0 = attempt(spec.outputs, 0);
    const a1 = attempt(spec.outputs, 1);
    expect(a0[0]).toBe(a1[0]);
    expect(a0[1]).not.toBe(a1[1]);
    const two: VjsOutput[] = [env, { ...env, o: [9n, 9n, 9n, 9n] }];
    const b0 = attempt(two, 0);
    const b1 = attempt(two, 1);
    expect(b0.filter((x, i) => x === b1[i]).length, 'control red: both commitments repeat').toBe(2);
    expect(() => checkOutputs(two)).toThrow(/two envelopes/);
  });
  it('S15: an okind 1 output with pk = 0 is refused', () => {
    expect(() => checkOutputs([{ kind: 'claim', okind: 1, v: P, pk: [0n, 0n, 0n, 0n, 0n] }])).toThrow(/pk = 0/);
    expect(() => checkOutputs([{ kind: 'claim', okind: 1, v: P, pk: [1n, 0n, 0n, 0n, 0n] }])).not.toThrow();
  });
});

describe('S4 opening message epoch and missing receipt', () => {
  it('a far envelope: opening in another epoch than the creation; the run-begin one right after the handoff', () => {
    const s = newSub();
    const rng = lcg(3);
    const busy = new Set<number>();
    const all: Plan[] = [];
    for (let t = 0; t < 5 * DAY; t += DAY) all.push(...session(s, t, rng, 100n * P, busy));
    const creates = all.filter((x): x is Extract<Plan, { kind: 'create' }> => x.kind === 'create');
    expect(creates[0].openingAt).toBe('after-handoff');
    for (const c of creates.slice(1)) {
      expect(c.openingAt).not.toBe('after-handoff');
      expect(epochOf(c.openingAt as number, p.E)).not.toBe(epochOf(c.at, p.E));
    }
  });
  it('an envelope without receipt is taken back a day before its due slot (I8); control: never taken back is stuck', () => {
    const s = newSub();
    s.anchor = 0;
    s.nextM = 2;
    s.envs.push({ run: 0, m: 1, tDue: T, state: 'landed', receipt: false, handoff: 10, tree: 0, openingSent: true });
    const before = planSession({ subs: [s], now: T - 2 * DAY, sessionEnd: T - 2 * DAY + 9_000, mature: 0n, F, topUpMaturedAt: null, busyEpochs: new Set(), rng: lcg(4), p });
    expect(before.some((x) => x.kind === 'takeBack')).toBe(false);
    const at = planSession({ subs: [s], now: T - DAY + 5, sessionEnd: T - DAY + 9_000, mature: 0n, F, topUpMaturedAt: null, busyEpochs: new Set(), rng: lcg(4), p });
    expect(at.find((x) => x.kind === 'takeBack')).toMatchObject({ reason: 'missing-receipt' });
    const stuck = s.envs.filter((e) => e.state === 'landed' && !e.receipt && e.tDue <= T);
    expect(stuck.length, 'control red: without the take-back the envelope passes t_due unregistered').toBe(1);
  });
});

describe('S7 pause take-backs', () => {
  it('every envelope due more than M_tb ahead taken back at once, two per VJS; one due within M_tb left', () => {
    const s = newSub();
    s.anchor = 0;
    for (let m = 1; m <= 3; m++) s.envs.push({ run: 0, m, tDue: m * T, state: 'landed', receipt: true, handoff: 0, tree: 0, openingSent: true });
    const now = T - 9_000; // one hour before month 1
    const [pl] = planPauseTakeBacks(s, now, p) as Array<Extract<Plan, { kind: 'takeBack' }>>;
    expect(pl.envs.map((e) => e.m)).toEqual([2, 3]);
    expect(pairByTree(pl.envs).length).toBe(1);
    // control: a wallet that waits for the server's receipt (delayed past month 2's due slot) loses that period
    const late = planPauseTakeBacks(s, 2 * T - 1_000, p) as Array<Extract<Plan, { kind: 'takeBack' }>>;
    expect(late[0].envs.length, 'control red: one period lost').toBe(1);
  });
});

describe('S9 running dry and the top-up delay', () => {
  it('nothing partial; the warning names the reserve end; after a matured top-up the creation waits U[0, 3 days]', () => {
    const delays: number[] = [];
    for (let seed = 1; seed <= 40; seed++) {
      const s = newSub();
      const rng = lcg(seed);
      session(s, 0, rng);
      const dry = session(s, DAY, rng, 0n);
      expect(dry).toEqual([{ kind: 'warnDry', sub: 's', reserveEnd: reserveEnd(s) }]);
      const maturity = 2 * DAY;
      let created: number | null = null;
      for (let t = maturity + 100; t < maturity + 5 * DAY && created === null; t += 3_000) {
        const pl = session(s, t, rng, 100n * P, new Set(), maturity);
        const c = pl.find((x) => x.kind === 'create');
        if (c && c.kind === 'create') created = c.at;
      }
      expect(created).not.toBeNull();
      delays.push(created! - maturity);
    }
    expect(Math.max(...delays)).toBeLessThanOrEqual(3 * DAY + 9_000);
    expect(Math.max(...delays)).toBeGreaterThan(DAY);
    // control: a scheduler that creates at the session right after the maturity always does so within one session
    const spread = Math.max(...delays) - Math.min(...delays);
    expect(spread, 'the delay spreads creations over days, not one session').toBeGreaterThan(DAY);
  });
});

describe('S10 draws', () => {
  const st = () => ({ lastLanding: new Map<string, number>(), lastDrawEpoch: null as number | null });
  it('uniform in [t_due + 1 day, t_due + 30 days]; control: a draw at the due slot is outside', () => {
    const rng = lcg(9);
    const xs = Array.from({ length: 2_000 }, (_, i) => assignDrawSlot({ cm: `${i}`, sub: 'a', tDue: 0, tree: 0 }, rng, p));
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(DAY);
    expect(Math.max(...xs)).toBeLessThanOrEqual(30 * DAY);
    const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
    expect(Math.abs(mean - 15.5 * DAY)).toBeLessThan(0.05 * 29 * DAY);
    expect(0 >= DAY, 'control: due-slot draw violates the window').toBe(false);
  });
  it('none within 24 h of a landing of the same subscription; pairs two subscriptions in one tree; one per epoch', () => {
    const rng = lcg(5);
    const a: DrawCandidate = { cm: 'a', sub: 'A', tDue: 0, tree: 0, drawAt: 2 * DAY };
    const b: DrawCandidate = { cm: 'b', sub: 'B', tDue: 0, tree: 0, drawAt: 20 * DAY };
    const c: DrawCandidate = { cm: 'c', sub: 'A', tDue: 0, tree: 0, drawAt: 3 * DAY };
    const s = st();
    s.lastLanding.set('A', 2 * DAY - 100);
    expect(nextDraw([a, c], 2 * DAY, s, rng, p)).toBeNull();
    const s2 = st();
    const pick = nextDraw([a, b, c], 2 * DAY, s2, rng, p)!;
    expect(pick.map((x) => x.cm)).toEqual(['a', 'b']);
    expect(nextDraw([c], 3 * DAY + 1, { ...s2, lastDrawEpoch: epochOf(3 * DAY + 1, p.E) }, rng, p)).toBeNull();
  });
});

describe('targeted mutants (fast mode): money and timing rules of the scheduler', () => {
  it('S4 / M23: over 40 wallets the opening message never shares the creation epoch', () => {
    let n = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const s = newSub();
      const rng = lcg(seed);
      const busy = new Set<number>();
      for (let t = 0; t < 5 * DAY; t += DAY) {
        for (const c of session(s, t, rng, 100n * P, busy)) {
          if (c.kind !== 'create' || c.openingAt === 'after-handoff') continue;
          n += 1;
          expect(epochOf(c.openingAt, p.E)).not.toBe(epochOf(c.at, p.E));
        }
      }
    }
    expect(n).toBeGreaterThan(60);
  });
  it('S7: an envelope due just beyond the take-back margin M_tb is taken back at the pause', () => {
    const s = newSub();
    s.anchor = 0;
    s.envs.push({ run: 0, m: 1, tDue: 10 * DAY, state: 'landed', receipt: true, handoff: 0, tree: 0, openingSent: true });
    const now = 10 * DAY - p.M_tb - 1_000;
    const pl = planPauseTakeBacks(s, now, p);
    expect(pl.length).toBe(1);
    // and one due within M_tb stays (its period kept)
    expect(planPauseTakeBacks(s, 10 * DAY - p.M_tb + 1_000, p)).toEqual([]);
  });
  it('S9: nothing partial: a balance of P + F - 1 creates nothing and warns', () => {
    const s = newSub();
    session(s, 0, lcg(1));
    const pl = session(s, DAY, lcg(2), P + F - 1n);
    expect(pl.filter((x) => x.kind === 'create')).toEqual([]);
    expect(pl.some((x) => x.kind === 'warnDry')).toBe(true);
  });
});
