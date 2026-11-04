/**
 * Abuse guards without the client IP (founder decision 2026-10-04 point 10):
 * (a) cheap rejection first, measured; (b) one in-flight submission per
 * nullifier, per-flow transaction limit, hourly caps, bounded queue and circuit
 * breaker, float cap; (f) the load test; (g) aggregate counters only.
 */
import { describe, expect, it } from 'vitest';
import { Keypair, PublicKey } from '@solana/web3.js';
import { createRelayer, encodeSubmission, coverSubmission, type RelayerPoolView, type Submission } from '../src/relayer/index.js';
import { cheapReject, DEFAULT_ABUSE, type AbuseConfig } from '../src/relayer/guards.js';
import { createChainRunner, type RpcLike } from '../src/relayer/runner.js';
import { computeExt, decodeStatement, encodeStatement, type Statement } from '../src/vjs.js';
import { NfModel } from '../src/chain/nft.js';
import { F, PROOF_BYTES_V61, RECORD_BYTES } from '../src/constants.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { MemoryStore } from '../src/vault.js';
import { toHex } from '../src/felt.js';

const POOL = new Uint8Array(32).fill(7);
const rb = (n: number) => randomBytes(platformCsprng, n);
const BOUNDS = { cNote: 10_000_000_000n, vMin: 2_250_000n, vExit: 1_600_000n, windowSlots: 1_500n };

function makeSub(over: Partial<Statement> = {}): Submission {
  const records: [Uint8Array, Uint8Array] = [rb(RECORD_BYTES), rb(RECORD_BYTES)];
  const recipient = new Uint8Array(32);
  const st: Statement = {
    root: rb(32), nf1: rb(32), nf2: rb(32), cm1: rb(32), cm2: rb(32),
    a: 0n, vOut: 0n, fee: F, cNote: BOUNDS.cNote, bDep: 10n, bExit: 10n, tLo: 1_000n, tHi: 2_500n,
    pk: new Uint8Array(40), ext: new Uint8Array(32), vMin: BOUNDS.vMin, g: 0n, era: 0n, ...over,
  };
  st.ext = computeExt(POOL, recipient, records[0], records[1], st.era, st.g);
  return { mode: 'immediate', kind: 'real', statement: encodeStatement(st), proof: rb(PROOF_BYTES_V61), records, recipient };
}

function view(over: Partial<RelayerPoolView> = {}): RelayerPoolView {
  return {
    era: 0n, nullifiers: new Set(), epoch: { payouts: 0n, fees: 0n, L_out: 100_000_000_000n, L_fee: 1_000_000_000n },
    inFlight: [], queueFree: 4_096, currentTreeRoom: 100_000, nextTreeOpen: false, canOpenNextTree: true,
    slot: 1_100n, stageSlots: 10n, marginSlots: 20n, pool: POOL, ...over,
  };
}

const settle = async (n = 50) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

function harness(o: { abuse?: Partial<AbuseConfig>; flowMs?: number; fail?: () => boolean; clock?: { t: number; slot?: bigint } } = {}) {
  const clock: { t: number; slot?: bigint } = o.clock ?? { t: 1_000_000 };
  const calls = { view: 0, verify: 0, flows: [] as Submission[], running: 0, maxConcurrent: 0 };
  const logs: string[] = [];
  const relayer = createRelayer({
    endpoints: ['https://a.example'],
    transport: {
      runFlow: async (s) => {
        calls.flows.push(s);
        calls.running++; calls.maxConcurrent = Math.max(calls.maxConcurrent, calls.running);
        try {
          if (o.flowMs) await new Promise((r) => setTimeout(r, o.flowMs));
          if (o.fail?.()) throw new Error('flow failed');
          return 'sig' + calls.flows.length;
        } finally { calls.running--; }
      },
    },
    view: async () => { calls.view++; return view(clock.slot !== undefined ? { slot: clock.slot } : {}); },
    verifyProof: () => { calls.verify++; return true; },
    rng: platformCsprng, epochSlots: 750n, store: new MemoryStore(), now: () => clock.t, sleep: async () => {},
    ratePerWindow: 1_000_000, ohttpPerWindow: 1_000_000, log: (l) => logs.push(l),
    bounds: BOUNDS, abuse: { ...DEFAULT_ABUSE, ...o.abuse },
  });
  return { relayer, calls, logs, clock };
}

