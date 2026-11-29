/**
 * The circuit's own Poseidon2 note hashes and the VJS prover, through the v2
 * wasm blob (crate v2/wasm). One interface, two loaders: the browser worker
 * (inlined twin, src/prover/worker.ts) and Node (src/prover/nodeWasm.ts).
 */
import { TREE_DEPTH } from './constants';

/** The wasm exports of p01-v2-wasm (packages/pool-core/wasm/p01_v2.d.ts). */
export interface V2Wasm {
  v2_abi_version(): number;
  vjs_prove(witness: Uint8Array, pub: Uint8Array, deployment: Uint8Array, submitter: Uint8Array, profile: number): Uint8Array;
  vjs_derive_public(witness: Uint8Array, base: Uint8Array): Uint8Array;
  vjs_check(witness: Uint8Array, pub: Uint8Array): string;
  vjs_verify(proof: Uint8Array, pub: Uint8Array, deployment: Uint8Array, submitter: Uint8Array, profile: number): boolean;
  vjs_digest(proof: Uint8Array, pub: Uint8Array, deployment: Uint8Array, submitter: Uint8Array, profile: number): Uint8Array;
  vjs_proof_bytes(profile: number): number;
  p2_nk(sk: Uint8Array): Uint8Array;
  p2_owner(nk: Uint8Array, d: bigint, beta: Uint8Array): Uint8Array;
  p2_claim_owner(pk: Uint8Array, o_ref: Uint8Array, t_exp: bigint): Uint8Array;
  p2_env_owner(o_s: Uint8Array, o_m: Uint8Array, t_due: bigint): Uint8Array;
  p2_note_x(o: Uint8Array, psi: Uint8Array, r: Uint8Array): Uint8Array;
  p2_leaf(v: bigint, a: bigint, tag: bigint, rho: Uint8Array, x: Uint8Array, s: Uint8Array): Uint8Array;
  p2_nf_styx(nk: Uint8Array, beta: Uint8Array, rho: Uint8Array, psi: Uint8Array, idx: bigint, g: bigint, era: bigint): Uint8Array;
  p2_nf_claim(l: Uint8Array, rho: Uint8Array, psi: Uint8Array, idx: bigint, g: bigint, era: bigint): Uint8Array;
  p2_node(left: Uint8Array, right: Uint8Array): Uint8Array;
  p2_nodes(pairs: Uint8Array): Uint8Array;
  p2_zeros(): Uint8Array;
  p2_merkle_root(leaf: Uint8Array, idx: number, siblings: Uint8Array): Uint8Array;
}

/** Note hashes on 32-byte digests (4 felts), 96-byte blinds, 64-byte psi and r. */
export class NoteHashes {
  private zerosCache: Uint8Array[] | null = null;
  constructor(readonly w: V2Wasm) {}

