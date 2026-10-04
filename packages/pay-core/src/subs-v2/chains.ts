// Control messages (SPEC-DELTA-SUBSCRIPTIONS 1.8): two SHA-256 hash chains held by the wallet,
// each message committed (commit link) before it is revealed (reveal link).
import { bytesToHex, concat, eqBytes, sha256, u32le, utf8ToBytes } from './codec';

export type Action = 'pause' | 'resume' | 'stop' | 'resubscribe' | 'restart' | 'rotate_key' | 'rotate_api' | 'new_chain';
const ACTION_CODE: Record<Action, number> = {
  pause: 1, resume: 2, stop: 3, resubscribe: 4, restart: 5, rotate_key: 6, rotate_api: 7, new_chain: 8,
};

export function msgCommitment(sid: Uint8Array, gc: number, k: number, action: Action, params: Uint8Array, d: Uint8Array): Uint8Array {
  return sha256(concat(utf8ToBytes('P01/v2/ctl-msg'), sid, u32le(gc), u32le(k), new Uint8Array([ACTION_CODE[action]]), params, d));
}

/** the wallet's two chains of one generation: c_j, d_j for j = 0..N */
export class WalletChains {
  private readonly c: Uint8Array[] = [];
  private readonly d: Uint8Array[] = [];
  constructor(sc: Uint8Array, readonly gc: number, readonly N = 4096) {
    this.c.push(sha256(concat(utf8ToBytes('P01/v2/ctl-commit'), sc)));
    this.d.push(sha256(concat(utf8ToBytes('P01/v2/ctl-reveal'), sc)));
    for (let j = 1; j <= N; j++) {
      this.c.push(sha256(this.c[j - 1]));
      this.d.push(sha256(this.d[j - 1]));
    }
  }
  heads(): { hc: Uint8Array; hd: Uint8Array } {
    return { hc: this.c[this.N], hd: this.d[this.N] };
  }
  /** the links of position k (k >= 1): c_(N-k), d_(N-k) */
  links(k: number): { c: Uint8Array; d: Uint8Array } {
    if (k < 1 || k > this.N) throw new Error('chains: position out of range');
    return { c: this.c[this.N - k], d: this.d[this.N - k] };
  }
  /** position from a server head (restore): at most N hashes per chain */
  positionOf(hc: Uint8Array): number | null {
    for (let k = 0; k <= this.N; k++) if (eqBytes(this.c[this.N - k], hc)) return k;
    return null;
  }
}

export type CommitResult = { kind: 'accepted' | 'resend'; C: Uint8Array } | { kind: 'refused' };
export type RevealResult = 'applied' | 'repeat' | 'refused';

/** the server's side of the chains of one subscription */
export class ServerChains {
  consumed = 0;
  private keptC: Uint8Array | null = null;
  private lastReveal: string | null = null;
  constructor(public hc: Uint8Array, public hd: Uint8Array, public gc: number) {}

  get open(): number {
    return this.consumed + 1;
  }

  commit(k: number, C: Uint8Array, link: Uint8Array): CommitResult {
    if (k === this.open && this.keptC === null && eqBytes(sha256(link), this.hc)) {
      this.hc = link;
      this.keptC = C;
      return { kind: 'accepted', C };
    }
    if (k === this.open && this.keptC !== null && eqBytes(link, this.hc)) return { kind: 'resend', C: this.keptC };
    return { kind: 'refused' };
  }

  /** a reveal: applies when the recomputed commitment matches the one kept for the position */
  reveal(sid: Uint8Array, k: number, action: Action, params: Uint8Array, link: Uint8Array): RevealResult {
    const id = bytesToHex(concat(u32le(k), new Uint8Array([ACTION_CODE[action]]), params, link));
    if (k === this.consumed && eqBytes(link, this.hd) && this.lastReveal === id) return 'repeat';
    if (k !== this.open || this.keptC === null || !eqBytes(sha256(link), this.hd)) return 'refused';
    if (!eqBytes(msgCommitment(sid, this.gc, k, action, params, link), this.keptC)) return 'refused';
    this.hd = link;
    this.consumed = k;
    this.keptC = null;
    this.lastReveal = id;
    return 'applied';
  }

  /** skip: closes position k without applying anything (the kept commitment is not the wallet's) */
  skip(k: number, link: Uint8Array): boolean {
    if (k !== this.open || this.keptC === null || !eqBytes(sha256(link), this.hd)) return false;
    this.hd = link;
    this.consumed = k;
    this.keptC = null;
    this.lastReveal = null;
    return true;
  }

  installNewChain(hc: Uint8Array, hd: Uint8Array, gc: number): void {
    this.hc = hc;
    this.hd = hd;
    this.gc = gc;
    this.consumed = 0;
    this.keptC = null;
    this.lastReveal = null;
  }
}