describe('(a) cheap rejection first, from local state only', () => {
  const local = { era: 0n, slot: 1_100n, stageSlots: 10n, marginSlots: 20n, known: () => false, inFlight: () => false, bounds: BOUNDS };
  it.each([
    ['fee', { fee: F + 1n }], ['v-out', { vOut: 1_650_001n }], ['v-out', { vOut: 100_000n }], ['bounds', { vMin: 1n }],
    ['bounds', { cNote: 1n << 41n }], ['era', { era: 3n }], ['window', { tHi: 1_000n }], ['window', { tHi: 9_000n }],
    ['stale', { tLo: 50_000n, tHi: 51_500n }],
  ] as const)('%s: %o', (code, over) => {
    const s = makeSub(over as Partial<Statement>);
    expect(cheapReject(decodeStatement(s.statement), local)).toBe(code);
  });
  it('stale: t_hi too close to the current slot for the three stages and the margin', () => {
    expect(cheapReject(decodeStatement(makeSub({ tLo: 0n, tHi: 1_500n }).statement), { ...local, slot: 1_480n })).toBe('stale');
    expect(cheapReject(decodeStatement(makeSub({ tLo: 0n, tHi: 1_500n }).statement), { ...local, slot: 1_460n })).toBeNull();
  });
  it('stale: a window that starts in the future (t_lo above slot + 2) is refused; slot + 2 is the edge (verify:wp10:r3 V9)', () => {
    expect(cheapReject(decodeStatement(makeSub({ tLo: 1_103n, tHi: 2_603n }).statement), local)).toBe('stale');
    expect(cheapReject(decodeStatement(makeSub({ tLo: 1_102n, tHi: 2_602n }).statement), local)).toBeNull();
  });
  it('a nullifier spent, in flight, or repeated in the pair is refused; a fresh one passes', () => {
    const s = makeSub();
    const st = decodeOf(s);
    expect(cheapReject(st, local)).toBeNull();
    expect(cheapReject(st, { ...local, known: (h) => h === toHex(st.nf2) })).toBe('nullifier');
    expect(cheapReject(st, { ...local, inFlight: (h) => h === toHex(st.nf1) })).toBe('nullifier');
    expect(cheapReject({ ...st, nf2: st.nf1 }, local)).toBe('nullifier-pair');
  });

  it('garbage never reaches the view, the proof check or the chain, and its rejection cost is measured', async () => {
    const H = harness();
    // warm the cached view once with one honest submission
    await H.relayer.submit('x', encodeSubmission(makeSub())); await settle();
    const v0 = H.calls.view; const p0 = H.calls.verify; const f0 = H.calls.flows.length;
    const garbage: Uint8Array[] = [];
    for (let i = 0; i < 2_000; i++) {
      const k = i % 4;
      garbage.push(k === 0 ? rb(1 + (i % 900)) : k === 1 ? rb(encodeSubmission(makeSub()).length) : k === 2 ? encodeSubmission(makeSub({ fee: 1n })) : encodeSubmission(makeSub({ tLo: 90_000n, tHi: 91_500n })));
    }
    const ts: number[] = [];
    for (const g of garbage) { const t0 = performance.now(); H.relayer.screen(g); ts.push(performance.now() - t0); }
    ts.sort((a, b) => a - b);
    const med = ts[ts.length >> 1] * 1000; const p99 = ts[Math.floor(ts.length * 0.99)] * 1000; const max = ts[ts.length - 1] * 1000;
    console.log(`point 10 (a) cheap rejection cost per garbage request, N=${ts.length}: median ${med.toFixed(1)} us, p99 ${p99.toFixed(1)} us, max ${max.toFixed(1)} us`);
    for (const g of garbage) await H.relayer.submit('x', g);
    await settle();
    expect(H.calls.view).toBe(v0);
    expect(H.calls.verify).toBe(p0);
    expect(H.calls.flows.length).toBe(f0);
    const c = H.relayer.counters();
    expect(c.floatCommitted).toBe(DEFAULT_ABUSE.flowCostLamports); // only the honest one
  });
});

const decodeOf = (s: Submission): Statement => decodeStatement(s.statement);

