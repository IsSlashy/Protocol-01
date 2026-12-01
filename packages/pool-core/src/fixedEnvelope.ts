import { depositFee, F, KAPPA, LAMPORTS_PER_SOL, mintedValue } from './constants';

/** Face value credited to the recipient's private wallet. */
export const ENVELOPE_DENOMINATIONS_SOL: readonly number[] = Object.freeze([
  1, 2, 3, 4, ...Array.from({ length: 20 }, (_, index) => 5 * (index + 1)),
]);

/** The largest envelope face. */
export const ENVELOPE_FACE_CAP = 100n * LAMPORTS_PER_SOL;
/** Note cap of a pool whose deposits credit the door plus one fee F (the devnet program deployed 2026-11-29). */
export const ENVELOPE_NOTE_CAP = ENVELOPE_FACE_CAP + F;
/**
 * D75 (founder 2026-11-30): note cap of a pool whose deposits credit the door plus three fees, taken with
 * vp_deposit_envelope_prepaid; the program accepts it with the nine doors only (validate_params). The wallet and relay
 * profile functions of this tree still read only ENVELOPE_NOTE_CAP: the D75 client lane carries theirs.
 */
export const PREPAID_ENVELOPE_NOTE_CAP = ENVELOPE_FACE_CAP + 3n * F;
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

type EnvelopeProfile = { a?: bigint; claimsOn?: boolean; F: bigint; C_note: bigint; doors: readonly bigint[]; depositFeeBps?: bigint };

export function isFixedEnvelopePool(p: EnvelopeProfile): boolean {
  return p.a === 0n && p.claimsOn === true && p.F === F && p.C_note === ENVELOPE_NOTE_CAP &&
    [ENVELOPE_FUNDING_DOORS, LEGACY_ENVELOPE_FUNDING_DOORS].some(expected =>
      expected.length === p.doors.length && expected.every((door, index) => p.doors[index] === door));
}

export function isNetEnvelopePool(p: EnvelopeProfile): boolean {
  return p.doors.length === ENVELOPE_FUNDING_DOORS.length && isFixedEnvelopePool(p);
}

/** Debit excludes the network's signature and compute fees. All amounts are lamports. */
export function envelopeDepositQuote(face: bigint, p: EnvelopeProfile) {
  if (!isNetEnvelopePool(p) || !p.doors.includes(face)) throw new RangeError('Unsupported net envelope deposit');
  const bps = p.depositFeeBps;
  if (bps === undefined || bps < 0n || bps > 500n) throw new RangeError('Invalid pool deposit fee');
  const noteValue = face + p.F;
  if (noteValue > p.C_note) throw new RangeError('Deposit exceeds the pool note limit');
  const fee = depositFee(face, bps);
  return { face, noteValue, fee, total: noteValue + fee + KAPPA };
}

/** Value of a newly funded note under this configuration. Historical notes use their on-chain log. */
export function depositNoteValue(face: bigint, p: EnvelopeProfile): bigint {
  return isNetEnvelopePool(p) ? envelopeDepositQuote(face, p).noteValue : mintedValue(face, p.depositFeeBps);
}

/** Recheck the terms already authorized before asking a wallet to sign. The program rechecks them at execution. */
export function assertDepositTerms(face: bigint, expectedEnvelopeFee: bigint | undefined, live: { netEnvelopeDeposits?: boolean; depositFeeBps?: bigint }) {
  if ((live.netEnvelopeDeposits !== undefined && live.netEnvelopeDeposits !== (expectedEnvelopeFee !== undefined)) ||
      (expectedEnvelopeFee !== undefined && expectedEnvelopeFee !== depositFee(face, live.depositFeeBps))) {
    throw new Error('The deposit terms changed. Review a new quote before signing.');
  }
}

/** A nine-door era can contain pre-upgrade notes minted at an earlier integral fee rate. */
export function depositFaceForValue(value: bigint, p: EnvelopeProfile): bigint {
  if (!isNetEnvelopePool(p)) return p.doors.find(d => mintedValue(d, p.depositFeeBps) === value) ?? value;
  return p.doors.find(face => {
    if (value === face + p.F) return true;
    const fee = face - value;
    // These doors are whole SOL: each basis point is an integer number of lamports.
    return fee >= 0n && fee <= depositFee(face, 500n) && fee % (face / 10_000n) === 0n;
  }) ?? value;
}
