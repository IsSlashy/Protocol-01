import { PublicKey, type Connection } from '@solana/web3.js';
import { expect, it, vi } from 'vitest';
import { pdas, ZK_SHIELDED } from '../src/chain/ix';
import { connectionPoolChain } from '../src/chain/poolChain';
import { POOL_AUTHORITIES } from '../src/chain/poolAuthority';

it('checks the finalized config pointer in the same bank as the checkpoint and accumulator', async () => {
  const key = (n: number) => new PublicKey(Buffer.alloc(32, n));
  const config = (table: PublicKey) => {
    const b = Buffer.alloc(920);
    b.write('P1V2CFG');
    // S1/N1: the devnet era 0 authority, which params() requires of this config
    b.set(new PublicKey(POOL_AUTHORITIES.devnet!.authority).toBytes(), 16);
    b.set(table.toBytes(), 792);
    return { data: b, owner: ZK_SHIELDED };
  };
  const table = { data: Buffer.alloc(96), owner: ZK_SHIELDED };
  table.data.writeBigUInt64LE(1n, 16);
  table.data.writeBigUInt64LE(77n, 40);
  table.data.writeBigUInt64LE(1n, 56);
  const acc = { data: Buffer.alloc(56), owner: ZK_SHIELDED };
  acc.data.writeBigUInt64LE(3n, 48);
  const getAccountInfo = vi.fn(async () => config(key(1)));
  const getMultipleAccountsInfo = vi.fn(async (keys: PublicKey[], commitment: string) => {
    expect(commitment).toBe('finalized');
    expect(keys[0]).toEqual(pdas.config(0n));
    expect(keys[2]).toEqual(pdas.acc(0n));
    return [config(key(2)), keys[1].equals(key(2)) ? table : null, acc];
  });
  const chain = connectionPoolChain({ getAccountInfo, getMultipleAccountsInfo } as unknown as Connection, 0n);
  await chain.params();
  expect(await chain.finalizedState!(1n)).toMatchObject({ row: { slot: 77n }, accumulator: { index: 3n } });
  expect(getMultipleAccountsInfo).toHaveBeenCalledTimes(2);
  expect(await chain.finalizedState!(2n)).toMatchObject({ row: null });
  expect(getMultipleAccountsInfo).toHaveBeenCalledTimes(3);
  expect(getAccountInfo).toHaveBeenCalledTimes(1);
  table.owner = PublicKey.default;
  await expect(chain.finalizedState!(1n)).rejects.toThrow('finalized checkpoint table');
});
