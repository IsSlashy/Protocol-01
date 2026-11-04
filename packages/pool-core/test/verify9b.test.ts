/**
 * verify9-2026-10-18: the verifier's mutants of fix/worker-catchup that survived its tests (V02, V03, V04, V14) are
 * killed here: the window build hands the chunk read its own early stop (wrong records or no early stop), the relayer
 * reads readiness once per request, and the wallet stops 300 slots before t_hi, not at t_hi. verify9b (V12, V13): the
 * wallet's waits are capped at 60 s and it gives up within 15 minutes in all.
 */
import { describe, expect, it, vi } from 'vitest';
import { Keypair } from '@solana/web3.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { encodeWindow } from '../src/mirror/index.js';
import { memoryRecordStore, pastPreviousFlow, rpcEpochSource, type MirrorRpc, type RawTx } from '../src/mirror/rpcSource.js';
import { decodeTxMeta, PoolReplica } from '../src/sync.js';
import { concat, readU64le, u32le, u64le } from '../src/felt.js';
import { ACK_BYTES, createRelayer, decodeSubmission, encodeSubmission, jobIdOf, NotReadyError, type RelayerPoolView, type Submission } from '../src/relayer/index.js';
import { computeExt, encodeStatement, type Statement } from '../src/vjs.js';
import { CHUNKS, F, LAST_CHUNK_BYTES, PROOF_BYTES_V61, RECORD_BYTES } from '../src/constants.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { MemoryStore } from '../src/vault.js';
import type { PoolChain } from '../src/wallet/types.js';
import { h } from './fixture.js';
import { crowd, fresh, world } from './world.js';

const rb = (n: number) => randomBytes(platformCsprng, n);
const POOL = new Uint8Array(32).fill(7);
const BOUNDS = { cNote: 10_000_000_000n, vMin: 2_250_000n, vExit: 1_600_000n, windowSlots: 1_500n };

describe('verify9b (V02, V03): the window build reads a payment\'s records back only to its own last chunk', () => {
  it('records not on the volume: the right ones, after two reads (not five), then kept', async () => {
    const ascii = (t: string) => new TextEncoder().encode(t);
    const recs: [Uint8Array, Uint8Array] = [rb(RECORD_BYTES), rb(RECORD_BYTES)];
    const landed = sha256(concat(recs[0], recs[1]));
    const log = concat(ascii('P1V2VJS'), u32le(0), rb(32), rb(32), rb(32), rb(32), u32le(0), u32le(0), u32le(1), u64le(0n), u64le(1n), landed, u64le(0n));
    const keys = Array.from({ length: 20 }, () => Keypair.generate().publicKey.toBase58());
    const buffer = keys[15];
    const wc = (c: number, data: Uint8Array) => concat(Uint8Array.of(c), u32le(data.length), data);
    // at V61 the records (2,688 bytes) start in the chunk before the last one (2,432 bytes)
    const both = concat(recs[0], recs[1]);
    const inPrev = Math.max(0, both.length - LAST_CHUNK_BYTES);
    const last = wc(CHUNKS - 1, concat(rb(LAST_CHUNK_BYTES - (both.length - inPrev)), both.subarray(inPrev)));
    const prev = wc(CHUNKS - 2, concat(rb(3_840 - inPrev), both.subarray(0, inPrev)));
    // newest first before the pool tx: this flow's chunks, then the flow before it on the same buffer
    const onBuffer = [prev, last, wc(CHUNKS - 3, rb(3_840)), wc(CHUNKS - 4, rb(3_840)), wc(CHUNKS - 1, rb(LAST_CHUNK_BYTES)), wc(CHUNKS - 2, rb(3_840))];
    let reads = 0;
    const tx: RawTx = { slot: 10_005, blockTime: 1_800_000_005, err: null, logMessages: [`Program data: ${Buffer.from(log).toString('base64')}`], accountKeys: keys, vjsAccounts: keys.map((_, i) => i), preBalances: keys.map(() => 0), postBalances: keys.map(() => 0) };
    const rpc: MirrorRpc = {
      finalizedSlot: async () => 10_000 + 750 + 10,
      signatures: async (_p, o) => (o.before ? [] : [{ signature: 'pool', slot: 10_005, err: null }]),
      transaction: async (s) => (s === 'pool' ? tx : null),
      // the contract of connectionMirrorRpc's chunkData: newest first, until `enough` or two last chunks
      async chunkData(b, before, _limit, enough) {
        const out: Uint8Array[] = [];
        if (b !== buffer || before !== 'pool') return out;
        for (const d of onBuffer) {
          reads++;
          out.push(d);
          if (enough?.(out) || pastPreviousFlow(out)) break;
        }
        return out;
      },
    };
    const store = memoryRecordStore();
    const out = await rpcEpochSource(rpc, { epochSlots: 750, firstSlot: 10_000, records: store }).events(0n);
    const meta = decodeTxMeta(out[0])!;
    expect(meta.records[0]).toEqual(recs[0]);
    expect(meta.records[1]).toEqual(recs[1]);
    expect(reads).toBe(2);
    expect(store.get(Buffer.from(landed).toString('hex'))).toBeDefined();
    expect(() => new PoolReplica(h).apply(encodeWindow(0n, out))).not.toThrow();
  });
});

