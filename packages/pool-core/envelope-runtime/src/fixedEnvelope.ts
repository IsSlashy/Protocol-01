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
 * D75 (founder 2026-11-30): note cap of a pool whose deposits credit the door plus three fees. One pays the first send,
 * the other two travel with the envelope, so its recipient can send it on without other funds (envelopeAmount). The
 * program accepts this cap only together with that deposit rule (vp_deposit_envelope_prepaid), so the cap names it.
 */
export const PREPAID_ENVELOPE_NOTE_CAP = ENVELOPE_FACE_CAP + 3n * F;
/** A note carries at most three fees beyond its face: the door + 3F deposit. */
const MAX_RESERVE_FEES = 3n;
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

/**
 * The fees a note carries beyond its envelope face: 0, F, 2F or 3F; null when its value is not a face plus whole fees.
 * Read from the value alone, whatever the note's origin (D75): a door + 3F deposit carries 3F, a door + F one F.
 */
export function envelopeReserveOf(value: bigint, params: { F: bigint }): bigint | null {
  if (params.F <= 0n || value <= 0n) return null;
  const rest = value % LAMPORTS_PER_SOL;
  if (rest % params.F !== 0n || rest / params.F > MAX_RESERVE_FEES) return null;
  return isEnvelopeDenominationSol(Number((value - rest) / LAMPORTS_PER_SOL)) ? rest : null;
}

/**
 * What an envelope payment delivers (direct) or locks in its link (claim), sent from a note of this face that carries
 * `reserve` in fees beyond it (D75). The payment spends one F and passes the rest of the note on: a direct payment
 * delivers face + reserve - F, a link holds face + reserve - F and its claim spends one more F. A note without
 * enough reserve sends the bare face directly, or a link of face + F, and another note pays the missing fees.
 * Fresh door + 3F deposit: direct face + 2F; its recipient sends face + F; the next one sends the bare face.
 */
export function envelopeAmount(faceSol: number, params: { F: bigint; C_note: bigint }, delivery: 'direct' | 'claim', reserve = 0n): bigint {
  if (!isEnvelopeDenominationSol(faceSol)) throw new RangeError('Unsupported envelope face value');
  if (params.F < 0n || reserve < 0n || (params.F > 0n && reserve % params.F !== 0n) || reserve > MAX_RESERVE_FEES * params.F) {
    throw new RangeError('Unsupported envelope fee reserve');
  }
  const least = delivery === 'claim' ? params.F : 0n;
  const passed = reserve - params.F > least ? reserve - params.F : least;
  const amount = BigInt(faceSol) * LAMPORTS_PER_SOL + passed;
  if (amount > params.C_note) throw new RangeError('Envelope exceeds the pool note limit');
  return amount;
}

export function envelopeClaimAmount(faceSol: number, params: { F: bigint; C_note: bigint }): bigint {
  return envelopeAmount(faceSol, params, 'claim');
}

/** Checks the gross claim embedded in a link without rounding partial SOL: face + F, or face + 2F from a note carrying 3F. */
export function isEnvelopeClaimAmount(amount: bigint, params: { F: bigint; C_note: bigint }): boolean {
  const reserve = envelopeReserveOf(amount, params);
  return amount <= params.C_note && (reserve === params.F || reserve === 2n * params.F);
}

type EnvelopeProfile = { a?: bigint; claimsOn?: boolean; F: bigint; C_note: bigint; doors: readonly bigint[]; depositFeeBps?: bigint };

const sameDoors = (doors: readonly bigint[], expected: readonly bigint[]) =>
  expected.length === doors.length && expected.every((door, index) => doors[index] === door);

