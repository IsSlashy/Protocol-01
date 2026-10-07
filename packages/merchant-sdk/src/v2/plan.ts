// A plan: the signed offer with o_M = S_258(nk_D || d_M || beta_M) (fresh d_M and 12-felt
// beta_M per plan), the receipt key and the server's X-Wing key. nk_D and d_M, beta_M go to the
// draw service; the receipt and X-Wing secret keys stay in the license server.
import {
  DEFAULT_GRACE, DEFAULT_RETENTION, NOMINAL_PERIOD, bytesToHex, ownerDigest, randomBytes, randomFelts, receiptKeygen,
  signOffer, xwingKeygen, type D4, type Felt, type SignedOffer,
} from '../../../pay-core/src/subs-v2/index';

export interface MerchantPlan {
  offer: SignedOffer;
  receiptSk: Uint8Array;
  xwingSk: Uint8Array;
  d_M: Felt;
  beta_M: Felt[];
}

export function createMerchantPlan(p: {
  merchantId: string;
  planId: string;
  P: bigint;
  T_days: number;
  /** T in slots; default the nominal 216,000 x T_days */
  T?: number;
  url: string;
  nk_D: D4;
  expiryUnix: number;
  G_c?: number;
  R_ret?: number;
}): MerchantPlan {
  const rk = receiptKeygen();
  const xk = xwingKeygen();
  const db = randomBytes(4);
  const d_M = BigInt(new DataView(db.buffer).getUint32(0, true));
  const beta_M = randomFelts(12);
  const oM = ownerDigest(p.nk_D, d_M, beta_M);
  const offer = signOffer(
    {
      version: 1, merchantId: p.merchantId, planId: p.planId, P: p.P, T_days: p.T_days, T: p.T ?? NOMINAL_PERIOD(p.T_days),
      o_M: oM.map((x) => x.toString()) as [string, string, string, string], G_c: p.G_c ?? DEFAULT_GRACE,
      R_ret: p.R_ret ?? DEFAULT_RETENTION, url: p.url, receiptPk: bytesToHex(rk.publicKey), xwingPk: bytesToHex(xk.publicKey),
      expiry: p.expiryUnix,
    },
    rk.secretKey,
  );
  return { offer, receiptSk: rk.secretKey, xwingSk: xk.secretKey, d_M, beta_M };
}
