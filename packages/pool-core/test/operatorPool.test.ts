import { describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import { createOperatorPool } from '../src/relayer/operatorPool.js';

describe('WP10c operator buffer pool: a fixed set, one FIFO queue, positions', () => {
  it('hands each buffer to one job at a time, queues the rest in order and reports their positions', async () => {
    const [b1, b2] = [Keypair.generate().publicKey, Keypair.generate().publicKey];
    const pool = createOperatorPool([b1, b2]);
    const l1 = await pool.acquire('j1');
    const l2 = await pool.acquire('j2');
    expect(new Set([l1.buffer.toBase58(), l2.buffer.toBase58()])).toEqual(new Set([b1.toBase58(), b2.toBase58()]));
    const got: string[] = [];
    const p3 = pool.acquire('j3').then((l) => { got.push('j3'); return l; });
    const p4 = pool.acquire('j4').then((l) => { got.push('j4'); return l; });
    await Promise.resolve();
    expect([pool.position('j1'), pool.position('j3'), pool.position('j4'), pool.position('nope')]).toEqual([0, 1, 2, null]);
    expect([pool.busy(), pool.waiting()]).toEqual([2, 2]);
    l2.release(); l2.release(); // a second release is a no-op
    const l3 = await p3;
    expect(l3.buffer.toBase58()).toBe(l2.buffer.toBase58());
    expect(pool.position('j4')).toBe(1);
    l1.release();
    const l4 = await p4;
    expect(got).toEqual(['j3', 'j4']);
    expect(l4.buffer.toBase58()).toBe(l1.buffer.toBase58());
    l3.release(); l4.release();
    expect([pool.busy(), pool.waiting()]).toEqual([0, 0]);
  });

  it('a waiting job that aborts leaves the queue and never takes a buffer', async () => {
    const pool = createOperatorPool([Keypair.generate().publicKey]);
    const l1 = await pool.acquire('a');
    const ac = new AbortController();
    const pb = pool.acquire('b', ac.signal);
    const pc = pool.acquire('c');
    ac.abort();
    await expect(pb).rejects.toThrow(/aborted/);
    expect(pool.position('c')).toBe(1);
    l1.release();
    expect((await pc).buffer.toBase58()).toBe(l1.buffer.toBase58());
  });
});
