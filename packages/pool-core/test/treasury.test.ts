/** The treasury share of F (founder 2026-10-04 point 19): the VJS names TREASURY_AUTHORITY last only when the config's share is not 0. */
import { describe, expect, it } from 'vitest';
import { Keypair, PublicKey } from '@solana/web3.js';
import { aggregateOf, TREASURY_AUTHORITY, vpVjs, type PoolAccounts } from '../src/chain/ix.js';

describe('vp_vjs accounts and the treasury share', () => {
  const k = () => Keypair.generate().publicKey;
  const nft = k();
  const base: PoolAccounts = { era: 0n, queue: k(), cptable: k(), nfTree: () => nft, currentTree: 0 };
  const sub = k(); const buffer = k();
  const keys = (pa: PoolAccounts) => vpVjs({ submitter: sub, pa, g: 0, recipient: sub, buffer, rentTo: sub, aggregate: aggregateOf(buffer) })[1].keys.map((m) => m.pubkey.toBase58());
  it('share 0 (launch) or absent: the account list is unchanged, no treasury', () => {
    expect(keys(base)).toEqual(keys({ ...base, treasuryShare: 0n }));
    expect(keys(base)).not.toContain(TREASURY_AUTHORITY.toBase58());
  });
  it('share above 0: TREASURY_AUTHORITY 9MXYTFcs... is the last account, writable', () => {
    const ks = vpVjs({ submitter: sub, pa: { ...base, treasuryShare: 100_000n }, g: 0, recipient: sub, buffer, rentTo: sub, aggregate: aggregateOf(buffer) })[1].keys;
    expect(ks.length).toBe(keys(base).length + 1);
    expect(ks.at(-1)!.pubkey.equals(new PublicKey('9MXYTFcskcyU5G7WGvhBwaNA5jeyg9aM95qjZPNLnLYb'))).toBe(true);
    expect(ks.at(-1)!.isWritable).toBe(true);
  });
});

describe('readPoolAccounts reads the treasury share at config offset 888 (zk_shielded C_TSHARE)', () => {
  it('a 904-byte config with a share: the share; 0 when the share is 0', async () => {
    const { readPoolAccounts } = await import('../src/relayer/chainView.js');
    const cfg = (share: bigint) => {
      const b = new Uint8Array(904);
      b.set(new TextEncoder().encode('P1V2CFG'), 0);
      new DataView(b.buffer).setBigUint64(888, share, true);
      new DataView(b.buffer).setBigUint64(896, 7n, true); // the pending share is not the active one
      return b;
    };
    const conn = (share: bigint) => ({ getAccountInfo: async (k: PublicKey) => (k.equals(PublicKey.default) ? null : { data: Buffer.from(cfg(share)) }) });
    const pa = await readPoolAccounts(conn(123_456n) as never, 0n);
    expect(pa.treasuryShare).toBe(123_456n);
    expect((await readPoolAccounts(conn(0n) as never, 0n)).treasuryShare).toBe(0n);
  });
});
