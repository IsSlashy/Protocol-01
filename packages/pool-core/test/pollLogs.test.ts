/**
 * Founder 2026-10-07 point 86: the browser keeps no WebSocket to the RPC (a WebSocket would carry its IP to Helius; an
 * OHTTP relay carries none). The wallet learns its landings from the pool's VJS events by polling the accumulator
 * PDA's signatures (written by every vp_vjs, the same read for every wallet), and only while the core awaits a
 * landing: an idle wallet makes no read for it.
 */
import { describe, expect, it } from 'vitest';
import type { Connection } from '@solana/web3.js';
import { connectionPoolChain } from '../src/chain/poolChain.js';
import { pdas, ZK_SHIELDED } from '../src/chain/ix.js';

const b64 = (s: string) => Buffer.from(s).toString('base64');

function fakeConn() {
  const sigs: { signature: string; err: null | object }[] = []; // newest first, like the RPC
  const logs = new Map<string, string[]>();
  const calls: string[] = [];
  const conn = {
    async getSignaturesForAddress(addr: { toBase58(): string }, o: { until?: string; limit?: number } = {}) {
      calls.push(`sigs ${addr.toBase58()} until=${o.until ?? ''} limit=${o.limit ?? ''}`);
      const stop = o.until ? sigs.findIndex((s) => s.signature === o.until) : -1;
      return (stop >= 0 ? sigs.slice(0, stop) : sigs).slice(0, o.limit ?? 1000);
    },
    // fix-2026-10-11 D2: the feed reads transactions through the connection's raw JSON-RPC (every version)
    async _rpcRequest(method: string, params: unknown[]) {
      const sig = String(params[0]);
      calls.push(`tx ${sig}`);
      return { result: { slot: 5_000 + [...logs.keys()].indexOf(sig), meta: { err: null, logMessages: logs.get(sig) ?? [] } } };
    },
    onLogs() { throw new Error('no WebSocket on this route'); },
  };
  // W-2 (audit 2026-12-04): a transaction's lines sit inside the pool program's own frame, as the runtime logs them
  const framed = (lines: string[]) => [`Program ${ZK_SHIELDED.toBase58()} invoke [1]`, ...lines, `Program ${ZK_SHIELDED.toBase58()} success`];
  const land = (sig: string, lines: string[], err: null | object = null) => { sigs.unshift({ signature: sig, err }); logs.set(sig, framed(lines)); };
  return { conn: conn as unknown as Connection, land, calls };
}

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('landings without a WebSocket (point 86)', () => {
  it('polls the accumulator only while a landing is awaited, from the newest signature at that moment, and hands over the VJS events', async () => {
    const f = fakeConn();
    f.land('old', [`Program data: ${b64('P1V2VJS-old')}`]);
    let awaiting = false;
    const got: string[] = [];
    const chain = connectionPoolChain(f.conn, 0n, { pollLogsMs: 20, idleCheckMs: 5 });
    const stop = chain.onLogs((evs) => { for (const e of evs) got.push(Buffer.from(e).toString()); }, () => awaiting);
    await tick(60);
    expect(f.calls).toEqual([]); // idle: no read at all
    awaiting = true;
    await tick(40);
    // the first read only takes the newest signature as the cursor (a landing awaited now comes after it)
    expect(f.calls[0]).toBe(`sigs ${pdas.acc(0n).toBase58()} until= limit=1`);
    f.land('mine', ['Program log: x', `Program data: ${b64('P1V2VJS-mine')} ${b64('P1V2CKP-x')}`]);
    f.land('failed', [`Program data: ${b64('P1V2VJS-failed')}`], { InstructionError: [0, 'x'] });
    await tick(80);
    expect(got).toEqual(['P1V2VJS-mine', 'P1V2CKP-x']);
    expect(f.calls.filter((c) => c.startsWith('tx '))).toEqual(['tx mine']); // the old one and the failed one were never fetched
    expect(f.calls.some((c) => c.includes('until=failed') || c.includes('until=mine'))).toBe(true);
    awaiting = false;
    await tick(30);
    const n = f.calls.length;
    await tick(80);
    expect(f.calls.length).toBe(n); // idle again: no more reads
    stop();
  });

  it('perf-2026-10-10: the events come with the slot their transaction landed in (the wallet reads no clock after it)', async () => {
    const f = fakeConn();
    f.land('old', [`Program data: ${b64('P1V2VJS-old')}`]);
    const got: [string, bigint | undefined][] = [];
    const chain = connectionPoolChain(f.conn, 0n, { pollLogsMs: 10, idleCheckMs: 5 });
    const stop = chain.onLogs((evs, slot) => { for (const e of evs) got.push([Buffer.from(e).toString(), slot]); }, () => true);
    await tick(30);
    f.land('mine', [`Program data: ${b64('P1V2VJS-mine')}`]);
    await tick(60);
    stop();
    expect(got).toEqual([['P1V2VJS-mine', 5_001n]]);
  });

  it('without the option the chain keeps the WebSocket subscription (other callers: scripts, litesvm)', () => {
    const f = fakeConn();
    const chain = connectionPoolChain(f.conn, 0n);
    expect(() => chain.onLogs(() => {})).toThrow(/WebSocket/);
  });
});
