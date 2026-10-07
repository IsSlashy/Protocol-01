// The signed offer of SPEC-DELTA-SUBSCRIPTIONS 1.2: fields, signature, the wallet's checks
// (price range, period check, retention, receipt-key anchor) and the displayed values (S8).
import { bytesToHex, canonical, hexToBytes, sha256 } from './codec';
import { fingerprint, normFingerprint, signWith, verifyWith } from './keys';
import { SLOTS_PER_DAY } from './params';

export interface OfferBody {
  version: 1;
  merchantId: string;
  planId: string;
  /** price per period, lamports */
  P: bigint;
  T_days: number;
  /** period, slots */
  T: number;
  /** pk_M: the merchant's Ed25519 key as its 5 statement limbs, decimal strings (decision 92: the draw's PK) */
  pk_M: [string, string, string, string, string];
  G_c: number;
  R_ret: number;
  url: string;
  receiptPk: string;
  xwingPk: string;
  /** unix seconds */
  expiry: number;
}

export interface SignedOffer {
  body: OfferBody;
  sig: string;
}

const enc = (b: OfferBody) => canonical('P01/v2/offer', b as never);
export const offerHash = (b: OfferBody): string => bytesToHex(sha256(enc(b)));

export function signOffer(body: OfferBody, receiptSk: Uint8Array): SignedOffer {
  return { body, sig: bytesToHex(signWith(receiptSk, enc(body))) };
}

export interface OfferCheckInput {
  F: bigint;
  V_min: bigint;
  C_note: bigint;
  nowUnix: number;
  /** a fingerprint carried by the offer link, if any */
  linkFingerprint?: string;
  /** the receipt key pinned for this merchant by an earlier subscription, hex */
  pinnedReceiptPk?: string;
}

export interface OfferCheck {
  ok: boolean;
  errors: string[];
  warnings: string[];
  fingerprint: string;
  /** true when the fingerprint was compared (link or pin); false needs the explicit confirmation */
  anchored: boolean;
}

export const periodOk = (T: number, T_days: number): boolean =>
  Number.isInteger(T_days) && T_days >= 1 && Math.abs(T - T_days * SLOTS_PER_DAY) <= 0.1 * T_days * SLOTS_PER_DAY;

export function checkOffer(o: SignedOffer, i: OfferCheckInput): OfferCheck {
  const b = o.body;
  const errors: string[] = [];
  const warnings: string[] = [];
  const pk = hexToBytes(b.receiptPk);
  const fp = fingerprint(pk);
  if (!verifyWith(pk, enc(b), hexToBytes(o.sig))) errors.push('signature');
  if (b.version !== 1) errors.push('version');
  if (b.P < i.F + i.V_min || b.P > i.C_note) errors.push('price');
  if (!periodOk(b.T, b.T_days)) errors.push('period');
  if (b.R_ret < b.T) errors.push('retention');
  else if (b.R_ret < 365 * SLOTS_PER_DAY) warnings.push('retention-short');
  if (b.expiry <= i.nowUnix) errors.push('expired');
  let anchored = false;
  if (i.pinnedReceiptPk !== undefined) {
    if (i.pinnedReceiptPk !== b.receiptPk) errors.push('pinned-key-mismatch');
    else anchored = true;
  }
  if (i.linkFingerprint !== undefined) {
    if (normFingerprint(i.linkFingerprint) !== normFingerprint(fp)) errors.push('fingerprint-mismatch');
    else anchored = true;
  }
  return { ok: errors.length === 0, errors, warnings, fingerprint: fp, anchored };
}

/** S8: the values the wallet displays, from T at the measured slot rate */
export function displayValues(b: OfferBody, measuredSlotMs: number, H: number, F: bigint) {
  const periodSeconds = (b.T * measuredSlotMs) / 1000;
  const perDayLamports = (Number(b.P) * 86_400) / periodSeconds;
  const per30Days = BigInt(Math.ceil((30 * SLOTS_PER_DAY) / b.T)) * b.P;
  return {
    periodDays: periodSeconds / 86_400,
    perDayLamports,
    /** the most a 30-day window can draw */
    per30DaysMax: per30Days,
    setAsideLamports: BigInt(H) * b.P,
    outflowAtSubscription: BigInt(H + 1) * (b.P + F),
  };
}

/** JSON wire form: P as a decimal string */
export const offerToWire = (o: SignedOffer) => ({ body: { ...o.body, P: o.body.P.toString() }, sig: o.sig });
export function offerFromWire(j: { body: Omit<OfferBody, 'P'> & { P: string }; sig: string }): SignedOffer {
  return { body: { ...j.body, P: BigInt(j.body.P) }, sig: j.sig };
}
