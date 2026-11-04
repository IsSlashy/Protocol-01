/**
 * perf-2026-10-10 (lane SPEED): the worker's reads before tx A overlap instead of following one another, with the same
 * results and the same order of decisions: the open-epoch tail in pages of 100 and 8 transaction reads at a time, the
 * pool accounts' two tree states at once, the reservation and lease reads during the precheck (nothing sent before it
 * passes), the stop-loss chain worth started with the balance read.
 */
import { describe, expect, it } from 'vitest';
import { Keypair, PublicKey } from '@solana/web3.js';
import { readVjsTail, TAIL_PAGE, TAIL_READS } from '../src/relayer/service.js';
import { readPoolAccounts } from '../src/relayer/chainView.js';
import { createChainRunner, type RpcLike } from '../src/relayer/runner.js';
import { createOperatorPool } from '../src/relayer/operatorPool.js';
import { NfModel } from '../src/chain/nft.js';
import { pdas } from '../src/chain/ix.js';
import { PROOF_BYTES_V61, RECORD_BYTES } from '../src/constants.js';
import { platformCsprng, randomBytes, randomCanonicalLimbs } from '../src/rng.js';
import type { Submission } from '../src/relayer/submission.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('the open-epoch tail read (readVjsTail)', () => {
  function chain(n: number, lo: number, o: { lateOnce?: string } = {}) {
    // newest first, like getSignaturesForAddress: n signatures in the open epoch, then 300 older ones
    const all = [...Array.from({ length: n }, (_, i) => ({ signature: `s${i}`, slot: lo + n - i, err: null })), ...Array.from({ length: 300 }, (_, i) => ({ signature: `o${i}`, slot: lo - 1 - i, err: null }))];
    const calls = { pages: [] as number[], inFlight: 0, maxInFlight: 0, reads: new Map<string, number>() };
    const conn = {
      async getSignaturesForAddress(_a: PublicKey, opts: { before?: string; limit?: number }) {
        calls.pages.push(opts.limit!);
        const from = opts.before ? all.findIndex((x) => x.signature === opts.before) + 1 : 0;
        return all.slice(from, from + opts.limit!);
      },
      // fix-2026-10-11 D2: the tail reads transactions through the connection's raw JSON-RPC (every version)
      async getTransaction(sig: string) {
        calls.inFlight++; calls.maxInFlight = Math.max(calls.maxInFlight, calls.inFlight);
        calls.reads.set(sig, (calls.reads.get(sig) ?? 0) + 1);
        await sleep(2);
        calls.inFlight--;
        if (sig === o.lateOnce && calls.reads.get(sig) === 1) return null; // not served yet: asked again
        return { slot: all.find((x) => x.signature === sig)!.slot, meta: { err: null, logMessages: [] } };
      },
      async _rpcRequest(method: string, params: unknown[]): Promise<{ result?: unknown; error?: { code: number; message: string } }> {
        expect(method).toBe('getTransaction');
        try { return { result: await this.getTransaction(String(params[0])) }; } catch (e) { return { error: { code: -32015, message: (e as Error).message } }; }
      },
    };
    return { conn, calls };
  }

  it('reads every signature of the open epoch in pages of 100 and stops at the first page that reaches older slots', async () => {
    const { conn, calls } = chain(250, 1_000);
    const cache = new Map<string, { slot: number; vjs: never[] }>();
    await readVjsTail(conn as never, 1_000, cache);
    expect(TAIL_PAGE).toBe(100);
    expect(calls.pages).toEqual([100, 100, 100]);
    expect(cache.size).toBe(250);
    expect([...calls.reads.keys()].every((s) => s.startsWith('s'))).toBe(true);
  });

  it('reads the new transactions 8 at a time, asks again for one not served yet, and keeps what it read', async () => {
    const { conn, calls } = chain(40, 1_000, { lateOnce: 's7' });
    const cache = new Map<string, { slot: number; vjs: never[] }>();
    await readVjsTail(conn as never, 1_000, cache);
    expect(TAIL_READS).toBe(8);
    expect(calls.maxInFlight).toBe(8);
    expect(calls.reads.get('s7')).toBe(2);
    expect(cache.size).toBe(40);
    calls.reads.clear();
    await readVjsTail(conn as never, 1_000, cache);
    expect(calls.reads.size).toBe(0); // nothing read twice
    await readVjsTail(conn as never, 1_000 + 30, cache);
    expect(cache.size).toBe(11); // entries older than lo are dropped
  });

  it('verify: one transaction read that fails fails the whole read (no partial nullifier model); fix-2026-10-11 D2: the rest of its batch is read and kept', async () => {
    const { conn, calls } = chain(20, 1_000);
    const get = conn.getTransaction;
    conn.getTransaction = async (sig: string) => {
      if (sig === 's13') { calls.reads.set(sig, (calls.reads.get(sig) ?? 0) + 1); throw new Error('Transaction version (9) is not supported by the requesting client'); }
      return get(sig);
    };
    const cache = new Map<string, { slot: number; vjs: never[] }>();
    await expect(readVjsTail(conn as never, 1_000, cache)).rejects.toThrow(/version \(9\)/);
    expect(cache.size).toBe(19);
    calls.reads.clear();
    await expect(readVjsTail(conn as never, 1_000, cache)).rejects.toThrow(/version \(9\)/);
    expect([...calls.reads.keys()]).toEqual(['s13']); // the next read asks for that one alone
  });
});

