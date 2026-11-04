/**
 * speed2-2026-10-15 item 2 (founder pick): the worker's reads before tx A, in parallel, with the same fail-closed
 * rules. An operator-buffer flow of a runner that knows its era reads its reservations, its lease and its precheck while
 * the pool accounts are read (they waited for them), and the slot with the reservations (they followed it). Every read
 * must succeed and the precheck pass before tx A; pool accounts of another era refuse the flow before any transaction.
 */
import { describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import { createChainRunner, type RpcLike } from '../src/relayer/runner.js';
import { createOperatorPool } from '../src/relayer/operatorPool.js';
import { NfModel } from '../src/chain/nft.js';
import { pdas } from '../src/chain/ix.js';
import { PROOF_BYTES_V61, RECORD_BYTES } from '../src/constants.js';
import { platformCsprng, randomBytes, randomCanonicalLimbs } from '../src/rng.js';
import type { Submission } from '../src/relayer/submission.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function sub(): Submission {
  const statement = randomCanonicalLimbs(platformCsprng, 40);
  statement.fill(0, 21 * 8, 22 * 8);
  statement.fill(0, 28 * 8, 33 * 8);
  return { mode: 'immediate', kind: 'real', statement, proof: randomBytes(platformCsprng, PROOF_BYTES_V61), records: [new Uint8Array(RECORD_BYTES), new Uint8Array(RECORD_BYTES)], recipient: new Uint8Array(32) };
}

function world(o: { era?: bigint; paEra?: bigint; paFails?: boolean; paMs?: number; slotMs?: number } = {}) {
  const ev: string[] = [];
  const signer = Keypair.generate();
  const buf = Keypair.generate().publicKey;
  const lease = new Uint8Array(104);
  lease.set(new TextEncoder().encode('P1V2LSE'), 0);
  new DataView(lease.buffer).setBigUint64(72, 5n, true);
  let leased = false;
  let n = 0;
  const rpc: RpcLike = {
    name: 'a',
    latestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1_000 }),
    sendRaw: async () => { ev.push('send'); return `a-${n++}`; },
    confirmed: async () => {},
  };
  const r = createChainRunner({
    rpcs: [rpc], signer, bufferRentLamports: 1_228_000_000, digest: () => new Uint8Array(32), rowOf: async () => 3n,
    nfModel: async () => new NfModel(),
    pa: async () => {
      ev.push('pa start');
      await sleep(o.paMs ?? 40);
      ev.push('pa end');
      if (o.paFails) throw new Error('429 Too Many Requests');
      return { era: o.paEra ?? 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 };
    },
    operatorPool: createOperatorPool([buf]),
    account: async (k) => {
      if (k.equals(pdas.lease(buf))) { ev.push('read lease'); const d = lease.slice(); d.set(signer.publicKey.toBytes(), 40); d[96] = leased ? 1 : 0; if (leased) new DataView(d.buffer).setBigUint64(72, 6n, true); return d; }
      ev.push('read reservation start');
      await sleep(5);
      ev.push('read reservation end');
      return null;
    },
    slot: async () => { ev.push('read slot start'); await sleep(o.slotMs ?? 5); ev.push('read slot end'); return 100n; },
    precheck: async () => { ev.push('precheck start'); await sleep(10); ev.push('precheck end'); return null; },
    onSend: () => { if (ev.filter((e) => e === 'send').length === 0) leased = true; },
    rebroadcastMs: 0,
    ...(o.era !== undefined ? { era: o.era } : {}),
  });
  return { r, ev };
}

describe('the reads before tx A of an operator-buffer flow (speed2 item 2)', () => {
  it('with the era known, the precheck, the lease and the reservations are read while the pool accounts are; tx A after all of them', async () => {
    const { r, ev } = world({ era: 0n });
    await r.runFlow(sub(), { openNextTree: false, endpoints: [] });
    const paEnd = ev.indexOf('pa end');
    expect(ev.indexOf('precheck start')).toBeLessThan(paEnd);
    expect(ev.indexOf('read lease')).toBeLessThan(paEnd);
    expect(ev.indexOf('read reservation start')).toBeLessThan(paEnd);
    const send = ev.indexOf('send');
    for (const e of ['pa end', 'precheck end', 'read reservation end', 'read slot end', 'read lease']) expect(ev.indexOf(e)).toBeLessThan(send);
  });

  it('the slot is read with the two reservations, not before them', async () => {
    const { r, ev } = world({ era: 0n, slotMs: 30 });
    await r.runFlow(sub(), { openNextTree: false, endpoints: [] });
    expect(ev.indexOf('read reservation start')).toBeLessThan(ev.indexOf('read slot end'));
  });

  it('pool accounts of another era than the runner\'s: refused before any transaction, the buffer given back', async () => {
    const { r, ev } = world({ era: 0n, paEra: 1n });
    await expect(r.runFlow(sub(), { openNextTree: false, endpoints: [] })).rejects.toThrow(/precheck: era/);
    expect(ev).not.toContain('send');
    const second = r.runFlow(sub(), { openNextTree: false, endpoints: [] }).then(() => 'ran', (e: Error) => e.message);
    expect(await Promise.race([second, sleep(2_000).then(() => 'stuck waiting for the buffer')])).toMatch(/precheck: era/);
  });

  it('a pool accounts read that fails: no transaction, the buffer given back (fail closed, as before)', async () => {
    const { r, ev } = world({ era: 0n, paFails: true });
    await expect(r.runFlow(sub(), { openNextTree: false, endpoints: [] })).rejects.toThrow(/429/);
    expect(ev).not.toContain('send');
    const second = r.runFlow(sub(), { openNextTree: false, endpoints: [] }).then(() => 'ran', (e: Error) => e.message);
    expect(await Promise.race([second, sleep(2_000).then(() => 'stuck waiting for the buffer')])).toMatch(/429/);
  });

  it('without the era, the reservations still wait for the pool accounts (their era), and the flow lands', async () => {
    const { r, ev } = world();
    await r.runFlow(sub(), { openNextTree: false, endpoints: [] });
    expect(ev.indexOf('read reservation start')).toBeGreaterThan(ev.indexOf('pa end'));
    expect(ev).toContain('send');
  });
});