function makeSub(): Submission {
  const records: [Uint8Array, Uint8Array] = [rb(RECORD_BYTES), rb(RECORD_BYTES)];
  const recipient = new Uint8Array(32);
  const st: Statement = {
    root: rb(32), nf1: rb(32), nf2: rb(32), cm1: rb(32), cm2: rb(32), a: 0n, vOut: 0n, fee: F, cNote: BOUNDS.cNote, bDep: 10n, bExit: 10n,
    tLo: 1_000n, tHi: 2_500n, pk: new Uint8Array(40), ext: new Uint8Array(32), vMin: BOUNDS.vMin, g: 0n, era: 0n,
  };
  st.ext = computeExt(POOL, recipient, records[0], records[1], st.era, st.g);
  return { mode: 'immediate', kind: 'real', statement: encodeStatement(st), proof: rb(PROOF_BYTES_V61), records, recipient };
}
const view = (): RelayerPoolView => ({
  era: 0n, nullifiers: new Set(), epoch: { payouts: 0n, fees: 0n, L_out: 10n ** 15n, L_fee: 10n ** 12n },
  inFlight: [], queueFree: 4_096, currentTreeRoom: 100_000, nextTreeOpen: false, canOpenNextTree: true,
  slot: 1_100n, stageSlots: 10n, marginSlots: 20n, pool: POOL,
});

describe('verify9b (V04): readiness is read once, when the request comes in', () => {
  it('taken while ready: acked even if the worker turns not ready during the fixed delay; refused: never taken', async () => {
    const ready = { now: true };
    const flip: { to: boolean | null } = { to: null };
    const ran: string[] = [];
    const relayer = createRelayer({
      endpoints: ['https://a.example'], transport: { runFlow: async (s) => { ran.push(jobIdOf(s.statement)); return 'sig'; } },
      view: async () => view(), verifyProof: () => true, rng: platformCsprng, epochSlots: 750n, store: new MemoryStore(), bounds: BOUNDS,
      sleep: async () => { if (flip.to !== null) { ready.now = flip.to; flip.to = null; } }, ready: () => ready.now, log: () => {},
    });
    const a = makeSub();
    flip.to = false; // the worker turns not ready while the answer waits
    expect((await relayer.submit('ip', encodeSubmission(a))).length).toBe(ACK_BYTES);
    await relayer.idle();
    const b = makeSub();
    flip.to = true; // and ready again while the next one waits
    await expect(relayer.submit('ip', encodeSubmission(b))).rejects.toBeInstanceOf(NotReadyError);
    await relayer.idle();
    expect(ran).toEqual([jobIdOf(a.statement)]);
    expect(relayer.status(jobIdOf(b.statement)).state).toBe('unknown');
  });
});