  nk(sk: Uint8Array): Uint8Array {
    return this.w.p2_nk(sk);
  }
  /** o = S_258(nk || d || beta) */
  owner(nk: Uint8Array, d: bigint, beta: Uint8Array): Uint8Array {
    return this.w.p2_owner(nk, d, beta);
  }
  /** S_260(pk || o_ref || t_exp): owner of an address-bound claim note (okind 1); pk as 5 felts (40 bytes) */
  claimOwner(pk: Uint8Array, oRef: Uint8Array, tExp: bigint): Uint8Array {
    return this.w.p2_claim_owner(pk, oRef, tExp);
  }
  /** S_265 owner of a monthly envelope (okind 2) */
  envOwner(oS: Uint8Array, oM: Uint8Array, tDue: bigint): Uint8Array {
    return this.w.p2_env_owner(oS, oM, tDue);
  }
  /** X = S_261(o || psi || r) */
  noteX(o: Uint8Array, psi: Uint8Array, r: Uint8Array): Uint8Array {
    return this.w.p2_note_x(o, psi, r);
  }
  /** L = S_262(v || a || tag || rho || X || s) */
  leaf(v: bigint, a: bigint, tag: bigint, rho: Uint8Array, x: Uint8Array, s: Uint8Array): Uint8Array {
    return this.w.p2_leaf(v, a, tag, rho, x, s);
  }
  /** okind 0 nullifier S_263(nk || beta || rho || psi || idx || g || era) */
  /** nf of an address-bound note or a monthly envelope (okind 1 or 2): S_264(L || 0^12 || rho || psi || idx || g || era) */
  nullifierOfLeaf(l: Uint8Array, rho: Uint8Array, psi: Uint8Array, idx: bigint, g: bigint, era: bigint): Uint8Array {
    return this.w.p2_nf_claim(l, rho, psi, idx, g, era);
  }
  nullifier(nk: Uint8Array, beta: Uint8Array, rho: Uint8Array, psi: Uint8Array, idx: bigint, g: bigint, era: bigint): Uint8Array {
    return this.w.p2_nf_styx(nk, beta, rho, psi, idx, g, era);
  }
  node(l: Uint8Array, r: Uint8Array): Uint8Array {
    return this.w.p2_node(l, r);
  }
  /** Empty subtree digests, levels 0..TREE_DEPTH. */
  zeros(): Uint8Array[] {
    if (!this.zerosCache) {
      const z = this.w.p2_zeros();
      const n = z.length / 32;
      this.zerosCache = Array.from({ length: n }, (_, i) => z.slice(32 * i, 32 * i + 32));
    }
    return this.zerosCache;
  }
  merkleRoot(leaf: Uint8Array, idx: number, siblings: Uint8Array[]): Uint8Array {
    if (siblings.length !== TREE_DEPTH) throw new Error('siblings: wrong depth');
    const flat = new Uint8Array(32 * TREE_DEPTH);
    siblings.forEach((s, i) => flat.set(s, 32 * i));
    return this.w.p2_merkle_root(leaf, idx, flat);
  }
}

/**
 * A sparse append-only commitment tree with local witnesses (SD 9 "Sync":
 * local Merkle witnesses, no per-leaf query). Holds the leaves of one tree.
 */
export class LocalTree {
  private levels: Map<number, Uint8Array>[] = [];
  size = 0;
  constructor(private readonly h: NoteHashes) {
    for (let l = 0; l <= TREE_DEPTH; l++) this.levels.push(new Map());
  }
  private get(level: number, i: number): Uint8Array {
    return this.levels[level].get(i) ?? this.h.zeros()[level];
  }
  append(leaf: Uint8Array): number {
    const idx = this.size;
    this.levels[0].set(idx, leaf);
    let i = idx;
    for (let l = 0; l < TREE_DEPTH; l++) {
      const p = i >> 1;
      const left = this.get(l, 2 * p);
      const right = this.get(l, 2 * p + 1);
      this.levels[l + 1].set(p, this.h.node(left, right));
      i = p;
    }
    this.size += 1;
    return idx;
  }
  root(): Uint8Array {
    return this.get(TREE_DEPTH, 0);
  }
  /** Read the tree after its first count appends, even if more leaves arrive later. */
  prefix(count: number): Pick<LocalTree, 'root' | 'siblings'> {
    if (!Number.isSafeInteger(count) || count < 0 || count > this.size) throw new RangeError('invalid Merkle prefix');
    const node = (level: number, index: number): Uint8Array => {
      // Complete subtrees never change. Only the subtree crossing the cutoff needs hashing.
      const width = 2 ** level;
      const start = index * width;
      if (start >= count) return this.h.zeros()[level];
      if (count === this.size || start + width <= count) return this.get(level, index);
      return this.h.node(node(level - 1, index * 2), node(level - 1, index * 2 + 1));
    };
    return {
      root: () => node(TREE_DEPTH, 0).slice(),
      siblings: idx => {
        const path: Uint8Array[] = [];
        for (let level = 0; level < TREE_DEPTH; level++) path.push(node(level, (idx >> level) ^ 1).slice());
        return path;
      },
    };
  }
  siblings(idx: number): Uint8Array[] {
    const out: Uint8Array[] = [];
    let i = idx;
    for (let l = 0; l < TREE_DEPTH; l++) {
      out.push(this.get(l, i ^ 1));
      i >>= 1;
    }
    return out;
  }
  leafAt(idx: number): Uint8Array | undefined {
    return this.levels[0].get(idx);
  }
}