/** The nine-door table takes either deposit rule (its note cap names it); the six-door table only door + F. */
export function isFixedEnvelopePool(p: EnvelopeProfile): boolean {
  if (p.a !== 0n || p.claimsOn !== true || p.F !== F) return false;
  if (p.C_note === ENVELOPE_NOTE_CAP) return sameDoors(p.doors, ENVELOPE_FUNDING_DOORS) || sameDoors(p.doors, LEGACY_ENVELOPE_FUNDING_DOORS);
  return p.C_note === PREPAID_ENVELOPE_NOTE_CAP && sameDoors(p.doors, ENVELOPE_FUNDING_DOORS);
}

export function isNetEnvelopePool(p: EnvelopeProfile): boolean {
  return p.doors.length === ENVELOPE_FUNDING_DOORS.length && isFixedEnvelopePool(p);
}

/**
 * The fees a deposit of this pool credits beyond the door: F (door + F pools) or 3F (D75); null for any other
 * configuration, which this client then refuses to deposit into.
 */
export function envelopePrepaid(p: EnvelopeProfile): bigint | null {
  return isNetEnvelopePool(p) ? p.C_note - ENVELOPE_FACE_CAP : null;
}

/** Debit excludes the network's signature and compute fees. All amounts are lamports. */
export function envelopeDepositQuote(face: bigint, p: EnvelopeProfile) {
  const prepaid = envelopePrepaid(p);
  if (prepaid === null || !p.doors.includes(face)) throw new RangeError('Unsupported net envelope deposit');
  const bps = p.depositFeeBps;
  if (bps === undefined || bps < 0n || bps > 500n) throw new RangeError('Invalid pool deposit fee');
  const noteValue = face + prepaid;
  if (noteValue > p.C_note) throw new RangeError('Deposit exceeds the pool note limit');
  const fee = depositFee(face, bps);
  return { face, noteValue, fee, total: noteValue + fee + KAPPA };
}

/** Value of a newly funded note under this configuration. Historical notes use their on-chain log. */
export function depositNoteValue(face: bigint, p: EnvelopeProfile): bigint {
  return isNetEnvelopePool(p) ? envelopeDepositQuote(face, p).noteValue : mintedValue(face, p.depositFeeBps);
}

/**
 * Recheck the terms already authorized before asking a wallet to sign. The program rechecks them at execution.
 * `expectedPrepaid` is the credit beyond the door that the quote showed (F when not given). A live read that names
 * another one refuses (D75: a door + F program never receives a door + 3F deposit, nor the reverse).
 */
export function assertDepositTerms(
  face: bigint, expectedEnvelopeFee: bigint | undefined,
  live: { netEnvelopeDeposits?: boolean; depositFeeBps?: bigint; envelopePrepaid?: bigint | null }, expectedPrepaid?: bigint,
) {
  const prepaidKnown = live.envelopePrepaid !== undefined || expectedPrepaid !== undefined;
  if ((live.netEnvelopeDeposits !== undefined && live.netEnvelopeDeposits !== (expectedEnvelopeFee !== undefined)) ||
      (expectedEnvelopeFee !== undefined && expectedEnvelopeFee !== depositFee(face, live.depositFeeBps)) ||
      (expectedEnvelopeFee !== undefined && prepaidKnown && live.envelopePrepaid !== (expectedPrepaid ?? F))) {
    throw new Error('The deposit terms changed. Review a new quote before signing.');
  }
}

/** A nine-door era can contain pre-upgrade notes minted at an earlier integral fee rate. */
export function depositFaceForValue(value: bigint, p: EnvelopeProfile): bigint {
  if (!isNetEnvelopePool(p)) return p.doors.find(d => mintedValue(d, p.depositFeeBps) === value) ?? value;
  const prepaid = envelopePrepaid(p) ?? p.F;
  return p.doors.find(face => {
    // a door + 3F era keeps the door + F notes minted before its switch
    if (value === face + p.F || value === face + prepaid) return true;
    const fee = face - value;
    // These doors are whole SOL: each basis point is an integer number of lamports.
    return fee >= 0n && fee <= depositFee(face, 500n) && fee % (face / 10_000n) === 0n;
  }) ?? value;
}
