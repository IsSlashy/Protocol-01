// S5 (SUBS 12.7): the ledger of 1.7 on scripted events, with the env-03 positive controls.
import { describe, expect, it } from 'vitest';
import { SubLedger, type LedgerControls } from './ledger';

const DAY = 216_000;
const T = 30 * DAY;
const G = 9_000;
const terms = { T, G_c: G, R_ret: 365 * DAY };
const mk = (c: LedgerControls = {}) => new SubLedger(terms, c);

/** run 0: registered at 0, its first envelope due at 100, landed at 110 */
function started(c: LedgerControls = {}): SubLedger {
  const l = mk(c);
  l.register(0);
  l.addEnvelope({ run: 0, m: 0, tDue: 100, cm: 'e0' });
  l.landed('e0', 110);
  l.advance(110);
  return l;
}

function overlaps(l: SubLedger): boolean {
  const iv = [...l.placed].sort((a, b) => a[0] - b[0]);
  return iv.some((x, i) => i > 0 && x[0] < iv[i - 1][1]);
}

/** token slots outside the placed intervals */
function tokenFree(l: SubLedger, tokens: Array<[number, number]>): number {
  let free = 0;
  for (const [s, e] of tokens) {
    for (let t = s; t < e; t += 10) if (!l.placed.some(([a, b]) => t >= a && t < b)) free += 10;
  }
  return free;
}

describe('S5 ledger', () => {
  it('a run beginning due now is anchored at its envelope due slot and pays T', () => {
    const l = started();
    expect(l.view().anchor).toBe(100);
    expect(l.placed).toEqual([[100, 100 + T]]);
    expect(l.keyValid(50)).toBe(false);
    expect(l.keyValid(100 + T - 1)).toBe(true);
    expect(l.valueHolds()).toBe(true);
  });

  it('S2a: a month is decided at its due slot; a take-back before it leaves it unpaid', () => {
    for (const ctl of [false, true]) {
      const l = started({ creditAtLanding: ctl });
      l.addEnvelope({ run: 0, m: 1, tDue: 100 + T, cm: 'e1' });
      l.landed('e1', 5_000);
      l.advance(5_000);
      l.spent('e1', 100 + T - 1);
      l.advance(100 + T + 10);
      const takenBackButPaid = l.rows.get('e1')!.paid;
      if (ctl) expect(takenBackButPaid, 'control credit_at_landing must be red').toBe(true);
      else expect(takenBackButPaid).toBe(false);
      expect(l.keyValid(100 + T + 1)).toBe(ctl);
    }
  });

  it('a nullifier after t_due is a draw: the month stays paid', () => {
    const l = started();
    l.addEnvelope({ run: 0, m: 1, tDue: 100 + T, cm: 'e1' });
    l.landed('e1', 5_000);
    l.spent('e1', 100 + T + DAY);
    l.advance(100 + T + 2 * DAY);
    expect(l.rows.get('e1')!.paid).toBe(true);
  });

  it('S2b / S13: grace only with continuity and only while the sync lags, at most G_c', () => {
    for (const ctl of [false, true]) {
      const l = started({ graceWithoutContinuity: ctl });
      // month 2 without month 1: no continuity with the placed end
      l.addEnvelope({ run: 0, m: 2, tDue: 100 + 2 * T, cm: 'e2' });
      l.landed('e2', 5_000);
      l.advance(5_000);
      let free = 0;
      for (let t = 100 + 2 * T; t < 100 + 2 * T + 18_000; t += 10) if (l.keyValid(t)) free += 10;
      if (ctl) expect(free, 'control grace_without_continuity must be red').toBeGreaterThan(0);
      else expect(free).toBe(0);
    }
    // with continuity: served while the sync lags, bounded by G_c, and nothing once decided
    const l = started();
    l.addEnvelope({ run: 0, m: 1, tDue: 100 + T, cm: 'e1' });
    l.landed('e1', 5_000);
    l.advance(5_000);
    // a take-back at t_due - 180 that the server sees late (sync lag 18,000)
    let free = 0;
    for (let t = 100 + T; t < 100 + T + 18_000; t += 10) if (l.keyValid(t)) free += 10;
    l.spent('e1', 100 + T - 180);
    expect(free).toBeGreaterThan(0);
    expect(free).toBeLessThanOrEqual(G);
    l.advance(100 + T + 18_000);
    expect(l.rows.get('e1')!.paid).toBe(false);
    expect(l.keyValid(100 + T + 18_001)).toBe(false);
  });

  it('S3: ten loops of resume, token, pause give 0 token slots outside paid service', () => {
    for (const ctl of [false, true]) {
      const l = started({ noTokenCharge: ctl });
      const tokens: Array<[number, number]> = [];
      let t = 200;
      for (let i = 0; i < 10; i++) {
        const exp = l.token(t, 9_000);
        if (exp !== null) tokens.push([t, exp]);
        l.pauseOrStop(t + 1, false);
        t += 2;
        l.resume(t);
        t += 1;
      }
      const free = tokenFree(l, tokens);
      if (ctl) expect(free, 'control no_token_charge must be red').toBeGreaterThan(0);
      else expect(free).toBe(0);
      if (!ctl) expect(l.valueHolds()).toBe(true);
    }
  });

  it('S9: a resume places the kept time from max(t, e_tok), never overlapping', () => {
    for (const ctl of [false, true]) {
      const l = started({ resumeIgnoresTokens: ctl });
      l.token(1_000, 9_000);
      l.pauseOrStop(1_001, false);
      l.resume(1_002);
      if (ctl) expect(overlaps(l), 'control resume_ignores_tokens must be red').toBe(true);
      else expect(overlaps(l)).toBe(false);
    }
  });

  it('S4 spacing: pause at the end of a month with a token out, immediate resume: next due exactly T later', () => {
    const l = started();
    const t = 100 + T - 50;
    l.token(t, 9_000);
    l.pauseOrStop(t, false);
    l.resume(t);
    expect(l.view().anchor).toBe(null);
    expect(l.view().startMin).toBe(100 + T);
    expect(l.valueHolds()).toBe(true);
  });

  it('S8: a period paid during a pause joins the kept time; I5 bound', () => {
    const l = started();
    l.addEnvelope({ run: 0, m: 1, tDue: 100 + T, cm: 'e1' });
    l.landed('e1', 5_000);
    const tPause = 100 + T - 9_000;
    l.advance(tPause);
    l.pauseOrStop(tPause, false);
    l.advance(100 + T + 1);
    expect(l.kept).toBe(9_000 + T);
    expect(l.state).toBe('PAUSED');
    expect(l.valueHolds()).toBe(true);
  });

  it('S6: a second envelope for a credited month is banked, then placed at a restart', () => {
    const l = started();
    l.addEnvelope({ run: 0, m: 0, tDue: 100, cm: 'dup' });
    l.landed('dup', 120);
    l.advance(200);
    expect(l.bank).toBe(T);
    const end = 100 + T;
    expect(l.keyValid(end + 5)).toBe(false);
    l.restart(end + 5);
    expect(l.placed.at(-1)).toEqual([end + 5, end + 5 + T]);
    expect(l.view().anchor).toBe(end + 5 + T);
    expect(l.valueHolds()).toBe(true);
  });

  it('stop, resubscribe within R_ret, drop after it', () => {
    const l = started();
    l.pauseOrStop(1_000, true);
    expect(l.kept).toBe(100 + T - 1_000);
    l.resume(2_000);
    expect(l.state).toBe('ACTIVE');
    l.pauseOrStop(3_000, true);
    expect(() => l.resume(3_000 + 366 * DAY)).toThrow();
    l.dropAfterRetention(3_000 + 366 * DAY);
    expect(l.kept).toBe(0);
    expect(l.dropped).toBeGreaterThan(0);
    expect(l.valueHolds()).toBe(true);
  });

  it('a run beginning due now refuses an envelope due before the receipt slot or after its landing', () => {
    const l = mk();
    l.register(1_000);
    l.addEnvelope({ run: 0, m: 0, tDue: 999, cm: 'early' });
    l.landed('early', 1_010);
    l.addEnvelope({ run: 0, m: 0, tDue: 2_000, cm: 'late' });
    l.landed('late', 1_500);
    l.advance(3_000);
    expect(l.rows.get('early')!.paid).toBe(false);
    expect(l.rows.get('late')!.paid).toBe(false);
    expect(l.keyValid(2_500)).toBe(false);
  });
});

