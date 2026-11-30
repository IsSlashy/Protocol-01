/**
 * S1/N1 (2026-11-30): the client refuses a pool whose config names another authority than the one its network
 * expects (chain/poolAuthority.ts), and vpInitEra names the ProgramData account the program checks for era 0.
 */
import { Keypair, PublicKey, type Connection } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { launchParams, LOADER_V3, programDataAddress, vpInitEra } from '../src/chain/admin';
import { pdas, ZK_SHIELDED } from '../src/chain/ix';
import { assertPoolAuthority, configAuthority, expectedPoolAuthority, POOL_AUTHORITIES, PoolAuthorityError } from '../src/chain/poolAuthority';
import { connectionPoolChain } from '../src/chain/poolChain';
import { u64le } from '../src/felt';

const DEVNET = POOL_AUTHORITIES.devnet!;
const devnetAuthority = new PublicKey(DEVNET.authority);
const config = (authority: PublicKey, params = launchParams({ fixedEnvelopes: true })) => {
  const b = Buffer.alloc(920);
  b.write('P1V2CFG');
  b.set(authority.toBytes(), 16);
  params.forEach((v, i) => b.set(u64le(v), 48 + 8 * i));
  return b;
};
const chainOver = (account: { data: Buffer; owner: PublicKey } | null, era = 0n, o: { authority?: PublicKey } = {}) =>
  connectionPoolChain({ getAccountInfo: async () => account } as unknown as Connection, era, o);

describe('the expected config authority, per network', () => {
  it('keys the devnet entry by the era 0 config of the program this build names', () => {
    expect(pdas.config(0n).toBase58()).toBe(DEVNET.config);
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
    const other = Keypair.generate().publicKey;
    expect(() => assertPoolAuthority(pdas.config(1n), config(other), other)).not.toThrow();
  });
});

describe('the pool profile read refuses a pool under another authority', () => {
  it('reads the profile of the devnet pool under its authority', async () => {
    const p = await chainOver({ data: config(devnetAuthority), owner: ZK_SHIELDED }).params();
    expect(p.era).toBe(0n);
    expect(p.claimsOn).toBe(true);
  });

  it('refuses another authority, a config the program does not own, and a missing config', async () => {
    await expect(chainOver({ data: config(Keypair.generate().publicKey), owner: ZK_SHIELDED }).params()).rejects.toThrow(PoolAuthorityError);
    await expect(chainOver({ data: config(devnetAuthority), owner: PublicKey.default }).params()).rejects.toThrow('not owned by the pool program');
    await expect(chainOver(null).params()).rejects.toThrow('v2 config missing');
  });

  it('refuses every era with no table entry, unless the caller names the authority', async () => {
    await expect(chainOver({ data: config(devnetAuthority), owner: ZK_SHIELDED }, 1n).params()).rejects.toThrow(PoolAuthorityError);
    const own = Keypair.generate().publicKey;
    await expect(chainOver({ data: config(own), owner: ZK_SHIELDED }, 1n, { authority: own }).params()).resolves.toMatchObject({ era: 0n });
    await expect(chainOver({ data: config(devnetAuthority), owner: ZK_SHIELDED }, 0n, { authority: own }).params()).rejects.toThrow(PoolAuthorityError);
  });
});

describe('vpInitEra names what the program checks', () => {
  const q = Keypair.generate().publicKey;
  const c = Keypair.generate().publicKey;
  const P = launchParams({ E: 750n });
  it('era 0: the ProgramData account, the loader PDA of the program id, read only', () => {
    const pd = PublicKey.findProgramAddressSync([ZK_SHIELDED.toBytes()], new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111'))[0];
    expect(LOADER_V3.toBase58()).toBe('BPFLoaderUpgradeab1e11111111111111111111111');
    expect(programDataAddress().equals(pd)).toBe(true);
    const ix = vpInitEra(devnetAuthority, 0n, P, new Uint8Array(32), 64, q, c);
    expect(ix.keys).toHaveLength(9);
    expect(ix.keys[8]).toEqual({ pubkey: pd, isSigner: false, isWritable: false });
  });
  it('a later era: the previous era config, writable; each form refuses the other', () => {
    const ix = vpInitEra(devnetAuthority, 1n, P, new Uint8Array(32), 64, q, c, pdas.config(0n));
    expect(ix.keys[8]).toEqual({ pubkey: pdas.config(0n), isSigner: false, isWritable: true });
    expect(() => vpInitEra(devnetAuthority, 1n, P, new Uint8Array(32), 64, q, c)).toThrow();
    expect(() => vpInitEra(devnetAuthority, 0n, P, new Uint8Array(32), 64, q, c, pdas.config(0n))).toThrow();
  });
});
