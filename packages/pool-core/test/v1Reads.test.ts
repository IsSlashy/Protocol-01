/**
 * fix-2026-10-11 D2 (verify F2): a v1 transaction (SIMD-0385) naming the pool program blocked every flow until the
 * epoch ended (the relayer's open-epoch tail read failed on -32015) and made the wallet's polled feed drop the rest of
 * its batch. Against an RPC that answers like devnet (-32015 for a version above maxSupportedTransactionVersion, with
 * its message): (1) a junk v1 transaction naming the pool is read and ignored, (2) a v1 transaction carrying a real
 * vp_vjs is counted like a legacy one, (3) -32015 and a transaction that cannot be read fail closed for that one only.
 */
import { describe, expect, it } from 'vitest';
import type { Connection } from '@solana/web3.js';
import { readVjsTail } from '../src/relayer/service.js';
import { connectionPoolChain, FEED_READ_TRIES } from '../src/chain/poolChain.js';
import { ZK_SHIELDED } from '../src/chain/ix.js';
import { concat, u32le, u64le } from '../src/felt.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { rawBatchOfConnection, readTxLogs, readTxsAnyVersion, rawRpcOfConnection } from '../src/chain/txLogs.js';

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rb = (n: number) => randomBytes(platformCsprng, n);
/** a VJS event as the pool program logs it (chain/logs.ts P1V2VJS, 207 bytes) */
function vjsLine(nf1: Uint8Array): string {
  const b = concat(new TextEncoder().encode('P1V2VJS'), u32le(0), nf1, rb(32), rb(32), rb(32), u32le(0), u32le(0), u32le(1), u64le(0n), u64le(1n), rb(32), u64le(0n));
  return `Program data: ${Buffer.from(b).toString('base64')}`;
}

/** W-2 (audit 2026-12-04): the wallet's feed reads a pool event only inside the pool program's own frame */
const framed = (line: string): string[] => [`Program ${ZK_SHIELDED.toBase58()} invoke [1]`, line, `Program ${ZK_SHIELDED.toBase58()} success`];

type Tx = { sig: string; slot: number; version: 'legacy' | 0 | 1 | 2; logs: string[]; broken?: boolean; flaky?: number; late?: number };

/** an RPC that answers like devnet: newest first, -32015 with the devnet message above the version asked for */
function rpc(txs: Tx[]) {
  const list = [...txs].reverse(); // newest first
  const asked: { sig: string; v: number }[] = [];
  const conn = {
    rpcEndpoint: 'https://rpc.example',
    async getSignaturesForAddress(_a: unknown, o: { before?: string; until?: string; limit?: number } = {}) {
      let from = o.before ? list.findIndex((t) => t.sig === o.before) + 1 : 0;
      let to = o.until ? list.findIndex((t) => t.sig === o.until) : list.length;
      if (to < 0) to = list.length;
      if (from < 0) from = 0;
      return list.slice(from, to).slice(0, o.limit ?? 1_000).map((t) => ({ signature: t.sig, slot: t.slot, err: null }));
    },
    async _rpcRequest(method: string, params: unknown[]) {
      expect(method).toBe('getTransaction');
      const sig = String(params[0]);
      const max = (params[1] as { maxSupportedTransactionVersion?: number }).maxSupportedTransactionVersion;
      asked.push({ sig, v: max ?? -1 });
      const t = txs.find((x) => x.sig === sig);
      if (!t) return { result: null };
      // listed but not served yet (an RPC node behind the one that listed it): null, like an unknown signature
      if (t.late && t.late-- > 0) return { result: null };
      if (t.broken) return { error: { code: -32603, message: 'Internal error' } };
      if (t.flaky && t.flaky-- > 0) return { error: { code: -32603, message: 'Internal error' } };
      if (t.version !== 'legacy' && t.version > (max ?? -1)) {
        return { error: { code: -32015, message: `Transaction version (${t.version}) is not supported by the requesting client. Please try the request again with the following configuration parameter: "maxSupportedTransactionVersion": ${t.version}` } };
      }
      return { result: { slot: t.slot, version: t.version, meta: { err: null, logMessages: t.logs }, transaction: { signatures: [sig], message: {} } } };
    },
  };
  return { conn, asked };
}

const JUNK_V1 = ['Program 11111111111111111111111111111111 invoke [1]', 'Program 11111111111111111111111111111111 success'];

