/**
 * The v2 counter of /explorer (founder point 52), against accounts read from devnet on 2026-10-10
 * (__fixtures__/v2-devnet-2026-10-10.json, built from the explorer-v2 run's probe logs, keyless public RPC).
 *
 * Values the probe logged at that read: doors 0.005 to 5 SOL (ten), 2,075 leaves in tree 0, accumulator index 723,
 * checkpoint 1,916 at unix 1791640705, vault 29,326,231,520 lamports. A failed read must give null, never 0.
 *
 * Run: cd apps/web && pnpm exec vitest run --config vitest.pool.config.mts lib/metrics/v2.test.ts
 */
import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { DOORS, paramsFromConfig } from '@protocol-01/pool-core';
import { pdas, ZK_SHIELDED } from '@protocol-01/pool-core/chain';
import fx from './__fixtures__/v2-devnet-2026-10-10.json';
import {
  advanceDoorTally,
  decodeAccIndex,
  decodeCheckpointTime,
  decodeConfig,
  decodeTreeLeaves,
  doorOfValue,
  readV2Metrics,
  type DoorTally,
  type V2Rpc,
} from './v2';

const buf = (b64: string) => Buffer.from(b64, 'base64');
const CONFIG = buf(fx.accounts.config.data);
const ACC = buf(fx.accounts.accumulator.data);
const TREE0 = buf(fx.accounts.tree0.data);
const CPT = buf(fx.accounts.checkpointTable.data);
const NOW_MS = fx.readAtUnix * 1000;
const cfg = decodeConfig(CONFIG);

const acct = (data: Buffer, lamports = 1) => ({ data, lamports, owner: ZK_SHIELDED, executable: false, rentEpoch: 0 });

interface FakeOpts {
  configFails?: boolean;
  batchFails?: boolean;
  sigsFail?: boolean;
  vaultSigs?: string[];
  accSigs?: string[];
  missingTx?: Set<string>;
  /** refuse a read while another is in flight, as the keyless public endpoint does (429 per method) */
  oneAtATime?: boolean;
  /** fix3: the version of a transaction above 0; the RPC answers -32015 below it, as devnet does */
  versions?: Record<string, number>;
  /** the logs of a transaction, the fixture's by default */
  logsOf?: (sig: string) => string[] | undefined;
}

/**
 * A stand-in for the RPC serving the fixture; signatures are listed newest first, as the RPC does. The transactions
 * are read through the raw JSON-RPC (fix3), so it answers `_rpcRequest` like devnet: -32015 for a version above the one
 * asked for, with devnet's message (V/v05-v1probe-devnet.txt).
 */
function fakeRpc(o: FakeOpts = {}) {
  const reads: string[] = [];
  let inFlight = 0;
  const vaultSigs = o.vaultSigs ?? [fx.transactions.vjs.signature, fx.transactions.deposit.signature];
  const accSigs = o.accSigs ?? [fx.transactions.vjs.signature];
  const byKey = new Map<string, ReturnType<typeof acct>>([
    [pdas.config(0n).toBase58(), acct(CONFIG)],
    [cfg.acc.toBase58(), acct(ACC)],
    [cfg.vault.toBase58(), { ...acct(Buffer.alloc(16), fx.vault.lamports) }],
    [cfg.cptable.toBase58(), acct(CPT)],
    [pdas.tree(0n, 0).toBase58(), acct(TREE0)],
  ]);
  const logs: Record<string, string[]> = {
    [fx.transactions.deposit.signature]: fx.transactions.deposit.logMessages,
    [fx.transactions.vjs.signature]: fx.transactions.vjs.logMessages,
  };
  const since = (list: string[], until?: string) => {
    const k = until ? list.indexOf(until) : -1;
    return (k >= 0 ? list.slice(0, k) : list).map((signature) => ({ signature, err: null, slot: 0, blockTime: null, memo: null }));
  };
  const rpc = {
    async getAccountInfo(k: PublicKey) {
      if (o.configFails) throw new Error('rpc down');
      return byKey.get(k.toBase58()) ?? null;
    },
    async getMultipleAccountsInfo(ks: PublicKey[]) {
      if (o.batchFails) throw new Error('rpc down');
      return ks.map((k) => byKey.get(k.toBase58()) ?? null);
    },
    async getSignaturesForAddress(k: PublicKey, opt: { until?: string }) {
      if (o.sigsFail) throw new Error('rpc down');
      if (k.equals(cfg.vault)) return since(vaultSigs, opt.until);
      if (k.equals(cfg.acc)) return since(accSigs, opt.until);
      return [];
    },
    async _rpcRequest(method: string, params: unknown[]) {
      expect(method).toBe('getTransaction');
      const sig = String(params[0]);
      const max = (params[1] as { maxSupportedTransactionVersion?: number }).maxSupportedTransactionVersion ?? -1;
      if (o.oneAtATime) {
        if (inFlight > 0) throw new Error('429 Too many requests for a specific RPC call');
        inFlight++;
        await new Promise((r) => setTimeout(r, 1));
        inFlight--;
      }
      reads.push(sig);
      if (o.missingTx?.has(sig)) return { result: null };
      const v = o.versions?.[sig] ?? 0;
      if (v > max) {
        return { error: { code: -32015, message: `Transaction version (${v}) is not supported by the requesting client. Please try the request again with the following configuration parameter: "maxSupportedTransactionVersion": ${v}` } };
      }
      return { result: { slot: 0, meta: { err: null, logMessages: o.logsOf?.(sig) ?? logs[sig] ?? [] } } };
    },
  };
  return { rpc: rpc as unknown as V2Rpc, reads };
}