describe('the pool accounts (readPoolAccounts)', () => {
  it('reads the config, then both tree states at once; each nullifier tree is the one of its tree', async () => {
    const cfg = new Uint8Array(904);
    cfg.set(new TextEncoder().encode('P1V2CFG'), 0);
    new DataView(cfg.buffer).setBigUint64(664, 1n, true); // current tree 1
    const nf = [Keypair.generate().publicKey, Keypair.generate().publicKey];
    const treeData = (g: number) => { const b = new Uint8Array(64); b.set(nf[g].toBytes(), 24); return b; };
    let inFlight = 0; let max = 0;
    const conn = {
      async getAccountInfo(k: PublicKey) {
        inFlight++; max = Math.max(max, inFlight); await sleep(5); inFlight--;
        if (k.equals(pdas.config(0n))) return { data: Buffer.from(cfg) };
        for (const g of [0, 1]) if (k.equals(pdas.tree(0n, g))) return { data: Buffer.from(treeData(g)) };
        return null;
      },
    };
    const pa = await readPoolAccounts(conn as never, 0n);
    expect(pa.currentTree).toBe(1);
    expect(pa.nfTree(1).equals(nf[1])).toBe(true);
    expect(pa.nfTree(0).equals(nf[0])).toBe(true);
    expect(max).toBe(2);
  });
});

describe('an operator-buffer flow: the reservation and lease reads overlap the precheck', () => {
  function sub(): Submission {
    const statement = randomCanonicalLimbs(platformCsprng, 40);
    statement.fill(0, 21 * 8, 22 * 8);
    statement.fill(0, 28 * 8, 33 * 8);
    return { mode: 'immediate', kind: 'real', statement, proof: randomBytes(platformCsprng, PROOF_BYTES_V61), records: [new Uint8Array(RECORD_BYTES), new Uint8Array(RECORD_BYTES)], recipient: new Uint8Array(32) };
  }
  function world(verdict: string | null, o: { readsFail?: boolean } = {}) {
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
      pa: async () => ({ era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 }),
      operatorPool: createOperatorPool([buf]),
      account: async (k) => {
        if (o.readsFail) throw new Error('429 Too Many Requests');
        if (k.equals(pdas.lease(buf))) { ev.push('read lease'); const d = lease.slice(); d.set(signer.publicKey.toBytes(), 40); d[96] = leased ? 1 : 0; if (leased) new DataView(d.buffer).setBigUint64(72, 6n, true); return d; }
        ev.push('read reservation');
        return null;
      },
      slot: async () => { ev.push('read slot'); return 100n; },
      precheck: async () => { ev.push('precheck start'); await sleep(30); ev.push('precheck end'); return verdict; },
      onSend: () => { if (ev.filter((e) => e === 'send').length === 0) leased = true; },
      rebroadcastMs: 0,
    });
    return { r, ev };
  }

  it('a refused precheck: zero transactions, the reads were already under way', async () => {
    const { r, ev } = world('headroom');
    await expect(r.runFlow(sub(), { openNextTree: false, endpoints: [] })).rejects.toThrow(/precheck: headroom/);
    expect(ev).not.toContain('send');
    const end = ev.indexOf('precheck end');
    expect(ev.indexOf('read slot')).toBeLessThan(end);
    expect(ev.indexOf('read lease')).toBeLessThan(end);
  });

  it('a passed precheck: tx A goes out after it, and the flow lands', async () => {
    const { r, ev } = world(null);
    await r.runFlow(sub(), { openNextTree: false, endpoints: [] });
    const end = ev.indexOf('precheck end');
    expect(ev.indexOf('read lease')).toBeLessThan(end);
    expect(ev.indexOf('read reservation')).toBeLessThan(end);
    expect(ev.indexOf('send')).toBeGreaterThan(end);
    // the lease record is read once before tx A (the read made during the precheck serves it)
    expect(ev.slice(0, ev.indexOf('send')).filter((e) => e === 'read lease').length).toBe(1);
  });

  it('verify: a refused precheck gives the operator buffer back: the next flow on it is not left waiting', async () => {
    const { r, ev } = world('headroom');
    await expect(r.runFlow(sub(), { openNextTree: false, endpoints: [] })).rejects.toThrow(/precheck: headroom/);
    const second = r.runFlow(sub(), { openNextTree: false, endpoints: [] }).then(() => 'ran', (e: Error) => e.message);
    expect(await Promise.race([second, sleep(2_000).then(() => 'stuck waiting for the buffer')])).toMatch(/precheck: headroom/);
    expect(ev).not.toContain('send');
  });

  it('verify: a refused precheck while the early reads fail: the precheck reason, zero transactions, no unhandled rejection', async () => {
    const seen: unknown[] = [];
    const h = (e: unknown) => { seen.push(e); };
    process.on('unhandledRejection', h);
    try {
      const { r, ev } = world('headroom', { readsFail: true });
      await expect(r.runFlow(sub(), { openNextTree: false, endpoints: [] })).rejects.toThrow(/precheck: headroom/);
      await sleep(50);
      expect(ev).not.toContain('send');
      expect(seen).toEqual([]);
    } finally {
      process.off('unhandledRejection', h);
    }
  });
});
