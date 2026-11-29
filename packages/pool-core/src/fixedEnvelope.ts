import { F, LAMPORTS_PER_SOL } from './constants';

/** Face value credited to the recipient's private wallet. */
export const ENVELOPE_DENOMINATIONS_SOL: readonly number[] = Object.freeze([
  1, 2, 3, 4, ...Array.from({ length: 20 }, (_, index) => 5 * (index + 1)),
]);

export const ENVELOPE_NOTE_CAP = 100n * LAMPORTS_PER_SOL + F;
/** Public deposit denominations for newly initialized envelope pools. */
export const ENVELOPE_FUNDING_DOORS = Object.freeze(
  [1n, 2n, 3n, 4n, 5n, 10n, 20n, 50n, 100n].map(sol => sol * LAMPORTS_PER_SOL),
);
/** Earlier envelope pools use this six-door table until their configuration changes. */
const LEGACY_ENVELOPE_FUNDING_DOORS = Object.freeze(
  [1n, 5n, 10n, 20n, 50n, 100n].map(sol => sol * LAMPORTS_PER_SOL),
);

export function isEnvelopeDenominationSol(value: unknown): value is number {
  return typeof value === 'number' && ENVELOPE_DENOMINATIONS_SOL.includes(value);
}

export function envelopeAmount(faceSol: number, params: { F: bigint; C_note: bigint }, delivery: 'direct' | 'claim'): bigint {
  if (!isEnvelopeDenominationSol(faceSol)) throw new RangeError('Unsupported envelope face value');
  const amount = BigInt(faceSol) * LAMPORTS_PER_SOL + (delivery === 'claim' ? params.F : 0n);
  if (params.F < 0n || amount > params.C_note) throw new RangeError('Envelope exceeds the pool note limit');
  return amount;
}

export function envelopeClaimAmount(faceSol: number, params: { F: bigint; C_note: bigint }): bigint {
  return envelopeAmount(faceSol, params, 'claim');
}

/** Checks the gross claim embedded in a note without rounding partial SOL. */
export function isEnvelopeClaimAmount(amount: bigint, params: { F: bigint; C_note: bigint }): boolean {
  const net = amount - params.F;
  return amount <= params.C_note && net > 0n && net % LAMPORTS_PER_SOL === 0n &&
    isEnvelopeDenominationSol(Number(net / LAMPORTS_PER_SOL));
}

export function isFixedEnvelopePool(p: { a?: bigint; claimsOn?: boolean; F: bigint; C_note: bigint; doors: readonly bigint[] }): boolean {
  return p.a === 0n && p.claimsOn === true && p.F === F && p.C_note === ENVELOPE_NOTE_CAP &&
    [ENVELOPE_FUNDING_DOORS, LEGACY_ENVELOPE_FUNDING_DOORS].some(expected =>
      expected.length === p.doors.length && expected.every((door, index) => p.doors[index] === door));
}
