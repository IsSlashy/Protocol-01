/**
 * S1/N1 (2026-11-30, program lane 5f984985): the envelope wallet refuses a pool whose config the pool program does not
 * own, or whose config names another authority (C_AUTH) than the one its network expects (chain/poolAuthority.ts).
 * PayV2Live turns a throwing params() into the "envelope-profile" block, so such a pool is never used. Ported from the
 * program lane's packages/pool-core/test/poolAuthority.test.ts (the vpInitEra cases stay with the program lane).
 * Fails on master 472113ff, where params() reads any config at the PDA.
 */
import { Keypair, PublicKey, type Connection } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { F } from '../src/constants';
import { ENVELOPE_FUNDING_DOORS, ENVELOPE_NOTE_CAP, isFixedEnvelopePool } from '../src/fixedEnvelope';
import { pdas, ZK_SHIELDED } from '../src/chain/ix';
import { assertPoolAuthority, configAuthority, expectedPoolAuthority, POOL_AUTHORITIES, PoolAuthorityError } from '../src/chain/poolAuthority';
import { connectionPoolChain } from '../src/chain/poolChain';
import { u64le } from '../../src/felt';

const DEVNET = POOL_AUTHORITIES.devnet!;
const devnetAuthority = new PublicKey(DEVNET.authority);

/** an era 0 envelope config account (P1V2CFG, C_AUTH at 16, the parameters from 48) under `authority` */
function config(authority: PublicKey): Buffer {
  const P = new Array<bigint>(32).fill(0n);
  P[1] = F; P[2] = ENVELOPE_NOTE_CAP; P[11] = 750n; P[12] = 2_250n; P[20] = 1n; P[21] = BigInt(ENVELOPE_FUNDING_DOORS.length);
  ENVELOPE_FUNDING_DOORS.forEach((d, k) => { P[22 + k] = d; });
  const b = Buffer.alloc(920);
  b.write('P1V2CFG');
  b.set(authority.toBytes(), 16);
  P.forEach((v, i) => b.set(u64le(v), 48 + 8 * i));
  return b;
}
const chainOver = (account: { data: Buffer; owner: PublicKey } | null, era = 0n, o: { authority?: PublicKey } = {}) =>
  connectionPoolChain({ getAccountInfo: async () => account } as unknown as Connection, era, o);

describe('the expected config authority, per network (envelope runtime)', () => {
  it('keys the devnet entry by the era 0 config of the envelope program this build names', () => {
    expect(ZK_SHIELDED.toBase58()).toBe('5oHDafYpAwjBszmUompHeZSh3BEXJfLdSxu9M2kfQcUR');
    expect(pdas.config(0n).toBase58()).toBe(DEVNET.config);
    expect(DEVNET.config).toBe('2yA5BvjDvAotYxG2MtbhNW19GwgktGyBLBztHpyCtux5');
    expect(expectedPoolAuthority(pdas.config(0n))?.toBase58()).toBe('DjyviMito5tZXqeV66JwioBm8SdHjqdabhCyLcLQuk2d');
  });

  it('fails closed: mainnet unset, another era or another config has no expected authority', () => {
    expect(POOL_AUTHORITIES.mainnet).toBeNull();
    expect(expectedPoolAuthority(pdas.config(1n))).toBeNull();
    expect(expectedPoolAuthority(Keypair.generate().publicKey)).toBeNull();
    expect(() => assertPoolAuthority(pdas.config(1n), config(devnetAuthority))).toThrow(PoolAuthorityError);
    expect(() => assertPoolAuthority(pdas.config(0n), config(devnetAuthority), null)).toThrow(PoolAuthorityError);
  });

  it('accepts only the authority it expects, read from C_AUTH', () => {
    expect(configAuthority(config(devnetAuthority)).equals(devnetAuthority)).toBe(true);
    expect(() => assertPoolAuthority(pdas.config(0n), config(devnetAuthority))).not.toThrow();
    expect(() => assertPoolAuthority(pdas.config(0n), config(Keypair.generate().publicKey))).toThrow(PoolAuthorityError);
    expect(() => assertPoolAuthority(pdas.config(0n), config(devnetAuthority).subarray(0, 47))).toThrow(PoolAuthorityError);
    expect(() => assertPoolAuthority(pdas.config(0n), config(devnetAuthority).subarray(0, 48))).not.toThrow();
    // one byte off anywhere in C_AUTH is another authority
    for (const at of [16, 47]) {
      const b = config(devnetAuthority);
      b[at] ^= 1;
      expect(() => assertPoolAuthority(pdas.config(0n), b)).toThrow(PoolAuthorityError);
    }
    const other = Keypair.generate().publicKey;
    expect(() => assertPoolAuthority(pdas.config(1n), config(other), other)).not.toThrow();
    // a config cut one byte short is refused even when the 31 bytes it has would read as the expected key (a key whose
    // first byte is zero: a 31-byte read pads it back)
    const zeroLed = new PublicKey(Uint8Array.from({ length: 32 }, (_, k) => (k === 0 ? 0 : k)));
    const short = Buffer.concat([config(zeroLed).subarray(0, 16), Buffer.from(zeroLed.toBytes().subarray(1))]);
    expect(short).toHaveLength(47);
    expect(() => assertPoolAuthority(pdas.config(1n), short, zeroLed)).toThrow(PoolAuthorityError);
  });
});

describe('the envelope profile read refuses a pool under another authority', () => {
  it('reads the profile of the devnet pool under its authority (an envelope pool)', async () => {
    const p = await chainOver({ data: config(devnetAuthority), owner: ZK_SHIELDED }).params();
    expect(p.era).toBe(0n);
    expect(p.claimsOn).toBe(true);
    expect(isFixedEnvelopePool(p)).toBe(true);
  });

  it('refuses another authority, a config the program does not own, and a missing config', async () => {
    await expect(chainOver({ data: config(Keypair.generate().publicKey), owner: ZK_SHIELDED }).params()).rejects.toThrow(PoolAuthorityError);
    await expect(chainOver({ data: config(devnetAuthority), owner: PublicKey.default }).params()).rejects.toThrow('not owned by the pool program');
    // the classic program's id as owner is refused too
    await expect(chainOver({ data: config(devnetAuthority), owner: Keypair.generate().publicKey }).params()).rejects.toThrow('not owned by the pool program');
    await expect(chainOver(null).params()).rejects.toThrow('v2 config missing');
  });

  it('refuses every era with no table entry, unless the caller names the authority', async () => {
    await expect(chainOver({ data: config(devnetAuthority), owner: ZK_SHIELDED }, 1n).params()).rejects.toThrow(PoolAuthorityError);
    const own = Keypair.generate().publicKey;
    await expect(chainOver({ data: config(own), owner: ZK_SHIELDED }, 1n, { authority: own }).params()).resolves.toMatchObject({ era: 0n });
    await expect(chainOver({ data: config(devnetAuthority), owner: ZK_SHIELDED }, 0n, { authority: own }).params()).rejects.toThrow(PoolAuthorityError);
  });
});