describe('S5 ledger binding (verify r1 targeted mutants)', () => {
  it('an envelope whose t_due is off the anchor + m T schedule is never credited (ledger-anchor-month)', () => {
    for (const off of [1, -1, T]) {
      const l = started();
      l.addEnvelope({ run: 0, m: 1, tDue: 100 + T + off, cm: 'e1' });
      l.landed('e1', 5_000);
      l.advance(100 + 2 * T + 2 * T);
      expect(l.rows.get('e1')!.paid, `off ${off}`).toBe(false);
      expect(l.placed).toEqual([[100, 100 + T]]);
    }
    // control: the on-schedule month is credited
    const l = started();
    l.addEnvelope({ run: 0, m: 1, tDue: 100 + T, cm: 'e1' });
    l.landed('e1', 5_000);
    l.advance(100 + T + 10);
    expect(l.rows.get('e1')!.paid).toBe(true);
  });
  it('the same commitment added twice is refused and never resets or credits its row again (ledger-dup-cm)', () => {
    const l = started();
    expect(l.addEnvelope({ run: 0, m: 1, tDue: 100 + T, cm: 'e1' })).toBe(true);
    l.landed('e1', 5_000);
    l.advance(100 + T + 10);
    const placed = JSON.stringify(l.placed);
    const paid = l.paidCount();
    // the wallet replay of the same opening, and a replay naming another month
    expect(l.addEnvelope({ run: 0, m: 1, tDue: 100 + T, cm: 'e1' })).toBe(false);
    expect(l.addEnvelope({ run: 0, m: 2, tDue: 100 + 2 * T, cm: 'e1' })).toBe(false);
    expect(l.rows.get('e1')!).toMatchObject({ m: 1, decided: true, paid: true });
    l.advance(100 + 3 * T);
    expect(l.paidCount()).toBe(paid);
    expect(JSON.stringify(l.placed)).toBe(placed);
    expect(l.valueHolds()).toBe(true);
  });
});

describe('I4 restart (targeted mutant)', () => {
  it('a restart places the bank from max(t, e_tok), never under a grace token still out', () => {
    const l = started();
    l.addEnvelope({ run: 0, m: 0, tDue: 100, cm: 'dup' });
    l.landed('dup', 120);
    l.advance(200);
    expect(l.bank).toBe(T);
    l.addEnvelope({ run: 0, m: 1, tDue: 100 + T, cm: 'e1' });
    l.landed('e1', 5_000);
    l.advance(5_000);
    const exp = l.token(100 + T + 10, 1_000_000)!;
    expect(exp).toBe(100 + T + G);
    l.spent('e1', 100 + T - 180);
    l.advance(100 + T + 100);
    expect(l.keyValid(100 + T + 100)).toBe(false);
    l.restart(100 + T + 100);
    // control: a restart from t would start the bank under the token's last slots
    expect(l.placed.at(-1)).toEqual([exp, exp + T]);
    expect(l.valueHolds()).toBe(true);
  });
});
