// Poseidon2 Goldilocks t = 12 (x^7, 8 full and 22 partial rounds) and the sponge of
// p01-poseidon2 (hash.rs hash_elements), a TS twin of v2/vjs/src/native.rs for the
// domains a subscription needs. Checked against fixtures/p2-note-kat.json.
import { P2_DIAG_M_1, P2_EXT_FINAL, P2_EXT_INIT, P2_INTERNAL, P2_P, DOMAIN_TAG } from './p2constants';

export type Felt = bigint;
export type D4 = readonly [Felt, Felt, Felt, Felt];

const P = P2_P;
const add = (a: bigint, b: bigint): bigint => (a + b) % P;
function pow7(x: bigint): bigint {
  const x2 = (x * x) % P;
  const x4 = (x2 * x2) % P;
  return (((x4 * x2) % P) * x) % P;
}

function externalLinear(s: bigint[]): void {
  const y = new Array<bigint>(12);
  for (let b = 0; b < 3; b++) {
    const [x0, x1, x2, x3] = [s[4 * b], s[4 * b + 1], s[4 * b + 2], s[4 * b + 3]];
    y[4 * b] = 5n * x0 + 7n * x1 + x2 + 3n * x3;
    y[4 * b + 1] = 4n * x0 + 6n * x1 + x2 + x3;
    y[4 * b + 2] = x0 + 3n * x1 + 5n * x2 + 7n * x3;
    y[4 * b + 3] = x0 + x1 + 4n * x2 + 6n * x3;
  }
  for (let i = 0; i < 12; i++) {
    const l = i % 4;
    s[i] = (y[i] + y[l] + y[4 + l] + y[8 + l]) % P;
  }
}

function internalLinear(s: bigint[]): void {
  let sum = 0n;
  for (const x of s) sum += x;
  for (let i = 0; i < 12; i++) s[i] = (s[i] * P2_DIAG_M_1[i] + sum) % P;
}

function fullRound(s: bigint[], rc: readonly bigint[]): void {
  for (let i = 0; i < 12; i++) s[i] = pow7(add(s[i], rc[i]));
  externalLinear(s);
}

export function permute(s: bigint[]): void {
  for (let i = 0; i < 12; i++) s[i] %= P;
  externalLinear(s);
  for (const rc of P2_EXT_INIT) fullRound(s, rc);
  for (const c of P2_INTERNAL) {
    s[0] = pow7(add(s[0], c));
    internalLinear(s);
  }
  for (const rc of P2_EXT_FINAL) fullRound(s, rc);
}

/** S_domain(m): the padded sponge, capacity IV [DOMAIN_TAG, domain, len, 1]. */
export function sponge(domain: number, m: readonly Felt[]): D4 {
  for (const x of m) if (x < 0n || x >= P) throw new Error('p2: non-canonical felt');
  const s: bigint[] = [0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, DOMAIN_TAG, BigInt(domain), BigInt(m.length), 1n];
  let i = 0;
  for (; i + 8 <= m.length; i += 8) {
    for (let j = 0; j < 8; j++) s[j] = add(s[j], m[i + j]);
    permute(s);
  }
  const last = new Array<bigint>(8).fill(0n);
  const rem = m.length - i;
  for (let j = 0; j < rem; j++) last[j] = m[i + j];
  last[rem] = 1n;
  for (let j = 0; j < 8; j++) s[j] = add(s[j], last[j]);
  permute(s);
  return [s[0], s[1], s[2], s[3]];
}

export const DOM = { NK: 257, OWNER: 258, NOTEX: 261, LEAF: 262, NF: 263, NF_CLAIM: 264, ENVOWNER: 265 } as const;

export const nkOf = (sk: D4): D4 => sponge(DOM.NK, sk);
/** T1 = S_258(nk || d || beta). */
export const ownerDigest = (nk: D4, d: Felt, beta: readonly Felt[]): D4 => {
  if (beta.length !== 12) throw new Error('p2: beta is 12 felts');
  return sponge(DOM.OWNER, [...nk, d, ...beta]);
};
/**
 * The owner of a monthly envelope (decision 92): S_265(o_S || pk_M4 || pk_M0..3 || t_due), pk_M the merchant's Ed25519
 * key in its 5 statement limbs (pkLimbsOf): the draw names it as PK and the program checks its signature.
 */
export const envOwner = (oS: D4, pkM: readonly Felt[], tDue: Felt): D4 => {
  if (pkM.length !== 5) throw new Error('p2: pk_M is 5 limbs');
  return sponge(DOM.ENVOWNER, [...oS, pkM[4], pkM[0], pkM[1], pkM[2], pkM[3], tDue]);
};
/** An Ed25519 key (32 bytes) as the statement's 5 PK limbs: 4 of 7 bytes, the top one of 4 (pool-core pkLimbs). */
export const pkLimbsOf = (pk: Uint8Array): Felt[] => {
  if (pk.length !== 32) throw new Error('p2: pk is 32 bytes');
  return Array.from({ length: 5 }, (_, i) => {
    let x = 0n;
    const n = i < 4 ? 7 : 4;
    for (let k = n - 1; k >= 0; k--) x = (x << 8n) | BigInt(pk[7 * i + k]);
    return x;
  });
};
/** X = S_261(o || psi || r). */
export const noteX = (o: D4, psi: readonly Felt[], r: readonly Felt[]): D4 => sponge(DOM.NOTEX, [...o, ...psi, ...r]);
/** L = S_262(v || a || tag || rho || X || s). */
export const leafOf = (v: Felt, a: Felt, tag: Felt, rho: D4, x: D4, s: readonly Felt[]): D4 =>
  sponge(DOM.LEAF, [v, a, tag, ...rho, ...x, ...s]);
/** nf of an envelope: S_264(L || 0^12 || rho || psi || idx || g || era). */
export const nfClaim = (l: D4, rho: D4, psi: readonly Felt[], idx: Felt, g: Felt, era: Felt): D4 =>
  sponge(DOM.NF_CLAIM, [...l, ...new Array<bigint>(12).fill(0n), ...rho, ...psi, idx, g, era]);

export const d4Hex = (x: D4): string => x.map((v) => v.toString(16).padStart(16, '0')).join('');
export const d4Eq = (a: D4, b: D4): boolean => a.every((v, i) => v === b[i]);
