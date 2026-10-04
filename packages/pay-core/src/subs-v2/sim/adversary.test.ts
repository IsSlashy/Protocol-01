// THE ADVERSARIAL RECEIVER TEST (principal goal (d), SUBS 5 and 6), blocking: a merchant and its
// license server across a year of draws try to link each subscriber to a depositing address, or
// two subscriptions of one wallet; our relayer tries to link a draw to its creation. Any angle
// significantly above uniform guessing fails. Positive controls must turn red.
import { describe, expect, it } from 'vitest';
import { SLOTS_PER_DAY as DAY } from '../params';
import { SIM_DEFAULT, simulate, rngOf, type SimControls } from './world';
import { scoreDepositLinks, scoreDrawToCreation, scoreTwoSubs, type AngleScore } from './attacker';

const SEEDS = Array.from({ length: Number(process.env.SUBS_ADV_YEARS ?? 10) }, (_, i) => 11 + i);
const ALPHA = 1e-3;
const runs = (controls: SimControls) => SEEDS.map((seed) => simulate({ ...SIM_DEFAULT, seed, controls }));
const fmt = (s: AngleScore) =>
  `${s.angle.padEnd(28)} trials ${String(s.trials).padStart(4)} hits ${String(s.hits).padStart(4)} rate ${s.rate.toFixed(4)} baseline ${s.baseline.toFixed(4)} bits ${Number.isFinite(s.bits) ? s.bits.toFixed(2) : '-inf'} p ${s.p.toExponential(2)}`;
const linked = (s: AngleScore, tests = 1) => s.p * tests < ALPHA && s.rate > s.baseline;

describe('adversarial receiver: merchant and license server across a year (simulated years, quiet pool)', () => {
  const honest = runs({});
  const angles = scoreDepositLinks(honest, rngOf(99));
  // hour windows: [0,1h], [1h,24h], [24h,72h], [72h,168h] (a held-back event used to land in the window just past the spacing)
  const WINDOWS: Array<[number, number]> = [[0, 9_000], [9_000, 216_000], [216_000, 648_000], [648_000, 1_512_000]];
  const twos = WINDOWS.map(([lo, hi], k) => scoreTwoSubs(honest, rngOf(98 - k), lo, hi));
  const draw = scoreDrawToCreation(honest, 30 * DAY);
  for (const s of [...angles, ...twos, draw]) console.log(`[honest] ${fmt(s)}`);

  it('no angle links a subscriber to a depositing address above chance', () => {
    for (const s of angles) expect(linked(s, angles.length), fmt(s)).toBe(false);
  });
  it('no angle links two subscriptions of one wallet from timing (IP excluded: the network residual)', () => {
    for (const two of twos) expect(linked(two, twos.length), fmt(two)).toBe(false);
  });
  it('our relayer does not link a draw to the creation that funded it above chance', () => {
    expect(linked(draw), fmt(draw)).toBe(false);
  });

  it('positive control: guard off and top-up delay off: the attacker wins (red)', () => {
    const s = scoreDepositLinks(runs({ guardOff: true, topUpDelayOff: true }), rngOf(97));
    for (const x of s) console.log(`[ctl topup+guard off] ${fmt(x)}`);
    expect(s.some((x) => linked(x, s.length))).toBe(true);
  });
  it('positive control: guard off and creation at app open: the attacker wins (red)', () => {
    const s = scoreDepositLinks(runs({ guardOff: true, createAtAppOpen: true }), rngOf(96));
    for (const x of s) console.log(`[ctl app-open+guard off] ${fmt(x)}`);
    expect(s.some((x) => linked(x, s.length))).toBe(true);
  });
  it('positive control: without the spacing between subscriptions (guard off), two subscriptions of one wallet pair up (red)', () => {
    const off = runs({ guardOff: true });
    const s = WINDOWS.map(([lo, hi], k) => scoreTwoSubs(off, rngOf(98 - k), lo, hi));
    for (const x of s) console.log(`[ctl spacing off] ${fmt(x)}`);
    expect(s.some((x) => linked(x, s.length))).toBe(true);
  });
  it('positive control: draws at the due slot: the relayer links draws to creations (red)', () => {
    const d = scoreDrawToCreation(runs({ drawAtDue: true }), 30 * DAY);
    console.log(`[ctl draw at due] ${fmt(d)}`);
    expect(linked(d)).toBe(true);
  });
});