describe('(b) limits without identity', () => {
  it('one in-flight submission per nullifier: replays of a submission run one flow; the relayer never resubmits by itself', async () => {
    const H = harness({ flowMs: 30 });
    const s = encodeSubmission(makeSub());
    for (let i = 0; i < 50; i++) await H.relayer.submit('x', s);
    await new Promise((r) => setTimeout(r, 120)); await settle();
    expect(H.calls.flows.length).toBe(1);
    expect(H.relayer.counters().rejected.nullifier).toBe(49);
  });

  it('a failed flow frees its nullifiers for the wallet\'s own retry (same nullifiers, R1), and nothing loops', async () => {
    let fail = true;
    const H = harness({ fail: () => fail });
    const sub = makeSub();
    await H.relayer.submit('x', encodeSubmission(sub)); await settle();
    expect(H.calls.flows.length).toBe(1);
    await settle(100);
    expect(H.calls.flows.length).toBe(1); // no retry loop inside the relayer
    fail = false;
    await H.relayer.submit('x', encodeSubmission(sub)); await settle();
    expect(H.calls.flows.length).toBe(2);
    // landed: now known, a replay is refused cheaply
    await H.relayer.submit('x', encodeSubmission(sub)); await settle();
    expect(H.calls.flows.length).toBe(2);
  });

  it('global hourly cap: the 4th flow of the hour is shed, the next hour admits again', async () => {
    const H = harness({ abuse: { flowsPerHour: 3 } });
    for (let i = 0; i < 4; i++) await H.relayer.submit('x', encodeSubmission(makeSub()));
    await settle();
    expect(H.calls.flows.length).toBe(3);
    expect(H.relayer.counters().shed.hourly).toBe(1);
    // an hour later the chain has moved 9,000 slots (400 ms each): the next statement names a window current then. It
    // used to reuse the old window, accepted only because the cached view was aged from the newer read time (fixed in
    // the WP10b repair: a view is aged from its own read time, verify:wp10b I12)
    H.clock.t += 3_600_000; H.clock.slot = 1_100n + 9_000n;
    await H.relayer.submit('x', encodeSubmission(makeSub({ tLo: 10_000n, tHi: 11_500n }))); await settle();
    expect(H.calls.flows.length).toBe(4);
  });

  it('float cap: no flow starts once the hour\'s float is committed', async () => {
    const H = harness({ abuse: { floatLamportsPerHour: 3n * DEFAULT_ABUSE.flowCostLamports } });
    for (let i = 0; i < 5; i++) await H.relayer.submit('x', encodeSubmission(makeSub()));
    await settle();
    expect(H.calls.flows.length).toBe(3);
    expect(H.relayer.counters().shed.float).toBe(2);
    expect(H.relayer.counters().floatCommitted).toBe(3n * DEFAULT_ABUSE.flowCostLamports);
  });

  it('bounded queue: beyond running + queued, submissions are shed cleanly', async () => {
    const H = harness({ flowMs: 200, abuse: { maxRunning: 1, maxQueued: 2 } });
    const bodies = Array.from({ length: 6 }, () => encodeSubmission(makeSub())); // built first: building takes time
    await Promise.all(bodies.map((b) => H.relayer.submit('x', b)));
    await settle();
    const c = H.relayer.counters();
    expect(H.calls.maxConcurrent).toBe(1); // maxRunning
    expect(c.maxQueuedSeen).toBe(2); // maxQueued
    expect(c.shed.queue).toBe(3);
    await new Promise((r) => setTimeout(r, 800)); await settle();
    expect(H.calls.flows.length).toBe(3);
  });

  it('circuit breaker: repeated failures open it, it sheds, then a half-open trial closes it', async () => {
    let fail = true;
    const H = harness({ fail: () => fail, abuse: { breaker: { failures: 3, windowMs: 60_000, cooldownMs: 10_000 } } });
    for (let i = 0; i < 3; i++) { await H.relayer.submit('x', encodeSubmission(makeSub())); await settle(); }
    expect(H.relayer.counters().breakerOpen).toBe(true);
    await H.relayer.submit('x', encodeSubmission(makeSub())); await settle();
    expect(H.calls.flows.length).toBe(3);
    expect(H.relayer.counters().shed.breaker).toBe(1);
    H.clock.t += 10_001; fail = false;
    await H.relayer.submit('x', encodeSubmission(makeSub())); await settle();
    expect(H.calls.flows.length).toBe(4);
    expect(H.relayer.counters().breakerOpen).toBe(false);
  });

  it('per-flow transaction limit: a flow that would send more than its share is cut, no transaction beyond the limit', async () => {
    const sent: string[] = [];
    const rpc = (name: string): RpcLike => ({
      name, latestBlockhash: async () => ({ blockhash: new PublicKey(rb(32)).toBase58(), lastValidBlockHeight: 1_000 }),
      sendRaw: async () => { sent.push(name); return 'sig' + sent.length; }, confirmed: async () => {},
    } as RpcLike);
    const runner = createChainRunner({
      rpcs: [rpc('a'), rpc('b')], signer: Keypair.generate(), rowOf: async () => 0n, nfModel: async () => new NfModel(),
      pa: async () => ({ era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 }),
      digest: () => new Uint8Array(32), bufferRentLamports: 1,
    });
    await expect(runner.runFlow(makeSub(), { openNextTree: false, endpoints: [], maxTx: 20 })).rejects.toThrow(/per-flow transaction limit/);
    expect(sent.length).toBeLessThanOrEqual(20);
  });
});