describe('the v2 layouts, on the devnet read of 2026-10-10', () => {
  it('reads the ten deposit sizes from the live config, the same as pool-core', () => {
    expect(cfg.doors).toEqual([...DOORS]);
    expect(cfg.doors).toEqual(paramsFromConfig(new Uint8Array(CONFIG)).doors);
    expect(cfg.doors.map((d) => Number(d) / 1e9)).toEqual([0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5]);
  });

  it('decodes the counters the probe logged', () => {
    expect(cfg.curTree).toBe(0);
    expect(cfg.cpCount).toBe(1916n);
    expect(cfg.vault.toBase58()).toBe(fx.vault.address);
    expect(cfg.cptable.toBase58()).toBe(fx.accounts.checkpointTable.address);
    expect(pdas.tree(0n, 0).toBase58()).toBe(fx.accounts.tree0.address);
    expect(decodeTreeLeaves(TREE0, 0)).toBe(2075n);
    expect(decodeAccIndex(ACC)).toBe(723n);
    expect(decodeCheckpointTime(CPT, 1916n)).toBe(1791640705n);
    // a row the table no longer holds (overwritten, 168 rows) is not a time
    expect(decodeCheckpointTime(CPT, 1916n - 168n)).toBeNull();
  });

  it('refuses an account of another kind', () => {
    expect(() => decodeConfig(TREE0)).toThrow();
    expect(() => decodeTreeLeaves(ACC, 0)).toThrow();
    expect(() => decodeTreeLeaves(TREE0, 1)).toThrow();
    expect(() => decodeAccIndex(CONFIG)).toThrow();
  });

  it('maps a deposit value back to its size: door minus the fee, at most 5 %', () => {
    expect(doorOfValue(1_980_000_000n, cfg.doors)).toBe(2_000_000_000n); // the fixture deposit, 2 SOL at 1 %
    expect(doorOfValue(4_950_000n, cfg.doors)).toBe(5_000_000n);
    expect(doorOfValue(10_000_000n, cfg.doors)).toBe(10_000_000n);
    expect(doorOfValue(7_000_000n, cfg.doors)).toBeNull();
  });
});

describe('readV2Metrics', () => {
  it('gives the aggregates of the fixture, and counts the deposit by its size', async () => {
    const { rpc, reads } = fakeRpc();
    const { metrics: m, tally } = await readV2Metrics(rpc, 0n, { tally: null, tallyBudgetMs: 5_000, now: () => NOW_MS });
    expect(m).toMatchObject({ live: true, notes: 2075, poolTxs: 723, checkpoints: 1916, checkpointAgeSec: 5, vault: fx.vault.address });
    expect(m.solHeld).toBeCloseTo(29.32623152, 8);
    expect(m.deposits).toBe(1);
    expect(m.doors).toHaveLength(10);
    expect(m.doors.find((d) => d.sol === 2)?.deposits).toBe(1);
    expect(m.doors.filter((d) => d.deposits === 0)).toHaveLength(9);
    // the pool transaction the accumulator lists is skipped without a read
    expect(reads).toEqual([fx.transactions.deposit.signature]);
    expect(tally?.complete).toBe(true);
  });

  it('nothing in the snapshot is per item: numbers, sizes and the pool vault only', async () => {
    const { metrics } = await readV2Metrics(fakeRpc().rpc, 0n, { tally: null, tallyBudgetMs: 5_000, now: () => NOW_MS });
    const json = JSON.stringify(metrics);
    expect(json).not.toContain(fx.transactions.deposit.signature);
    expect(Object.keys(metrics).sort()).toEqual(
      ['checkpointAgeSec', 'checkpoints', 'deposits', 'doors', 'live', 'network', 'notes', 'poolTxs', 'snapshotAt', 'solHeld', 'vault'].sort(),
    );
  });

  it('a failed config read gives null everywhere, not 0', async () => {
    const { metrics: m } = await readV2Metrics(fakeRpc({ configFails: true }).rpc, 0n, { tally: null, tallyBudgetMs: 5_000 });
    expect(m.live).toBe(false);
    for (const k of ['notes', 'poolTxs', 'solHeld', 'checkpoints', 'checkpointAgeSec', 'deposits'] as const) expect(m[k], k).toBeNull();
    expect(m.doors).toEqual([]);
  });

  it('a failed batched read leaves its figures null and keeps the others', async () => {
    const { metrics: m } = await readV2Metrics(fakeRpc({ batchFails: true }).rpc, 0n, { tally: null, tallyBudgetMs: 5_000, now: () => NOW_MS });
    expect(m).toMatchObject({ live: true, notes: null, poolTxs: null, solHeld: null, checkpointAgeSec: null, checkpoints: 1916 });
  });

  it('a failed signature read leaves the deposits null, sizes still listed', async () => {
    const { metrics: m } = await readV2Metrics(fakeRpc({ sigsFail: true }).rpc, 0n, { tally: null, tallyBudgetMs: 5_000, now: () => NOW_MS });
    expect(m.deposits).toBeNull();
    expect(m.doors).toHaveLength(10);
    expect(m.doors.every((d) => d.deposits === null)).toBe(true);
    expect(m.notes).toBe(2075);
  });
});

