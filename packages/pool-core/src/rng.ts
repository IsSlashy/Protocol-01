/**
 * The platform CSPRNG (crypto.getRandomValues), the only source of note
 * secrets in everlasting mode. Never logged, never persisted except through the
 * vault and the backups.
 */
import { P, readU64le } from './felt.js';

export interface Csprng {
  fill(out: Uint8Array): void;
}

export const platformCsprng: Csprng = {
  fill(out: Uint8Array) {
    // getRandomValues takes at most 65,536 bytes per call
    for (let o = 0; o < out.length; o += 65_536) {
      globalThis.crypto.getRandomValues(out.subarray(o, Math.min(out.length, o + 65_536)));
    }
  },
};

export function randomBytes(rng: Csprng, n: number): Uint8Array {
  const out = new Uint8Array(n);
  rng.fill(out);
  return out;
}

/** n fresh felts, each 8-byte limb redrawn until it is below p. */
export function randomFelts(rng: Csprng, n: number): bigint[] {
  const out: bigint[] = [];
  const b = new Uint8Array(8);
  while (out.length < n) {
    rng.fill(b);
    const x = readU64le(b);
    if (x < P) out.push(x);
  }
  return out;
}

/** n bytes made of canonical limbs (request secrets: psi and r sliced directly). */
export function randomCanonicalLimbs(rng: Csprng, limbs: number): Uint8Array {
  const out = new Uint8Array(8 * limbs);
  const b = new Uint8Array(8);
  for (let i = 0; i < limbs; i++) {
    do rng.fill(b);
    while (readU64le(b) >= P);
    out.set(b, 8 * i);
  }
  return out;
}
