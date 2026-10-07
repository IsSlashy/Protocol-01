import { describe, expect, it } from 'vitest';
import kat from './fixtures/p2-note-kat.json';
import { envOwner, leafOf, nfClaim, nkOf, noteX, ownerDigest, type D4 } from './p2';

const b = (s: string): bigint => BigInt(s);
const d4 = (a: string[]): D4 => a.map(b) as unknown as D4;
const arr = (a: string[]): bigint[] => a.map(b);

describe('Poseidon2 TS twin against p01-vjs native.rs KATs', () => {
  for (const c of kat.cases) {
    it(`case ${c.case}`, () => {
      const nk = nkOf(d4(c.sk));
      expect(nk).toEqual(d4(c.nk));
      const owner = ownerDigest(nk, b(c.d), arr(c.beta));
      expect(owner).toEqual(d4(c.owner));
      const env = envOwner(owner, arr(c.pk_m), b(c.t_due));
      expect(env).toEqual(d4(c.env_owner));
      const x = noteX(env, arr(c.psi), arr(c.r));
      expect(x).toEqual(d4(c.x));
      const leaf = leafOf(b(c.v), b(c.a), 4n, d4(c.rho), x, arr(c.r));
      expect(leaf).toEqual(d4(c.leaf));
      expect(nfClaim(leaf, d4(c.rho), arr(c.psi), b(c.idx), b(c.g), b(c.era))).toEqual(d4(c.nf_claim));
    });
  }
  it('positive control: a wrong domain misses the KAT', () => {
    const c = kat.cases[0];
    const nk = nkOf(d4(c.sk));
    const owner = ownerDigest(nk, b(c.d) + 1n, arr(c.beta));
    expect(owner).not.toEqual(d4(c.owner));
  });
});