describe('the running count of deposits per size', () => {
  const D = fx.transactions.deposit.signature;
  const V = fx.transactions.vjs.signature;

  it('reads only what came after its cursor', async () => {
    const first = fakeRpc({ vaultSigs: [V, D], accSigs: [V] });
    const t1 = await advanceDoorTally(first.rpc, 0n, cfg, null, 5_000);
    expect(t1).toMatchObject({ complete: true, vaultCursor: V, accCursor: V });
    // nothing new: no transaction read at all
    const again = fakeRpc({ vaultSigs: [V, D], accSigs: [V] });
    const t2 = await advanceDoorTally(again.rpc, 0n, cfg, t1, 5_000);
    expect(again.reads).toEqual([]);
    expect(t2.counts).toEqual({ '2000000000': 1 });
    expect(t2.complete).toBe(true);
  });

  it('a transaction the RPC cannot return stops the round before it, the count stays consistent', async () => {
    const r = fakeRpc({ vaultSigs: [D], accSigs: [], missingTx: new Set([D]) });
    const t = await advanceDoorTally(r.rpc, 0n, cfg, null, 5_000);
    expect(t).toMatchObject({ complete: false, vaultCursor: null, counts: {} });
  });

  it('a spent budget ends the round after one step, and the next rounds finish it', async () => {
    // 20 deposits (the fixture's, under 20 names): 8 per step
    const sigs = Array.from({ length: 20 }, (_, k) => `dep${k}`);
    const many = () => fakeRpc({ vaultSigs: sigs, accSigs: [], logsOf: () => fx.transactions.deposit.logMessages });
    let clock = 0;
    const tick = () => (clock += 10);
    const t1 = await advanceDoorTally(many().rpc, 0n, cfg, null, 0, tick);
    expect(t1).toMatchObject({ complete: false, counts: { '2000000000': 8 }, vaultCursor: 'dep12' });
    const t2 = await advanceDoorTally(many().rpc, 0n, cfg, t1, 0, tick);
    expect(t2).toMatchObject({ complete: false, counts: { '2000000000': 16 } });
    const t3 = await advanceDoorTally(many().rpc, 0n, cfg, t2, 5_000);
    expect(t3).toMatchObject({ complete: true, counts: { '2000000000': 20 }, vaultCursor: 'dep0' });
  });

  it('a read still refused ends the round just before it, keeping what came before', async () => {
    // oldest first: d1, d2, then m, which the RPC cannot return
    const r = fakeRpc({ vaultSigs: ['m', 'd2', 'd1'], accSigs: [], missingTx: new Set(['m']), logsOf: () => fx.transactions.deposit.logMessages });
    const t = await advanceDoorTally(r.rpc, 0n, cfg, null, 5_000);
    expect(t).toMatchObject({ complete: false, vaultCursor: 'd2', counts: { '2000000000': 2 } });
  });

  it('fix3: a v1 transaction naming the vault between two deposits no longer stops the count', async () => {
    // oldest first: d1, a junk v1 transaction (anyone can land one naming the vault), d2
    const junk = ['Program 11111111111111111111111111111111 invoke [1]', 'Program 11111111111111111111111111111111 success'];
    const r = fakeRpc({ vaultSigs: ['d2', 'junk', 'd1'], accSigs: [], versions: { junk: 1 }, logsOf: (s) => (s === 'junk' ? junk : fx.transactions.deposit.logMessages) });
    const t = await advanceDoorTally(r.rpc, 0n, cfg, null, 5_000);
    expect(t).toMatchObject({ complete: true, vaultCursor: 'd2', counts: { '2000000000': 2 }, unmatched: 0 });
    // each read once, at v1: no second round needed
    expect(r.reads).toEqual(['d1', 'junk', 'd2']);
  });

  it('a rate limit on parallel reads falls back to one read at a time', async () => {
    const r = fakeRpc({ vaultSigs: ['a', 'b', D], accSigs: [], oneAtATime: true });
    const t = await advanceDoorTally(r.rpc, 0n, cfg, null, 5_000);
    expect(t).toMatchObject({ complete: true, counts: { '2000000000': 1 } });
  });

  it('a count from another era starts over', async () => {
    const stale: DoorTally = { era: '7', vaultCursor: 'x', accCursor: 'y', counts: { '5000000': 99 }, unmatched: 0, complete: true };
    const t = await advanceDoorTally(fakeRpc().rpc, 0n, cfg, stale, 5_000);
    expect(t.counts).toEqual({ '2000000000': 1 });
  });
});
