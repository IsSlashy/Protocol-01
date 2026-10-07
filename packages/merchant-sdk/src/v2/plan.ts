// A plan: the signed offer with pk_M, the merchant's Ed25519 key that signs each draw (decision 92),
// the receipt key and the server's X-Wing key. The receipt and X-Wing secret keys stay in the
// license server; the merchant's signing key stays with the merchant.
import {
  DEFAULT_GRACE, DEFAULT_RETENTION, NOMINAL_PERIOD, bytesToHex, pkLimbsOf, receiptKeygen,
  signOffer, xwingKeygen, type SignedOffer,
} from '../../../pay-core/src/subs-v2/index';

export interface MerchantPlan {
  offer: SignedOffer;
  receiptSk: Uint8Array;
  xwingSk: Uint8Array;
}

export function createMerchantPlan(p: {
  merchantId: string;
  planId: string;
  P: bigint;
  T_days: number;
  /** T in slots; default the nominal 216,000 x T_days */
  T?: number;
  url: string;
  /** the merchant's Ed25519 public key (32 bytes) */
  merchantPk: Uint8Array;
  expiryUnix: number;
  G_c?: number;
  R_ret?: number;
}): MerchantPlan {
  const rk = receiptKeygen();
  const xk = xwingKeygen();
  const pkM = pkLimbsOf(p.merchantPk);
  const offer = signOffer(
    {
      version: 1, merchantId: p.merchantId, planId: p.planId, P: p.P, T_days: p.T_days, T: p.T ?? NOMINAL_PERIOD(p.T_days),
      pk_M: pkM.map((x) => x.toString()) as [string, string, string, string, string], G_c: p.G_c ?? DEFAULT_GRACE,
      R_ret: p.R_ret ?? DEFAULT_RETENTION, url: p.url, receiptPk: bytesToHex(rk.publicKey), xwingPk: bytesToHex(xk.publicKey),
      expiry: p.expiryUnix,
    },
    rk.secretKey,
  );
  return { offer, receiptSk: rk.secretKey, xwingSk: xk.secretKey };
}