describe('reading every transaction version (fix-2026-10-11 D2)', () => {
  it('readTxLogs: v1 read at once; -32015 naming a newer version asked again once at it; any other error thrown', async () => {
    const { conn, asked } = rpc([
      { sig: 'v1', slot: 1, version: 1, logs: ['a'] },
      { sig: 'v2', slot: 2, version: 2, logs: ['b'] },
      { sig: 'bad', slot: 3, version: 0, logs: [], broken: true },
    ]);
    const raw = rawRpcOfConnection(conn as unknown as Connection);
    expect(await readTxLogs(raw, 'v1', 'confirmed')).toEqual({ slot: 1, err: null, logMessages: ['a'] });
    expect(await readTxLogs(raw, 'v2', 'confirmed')).toEqual({ slot: 2, err: null, logMessages: ['b'] });
    expect(asked.filter((a) => a.sig === 'v2').map((a) => a.v)).toEqual([1, 2]);
    await expect(readTxLogs(raw, 'bad', 'confirmed')).rejects.toThrow(/Internal error/);
    expect(await readTxLogs(raw, 'none', 'confirmed')).toBeNull();
  });

  it('fix3, readTxsAnyVersion: one batch at v1; the whole list again at the version a -32015 names; any other error thrown', async () => {
    const txs: Tx[] = [
      { sig: 'legacy', slot: 1, version: 'legacy', logs: ['a'] },
      { sig: 'junk', slot: 2, version: 1, logs: JUNK_V1 },
      { sig: 'v2', slot: 3, version: 2, logs: ['b'] },
      { sig: 'bad', slot: 4, version: 0, logs: [], broken: true },
    ];
    // the batch transport of the same RPC: one answer per call, in order
    const batches: number[][] = [];
    const withBatch = () => {
      const { conn } = rpc(txs);
      return Object.assign(conn, {
        async _rpcBatchRequest(calls: { methodName: string; args: unknown[] }[]) {
          batches.push(calls.map((c) => (c.args[1] as { maxSupportedTransactionVersion: number }).maxSupportedTransactionVersion));
          return Promise.all(calls.map((c) => conn._rpcRequest(c.methodName, c.args)));
        },
      });
    };
    const batch = rawBatchOfConnection(withBatch() as unknown as Connection);
    const slots = async (sigs: string[]) => ((await readTxsAnyVersion(batch, sigs, { encoding: 'jsonParsed', commitment: 'confirmed' })) as ({ slot: number } | null)[]).map((t) => t?.slot ?? null);
    expect(await slots(['legacy', 'junk', 'none'])).toEqual([1, 2, null]);
    expect(batches).toEqual([[1, 1, 1]]);
    batches.length = 0;
    expect(await slots(['legacy', 'v2'])).toEqual([1, 3]);
    expect(batches).toEqual([[1, 1], [2, 2]]);
    await expect(slots(['legacy', 'bad'])).rejects.toThrow(/Internal error/);
    // -32015 first, then another error: asked again at the named version, and the other error still throws
    await expect(slots(['v2', 'bad'])).rejects.toThrow(/Internal error/);
    expect(await slots([])).toEqual([]);
    // a -32015 that names no newer version is not asked again: thrown
    let calls = 0;
    const stuck = (named: string) => async (cs: { method: string; params: unknown[] }[]) => { calls++; return cs.map(() => ({ error: { code: -32015, message: `Transaction version (1) is not supported by the requesting client.${named}` } })); };
    for (const named of [' Please try the request again with the following configuration parameter: "maxSupportedTransactionVersion": 1', '']) {
      calls = 0;
      await expect(readTxsAnyVersion(stuck(named), ['x'], { encoding: 'json', commitment: 'confirmed' })).rejects.toThrow(/not supported/);
      expect(calls).toBe(1);
    }
  });

  describe('the relayer open-epoch tail read', () => {
    it('(1) a junk v1 transaction naming the pool is read and ignored; (2) a v1 vp_vjs is counted like a legacy one', async () => {
      const nfLegacy = rb(32); const nfV1 = rb(32);
      const { conn } = rpc([
        { sig: 'a', slot: 1_001, version: 'legacy', logs: framed(vjsLine(nfLegacy)) },
        { sig: 'junk', slot: 1_002, version: 1, logs: JUNK_V1 },
        { sig: 'b', slot: 1_003, version: 1, logs: framed(vjsLine(nfV1)) },
      ]);
      const cache = new Map();
      const vjs = await readVjsTail(conn as never, 1_000, cache);
      expect(vjs.map((l) => Buffer.from(l.nf1).toString('hex')).sort()).toEqual([nfLegacy, nfV1].map((x) => Buffer.from(x).toString('hex')).sort());
      expect(cache.size).toBe(3);
    });

    it('(3) -32015 naming a newer version: read at it; a transaction that cannot be read fails the read closed, after the rest is kept', async () => {
      const nf = rb(32);
      const { conn } = rpc([
        { sig: 'v2', slot: 1_001, version: 2, logs: framed(vjsLine(nf)) },
        { sig: 'bad', slot: 1_002, version: 1, logs: [], broken: true },
        { sig: 'c', slot: 1_003, version: 'legacy', logs: framed(vjsLine(rb(32))) },
      ]);
      const cache = new Map();
      await expect(readVjsTail(conn as never, 1_000, cache)).rejects.toThrow(/Internal error/);
      expect([...cache.keys()].sort()).toEqual(['c', 'v2']);
    });
  });

  describe('the wallet polled feed', () => {
    it('(1) a junk v1 transaction before a landing: the landing is handed over; (2) a v1 vp_vjs is handed over', async () => {
      const txs: Tx[] = [{ sig: 'head', slot: 1, version: 'legacy', logs: [] }];
      const r = rpcLive(txs);
      const got: string[] = [];
      const chain = connectionPoolChain(r.conn as unknown as Connection, 0n, { pollLogsMs: 10, idleCheckMs: 5 });
      const stop = chain.onLogs((evs, slot) => { for (const e of evs) got.push(`${Buffer.from(e.subarray(11, 43)).toString('hex')}@${slot}`); }, () => true);
      await tick(40);
      const nfLegacy = rb(32); const nfV1 = rb(32);
      r.land({ sig: 'junk', slot: 2, version: 1, logs: JUNK_V1 });
      r.land({ sig: 'mine', slot: 3, version: 'legacy', logs: framed(vjsLine(nfLegacy)) });
      r.land({ sig: 'v1vjs', slot: 4, version: 1, logs: framed(vjsLine(nfV1)) });
      await tick(120);
      stop();
      const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
      expect(got).toEqual([`${hex(nfLegacy)}@3`, `${hex(nfV1)}@4`]);
    });

    it('(3) a transaction that cannot be read: the rest of its batch is handed over now; it is asked again, then given up', async () => {
      const txs: Tx[] = [{ sig: 'head', slot: 1, version: 'legacy', logs: [] }];
      const r = rpcLive(txs);
      const got: string[] = [];
      const chain = connectionPoolChain(r.conn as unknown as Connection, 0n, { pollLogsMs: 10, idleCheckMs: 5 });
      const stop = chain.onLogs((evs) => { for (const e of evs) got.push(Buffer.from(e.subarray(11, 43)).toString('hex')); }, () => true);
      await tick(40);
      const nfA = rb(32); const nfB = rb(32); const nfC = rb(32);
      r.land({ sig: 'bad', slot: 2, version: 1, logs: [], broken: true });
      r.land({ sig: 'flaky', slot: 3, version: 2, logs: framed(vjsLine(nfA)), flaky: 1 });
      r.land({ sig: 'after', slot: 4, version: 'legacy', logs: framed(vjsLine(nfB)) });
      await tick(40);
      const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
      expect(got).toContain(hex(nfB)); // not dropped with the unreadable one
      await tick(150);
      expect(got).toContain(hex(nfA)); // the one that failed once is handed over at a later turn
      r.land({ sig: 'next', slot: 5, version: 'legacy', logs: framed(vjsLine(nfC)) });
      await tick(150);
      stop();
      expect(got).toContain(hex(nfC));
      expect(got.length).toBe(3);
      expect(r.asked.filter((a) => a.sig === 'bad').length).toBe(FEED_READ_TRIES); // asked again, then given up
    });

    it('(4) a listed transaction the RPC does not serve yet (null) is asked again, then handed over', async () => {
      const txs: Tx[] = [{ sig: 'head', slot: 1, version: 'legacy', logs: [] }];
      const r = rpcLive(txs);
      const got: string[] = [];
      const chain = connectionPoolChain(r.conn as unknown as Connection, 0n, { pollLogsMs: 10, idleCheckMs: 5 });
      const stop = chain.onLogs((evs) => { for (const e of evs) got.push(Buffer.from(e.subarray(11, 43)).toString('hex')); }, () => true);
      await tick(40);
      const nf = rb(32);
      r.land({ sig: 'late', slot: 2, version: 'legacy', logs: framed(vjsLine(nf)), late: 2 });
      await tick(200);
      stop();
      // verify-fix 2026-10-11 V3: a null read is not a hand-over (counting it as one lost this landing at e720ed46)
      expect(got).toEqual([Buffer.from(nf).toString('hex')]);
      expect(r.asked.filter((a) => a.sig === 'late').length).toBeGreaterThanOrEqual(3);
    });
  });
});

/** the same RPC with transactions landing while the wallet polls */
function rpcLive(txs: Tx[]) {
  const asked: { sig: string; v: number }[] = [];
  const base = () => rpc(txs);
  const conn = {
    rpcEndpoint: 'https://rpc.example',
    getSignaturesForAddress: (a: unknown, o?: { before?: string; until?: string; limit?: number }) => base().conn.getSignaturesForAddress(a, o),
    async _rpcRequest(method: string, params: unknown[]) {
      const r = base();
      const out = await r.conn._rpcRequest(method, params);
      asked.push(...r.asked);
      return out;
    },
  };
  return { conn, asked, land: (t: Tx) => { txs.push(t); } };
}