describe('(a) the cached view never refuses a submission newer than itself', () => {
  it('a statement naming a checkpoint past the cached slot triggers one refresh, then runs (litesvm finding)', async () => {
    let slot = 1_100n;
    const clock = { t: 1_000_000 };
    let views = 0;
    const flows: Submission[] = [];
    const relayer = createRelayer({
      endpoints: ['https://a.example'], transport: { runFlow: async (s) => { flows.push(s); return 'sig'; } },
      view: async () => { views++; return view({ slot }); }, verifyProof: () => true, rng: platformCsprng, epochSlots: 750n, store: new MemoryStore(),
      now: () => clock.t, sleep: async () => {}, ratePerWindow: 1_000_000, bounds: BOUNDS,
    });
    await relayer.submit('x', encodeSubmission(makeSub())); await settle();
    expect(flows.length).toBe(1);
    slot = 5_000n; clock.t += 1_000;
    await relayer.submit('x', encodeSubmission(makeSub({ tLo: 4_900n, tHi: 6_400n }))); await settle();
    expect(flows.length).toBe(2);
    // garbage that claims a future checkpoint costs at most one refresh per interval
    const v0 = views;
    for (let i = 0; i < 200; i++) await relayer.submit('x', encodeSubmission(makeSub({ tLo: 90_000n, tHi: 91_500n })));
    await settle();
    expect(views - v0).toBeLessThanOrEqual(1);
    expect(flows.length).toBe(2);
  });

  it('a newer statement arriving within the refresh interval waits for the next refresh and runs, never refused stale (gate r1 finding)', async () => {
    let slot = 1_100n;
    const clock = { t: 1_000_000 };
    let views = 0;
    const flows: Submission[] = [];
    const logs: string[] = [];
    const relayer = createRelayer({
      endpoints: ['https://a.example'], transport: { runFlow: async (s) => { flows.push(s); return 'sig'; } },
      view: async () => { views++; return view({ slot }); }, verifyProof: () => true, rng: platformCsprng, epochSlots: 750n, store: new MemoryStore(),
      now: () => clock.t, sleep: async () => {}, refreshWait: async (ms) => { clock.t += ms; }, ratePerWindow: 1_000_000, bounds: BOUNDS, log: (l) => logs.push(l),
    });
    await relayer.submit('x', encodeSubmission(makeSub())); await settle();
    expect(flows.length).toBe(1);
    // the pool moves on (a new checkpoint) 100 ms after the relayer's last view
    slot = 5_000n; clock.t += 100;
    const v0 = views;
    await relayer.submit('x', encodeSubmission(makeSub({ tLo: 4_900n, tHi: 6_400n }))); await settle();
    expect(logs.filter((l) => /refused: stale/.test(l))).toEqual([]);
    expect(flows.length).toBe(2);
    expect(views - v0).toBe(1);
    // garbage claiming a future checkpoint: at most one refresh per 500 ms of (injected) time, never a flow
    const v1 = views; const t1 = clock.t;
    for (let i = 0; i < 200; i++) await relayer.submit('x', encodeSubmission(makeSub({ tLo: 90_000n, tHi: 91_500n })));
    await settle();
    expect(views - v1).toBeLessThanOrEqual(1 + Math.floor((clock.t - t1) / 500));
    expect(flows.length).toBe(2);
  });
});

describe('(g) aggregate counters only', () => {
  it('the counters hold numbers by reason, no nullifier, no address, no time', async () => {
    const H = harness();
    const sub = makeSub();
    await H.relayer.submit('198.51.100.4', encodeSubmission(sub)); await H.relayer.submit('198.51.100.4', encodeSubmission(sub));
    await H.relayer.submit('198.51.100.4', coverSubmission(platformCsprng)); await settle();
    const json = JSON.stringify(H.relayer.counters(), (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    const st = decodeOf(sub);
    for (const bad of ['198.51.100.4', toHex(st.nf1), toHex(st.nf2), String(H.clock.t)]) expect(json.includes(bad)).toBe(false);
  });
});
