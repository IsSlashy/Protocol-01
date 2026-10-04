// Binding of an envelope opening to its landed commitment, and the spend builders' input checks
// (verify r1 targeted mutants: opening-cm-binding, spend-branch-binding, spend-envelopes-one-tree).
import { describe, expect, it } from 'vitest';
import { randomFelts, type D4 } from './index';
import { openingFromMessage, openingMessage, type EnvelopeOpening } from './envelope';
import { BuildError, buildDraw, buildTakeBack, type EnvelopeInput } from './builder';
import { randomBytes } from './codec';

const P = 1_000_000_000n;
const F = 650_000n;
const opening = (m: number): EnvelopeOpening => ({
  run: 0, m, P, tDue: 6_480_000 * (m + 1), oS: randomFelts(4) as unknown as D4, oM: randomFelts(4) as unknown as D4,
  psi: randomFelts(8), r: randomFelts(8), rho: randomFelts(4) as unknown as D4, a: 0n,
});
const input = (o: EnvelopeOpening, branch: 'takeback' | 'draw', tree = 0): EnvelopeInput => ({
  kind: 'envelope', opening: o, branch, d: randomFelts(1)[0], beta: randomFelts(12), tree,
});

describe('an opening must open the landed commitment', () => {
  const o = opening(0);
  const msg = openingMessage(randomBytes(32), randomBytes(32), o);
  const other = openingMessage(randomBytes(32), randomBytes(32), opening(0));
  it('a tampered psi, r, o_S, t_due or rho is refused', () => {
    const tampered = [
      { ...msg, psi: other.psi },
      { ...msg, r: other.r },
      { ...msg, oS: other.oS },
      { ...msg, rho: other.rho },
      { ...msg, tDue: msg.tDue + 1 },
      { ...msg, m: msg.m + 1, tDue: msg.tDue + 6_480_000 },
      { ...msg, cm: other.cm },
    ];
    for (const t of tampered) expect(openingFromMessage(t, P, o.oM, 0n)).toBeNull();
    // the merchant's own o_M, price and asset are part of the commitment too
    expect(openingFromMessage(msg, P + 1n, o.oM, 0n)).toBeNull();
    expect(openingFromMessage(msg, P, opening(0).oM, 0n)).toBeNull();
  });
  it('control: the genuine message opens its commitment', () => {
    expect(openingFromMessage(msg, P, o.oM, 0n)).not.toBeNull();
  });
});

describe('spend builders: branch and tree of envelope inputs', () => {
  it('a draw built from take-back-branch inputs is refused, and a take-back from draw-branch inputs', () => {
    expect(() => buildDraw([input(opening(0), 'takeback')], F)).toThrow(/branch/);
    expect(() => buildDraw([input(opening(0), 'draw'), input(opening(1), 'takeback')], F)).toThrow(/branch/);
    expect(() => buildTakeBack([input(opening(0), 'draw')], F)).toThrow(/branch/);
    expect(() => buildTakeBack([input(opening(0), 'takeback'), input(opening(1), 'draw')], F)).toThrow(BuildError);
  });
  it('two envelopes of two trees are refused in one VJS', () => {
    expect(() => buildDraw([input(opening(0), 'draw', 0), input(opening(1), 'draw', 1)], F)).toThrow(/one tree/);
    expect(() => buildTakeBack([input(opening(0), 'takeback', 0), input(opening(1), 'takeback', 1)], F)).toThrow(/one tree/);
  });
  it('control: matching branch and one tree build, with the output 2P - F', () => {
    const d = buildDraw([input(opening(0), 'draw', 1), input(opening(1), 'draw', 1)], F);
    expect(d.outputs[0]).toMatchObject({ kind: 'own', v: 2n * P - F });
    expect(buildTakeBack([input(opening(0), 'takeback')], F).outputs[0]).toMatchObject({ v: P - F });
  });
});
