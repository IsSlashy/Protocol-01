// THE ADVERSARIAL RECEIVER TEST (principal goal (d), SUBS 5 and 6; decisions 88 to 90 of 2026-10-07), blocking:
// the merchant across simulated years tries to link each subscriber to a depositing address, or two subscriptions of
// one wallet; a chain observer tries to link a draw to its creation. Any angle significantly above uniform guessing
// fails. Positive controls must turn red. The fix (views.ts merchantBlind): our relayer holds the openings and draws,
// the merchant learns per paid period the price, the due slot on a merchant-wide grid, the draw's landing and its
// token's checks, nothing that names a subscriber. The earlier design (the merchant draws: it holds every opening,
// grouped by sid) is kept as the positive control; it is red at 90 years with the honest wallet rules.
import { describe, expect, it } from 'vitest';
import { SLOTS_PER_DAY as DAY } from '../params';
import { SIM_DEFAULT, simulate, rngOf, type SimControls } from './world';
import { scoreDepositLinks, scoreDrawToCreation, scoreTwoSubs, type AngleScore } from './attacker';
import { envelopeOpenings, merchantBlind, merchantBlindGrouped } from './views';

const SEEDS = Array.from({ length: Number(process.env.SUBS_ADV_YEARS ?? 10) }, (_, i) => 11 + i);
const ALPHA = 1e-3;
const runs = (controls: SimControls) => SEEDS.map((seed) => simulate({ ...SIM_DEFAULT, seed, controls }));
const fmt = (s: AngleScore) =>
  `${s.angle.padEnd(28)} trials ${String(s.trials).padStart(4)} hits ${String(s.hits).padStart(4)} rate ${s.rate.toFixed(4)} baseline ${s.baseline.toFixed(4)} bits ${Number.isFinite(s.bits) ? s.bits.toFixed(2) : '-inf'} p ${s.p.toExponential(2)}`;
const linked = (s: AngleScore, tests = 1) => s.p * tests < ALPHA && s.rate > s.baseline;

describe('adversarial merchant across simulated years (quiet pool): the merchant blind, our relayer draws', () => {
  const honest = runs({});
  const angles = scoreDepositLinks(honest.map(merchantBlind), rngOf(99));
  const grouped = scoreDepositLinks(honest.map(merchantBlindGrouped), rngOf(95));
  for (const s of grouped) console.log(`[honest, periods grouped] ${fmt(s)}`);
  // what the party that draws learns from the openings (our relayer under decision 89): reported, not a merchant angle
  for (const s of scoreDepositLinks(honest.map(envelopeOpenings), rngOf(94))) console.log(`[relayer: one opening each] ${fmt(s)}`);
  // hour windows: [0,1h], [1h,24h], [24h,72h], [72h,168h] (a held-back event used to land in the window just past the spacing)
  const WINDOWS: Array<[number, number]> = [[0, 9_000], [9_000, 216_000], [216_000, 648_000], [648_000, 1_512_000]];
  const twos = WINDOWS.map(([lo, hi], k) => scoreTwoSubs(honest.map(merchantBlindGrouped), rngOf(98 - k), lo, hi));
  const draw = scoreDrawToCreation(honest, 30 * DAY);
  for (const s of [...angles, ...twos, draw]) console.log(`[honest] ${fmt(s)}`);

  it('no angle links a subscriber to a depositing address above chance', () => {
    for (const s of angles) expect(linked(s, angles.length), fmt(s)).toBe(false);
  });
  it('even handed which paid periods belong to one subscription (beyond decision 90), no angle links above chance', () => {
    for (const s of grouped) expect(linked(s, grouped.length), fmt(s)).toBe(false);
  });
  it('the blind merchant stays at chance with the guard and the top-up delay off (the fix does not rest on them)', () => {
    const s = scoreDepositLinks(runs({ guardOff: true, topUpDelayOff: true }).map(merchantBlind), rngOf(93));
    for (const x of s) console.log(`[blind, topup+guard off] ${fmt(x)}`);
    for (const x of s) expect(linked(x, s.length), fmt(x)).toBe(false);
  });
  it.skipIf(SEEDS.length < 90)('positive control at 90 years: the merchant holding the openings (the earlier design) links (red)', () => {
    const s = scoreDepositLinks(honest, rngOf(92));
    for (const x of s) console.log(`[ctl openings, honest rules] ${fmt(x)}`);
    expect(s.some((x) => linked(x, s.length))).toBe(true);
  });
  it('no angle links two subscriptions of one wallet from timing (IP excluded: the network residual)', () => {
    for (const two of twos) expect(linked(two, twos.length), fmt(two)).toBe(false);
  });
  it('our relayer does not link a draw to the creation that funded it above chance', () => {
    expect(linked(draw), fmt(draw)).toBe(false);
  });

  it('positive control: the merchant holding the openings, guard off and top-up delay off, wins (red)', () => {
    const s = scoreDepositLinks(runs({ guardOff: true, topUpDelayOff: true }), rngOf(97));
    for (const x of s) console.log(`[ctl topup+guard off] ${fmt(x)}`);
    expect(s.some((x) => linked(x, s.length))).toBe(true);
  });
  it('positive control: the merchant holding the openings, guard off and creation at app open, wins (red)', () => {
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
