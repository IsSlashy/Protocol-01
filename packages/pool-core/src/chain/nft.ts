/**
 * Host model of a nullifier tree (zk_shielded value_pool::nft::model, ported):
 * SHA-256 indexed tree of depth 26, sentinel (0, 0, 0) at index 0. The relayer
 * rebuilds it from the bulk-synced vjs logs (nullifiers in landing order) to
 * write the low-leaf witnesses of the stage. No per-nullifier query.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { concat, u32le, u64le } from '../felt.js';

export const NF_DEPTH = 26;
type H = Uint8Array;
const Z0 = new Uint8Array(32);

export function leafHash(value: H, nextIndex: number, nextValue: H): H {
  return sha256(concat(Uint8Array.of(2), value, u32le(nextIndex), nextValue));
}
export function nftNode(l: H, r: H): H {
  return sha256(concat(Uint8Array.of(3), l, r));
}
let zc: H[] | null = null;
export function nftZeros(): H[] {
  if (!zc) {
    zc = [Z0];
    for (let k = 0; k < NF_DEPTH; k++) zc.push(nftNode(zc[k], zc[k]));
  }
  return zc;
}

/** Nullifier-tree value of a digest (4 limbs u64 LE): limb0 BE || limb1 BE || limb2 BE || limb3 BE. */
export function nfValue(nf: H): H {
  if (nf.length !== 32) throw new Error('nf: 32 bytes');
  const out = new Uint8Array(32);
  for (let l = 0; l < 4; l++) for (let b = 0; b < 8; b++) out[8 * l + b] = nf[8 * l + 7 - b];
  return out;
}

export function cmpBytes(a: H, b: H): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}

export interface NfWitness { index: number; value: H; nextIndex: number; nextValue: H; sibs: H[] }

export class NfModel {
  leaves: [H, number, H][] = [[Z0, 0, Z0]];

  private levelsAll(): H[][] {
    const z = nftZeros();
    let level = this.leaves.map(([v, n, nv]) => leafHash(v, n, nv));
    const out = [level];
    for (let l = 0; l < NF_DEPTH; l++) {
      const up: H[] = [];
      for (let p = 0; p < Math.ceil(level.length / 2); p++) up.push(nftNode(level[2 * p], 2 * p + 1 < level.length ? level[2 * p + 1] : z[l]));
      level = up;
      out.push(level);
    }
    return out;
  }
  root(): H {
    return this.levelsAll()[NF_DEPTH][0];
  }
  low(nf: H): number {
    let best = 0;
    this.leaves.forEach(([v], i) => {
      if (cmpBytes(v, nf) < 0 && cmpBytes(v, this.leaves[best][0]) >= 0) best = i;
    });
    return best;
  }
  witness(index: number): NfWitness {
    const z = nftZeros();
    const lv = this.levelsAll();
    const sibs: H[] = [];
    let i = index;
    for (let l = 0; l < NF_DEPTH; l++) {
      const sib = i ^ 1;
      sibs.push(sib < lv[l].length ? lv[l][sib] : z[l]);
      i >>= 1;
    }
    const [value, nextIndex, nextValue] = this.leaves[index];
    return { index, value, nextIndex, nextValue, sibs };
  }
  has(v: H): boolean {
    return this.leaves.some(([x]) => cmpBytes(x, v) === 0);
  }
  /** Apply one pair (values, not digests) the way the program does. */
  insertPair(a: H, b: H): void {
    if (cmpBytes(a, b) === 0) throw new Error('same nullifier');
    const [lo, hi] = cmpBytes(a, b) < 0 ? [a, b] : [b, a];
    const li = this.low(lo);
    const hiI = this.low(hi);
    const next = this.leaves.length;
    if (li === hiI) {
      const [v, n, nv] = this.leaves[li];
      this.leaves[li] = [v, next, lo];
      this.leaves.push([lo, next + 1, hi]);
      this.leaves.push([hi, n, nv]);
    } else {
      const [v, n, nv] = this.leaves[li];
      this.leaves[li] = [v, next, lo];
      this.leaves.push([lo, n, nv]);
      const [v2, n2, nv2] = this.leaves[hiI];
      this.leaves[hiI] = [v2, next + 1, hi];
      this.leaves.push([hi, n2, nv2]);
    }
  }
}

/** Stage encoding of a witness: index u64 | value | next_index u64 | next_value | zero_mask u32 | pad u32 | non-omitted siblings. */
export function encodeNfWitness(w: NfWitness): H {
  const z = nftZeros();
  let mask = 0;
  const kept: H[] = [];
  for (let k = 0; k < NF_DEPTH; k++) {
    if (cmpBytes(w.sibs[k], z[k]) === 0) mask |= 1 << k;
    else kept.push(w.sibs[k]);
  }
  return concat(u64le(BigInt(w.index)), w.value, u64le(BigInt(w.nextIndex)), w.nextValue, u32le(mask >>> 0), new Uint8Array(4), ...kept);
}

/**
 * The vjs stage payload: public inputs 40 x u64 LE (320) || checkpoint row index u64 ||
 * R_w (32) || witness(nf_lo) || witness(nf_hi), witnesses against the model's current root.
 */
export function stagePayload(pub: H, row: bigint, model: NfModel, nf1: H, nf2: H): H {
  if (pub.length !== 320) throw new Error('public inputs: 320 bytes');
  const a = nfValue(nf1);
  const b = nfValue(nf2);
  if (model.has(a) || model.has(b)) throw new Error('nullifier already spent');
  const [lo, hi] = cmpBytes(a, b) < 0 ? [a, b] : [b, a];
  const wl = model.witness(model.low(lo));
  const wh = model.witness(model.low(hi));
  return concat(pub, u64le(row), model.root(), encodeNfWitness(wl), encodeNfWitness(wh));
}