describe('verify9b (V14): the wallet stops 300 slots before t_hi, where the worker precheck would still take it', () => {
  it('200 slots before t_hi: "catching-up" at the first refusal, though the worker is ready the next time', async () => {
    let isReady = false;
    const W = world({ ready: () => isReady });
    const relayPosts = () => W.requests.filter((r) => r.url.endsWith('/api/v2/relay') && r.body);
    // once a payment was handed over, the wallet's clock reads 200 slots before its t_hi
    const late = (c: PoolChain): PoolChain => ({ ...c, clock: async () => {
      const x = await c.clock();
      const p = relayPosts().at(-1);
      return p ? { ...x, slot: readU64le(decodeSubmission(p.body!).statement, 8 * 27) - 200n } : x;
    } });
    const A = W.mk({ wrapChain: late }); const B = W.mk();
    await A.wal.create(); await B.wal.create();
    const oneTime = fresh();
    await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch();
    crowd(W.sim);
    W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync(); await B.wal.sync();
    const req = await B.wal.createRequest({ amountLamports: 370_000_000n });
    const pp = await A.wal.prepare(A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 370_000_000n }));
    const before = relayPosts().length;
    A.wal.on((e) => { if (e.kind === 'relayerCatchingUp') isReady = true; });
    const e = await A.wal.send(pp, { waitLandingMs: 30_000, catchUpRetryMs: 5 }).catch((x) => x);
    expect((e as { code: string }).code).toBe('catching-up');
    expect(relayPosts().length - before).toBe(1);
    expect(W.sim.landed.length).toBe(0);
    expect(W.relayer.counters().received).toBe(0);
  });
});

describe('verify9b (V12, V13): the wallet waits 10 s, doubling to 60 s at most, and gives up within 15 minutes', () => {
  it('a worker that never catches up: 10, 20, 40, then 60 s each, "catching-up" before 15 minutes, nothing sent', async () => {
    const W = world({ ready: () => false });
    const relayPosts = () => W.requests.filter((r) => r.url.endsWith('/api/v2/relay') && r.body);
    const A = W.mk(); const B = W.mk();
    await A.wal.create(); await B.wal.create();
    const oneTime = fresh();
    await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch();
    crowd(W.sim);
    W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync(); await B.wal.sync();
    const req = await B.wal.createRequest({ amountLamports: 370_000_000n });
    const pp = await A.wal.prepare(A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 370_000_000n }));
    const before = relayPosts().length;
    const waits: number[] = [];
    A.wal.on((e) => { if (e.kind === 'relayerCatchingUp') waits.push(e.retryInMs); });
    // the waits run on a fake clock (the chain's slot stays far from t_hi: only the 15-minute bound can stop it)
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    try {
      const t0 = Date.now();
      let out: unknown;
      let done = false;
      void A.wal.send(pp, { waitLandingMs: 30_000 }).then((x) => { out = x; }, (x) => { out = x; }).finally(() => { done = true; });
      while (!done && Date.now() - t0 < 1_200_000) await vi.advanceTimersByTimeAsync(1_000);
      expect(done).toBe(true);
      expect((out as { code: string }).code).toBe('catching-up');
      const spent = Date.now() - t0;
      expect(spent).toBeLessThanOrEqual(900_000);
      expect(spent).toBeGreaterThan(800_000);
      expect(waits.slice(0, 4)).toEqual([10_000, 20_000, 40_000, 60_000]);
      expect(waits.slice(3).every((x) => x === 60_000)).toBe(true);
      expect(relayPosts().length - before).toBe(waits.length + 1);
    } finally { vi.useRealTimers(); }
    expect(W.sim.landed.length).toBe(0);
    expect(W.relayer.counters().received).toBe(0);
  });
});
