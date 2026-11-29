/**
 * One fixed budget for the relayer key (founder 2026-10-05 ~21:30: "aucun abus ... meme si la personne ferme son
 * navigateur ... 16 SOL soit le seul budget injecte"):
 * (1) solvency: a flow starts only when the key's worth (balance + rent locked in its own open buffers) covers every
 *     running flow plus this one above the floor; otherwise it WAITS for a running flow to give its rent back, and is
 *     dropped with no transaction sent once its statement would go stale or the wait bound passes;
 * (2) a stop-loss: below a worth floor nothing starts (the budget can never be drained past it);
 * (3) a daily net-loss cap: the fees of failed flows, net of what landed flows earned, are capped per day;
 * (4) idle(): resolves once every admitted flow has ended, so a serverless host keeps the flow alive after the ack.
 */
import { describe, expect, it } from 'vitest';
import { createRelayer, encodeSubmission, type RelayerPoolView, type Submission } from '../src/relayer/index.js';
import { budgetFromEnv, DEFAULT_ABUSE, type AbuseConfig, type BudgetConfig } from '../src/relayer/guards.js';
import { computeExt, encodeStatement, type Statement } from '../src/vjs.js';
import { F, KAPPA, PROOF_BYTES_V61, RECORD_BYTES } from '../src/constants.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { MemoryStore } from '../src/vault.js';

const POOL = new Uint8Array(32).fill(7);
const rb = (n: number) => randomBytes(platformCsprng, n);
const BOUNDS = { cNote: 10_000_000_000n, vMin: 2_250_000n, vExit: 1_600_000n, windowSlots: 1_500n };
const SOL = 1_000_000_000n;
const PER_FLOW = 1_241_035_040n; // buffer 1,228,746,240 + receipts 11,988,800 (devnet 2026-10-05) + the 300,000 fee reserve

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

function view(slot: bigint): RelayerPoolView {
  return {
    era: 0n, nullifiers: new Set(), epoch: { payouts: 0n, fees: 0n, L_out: 100_000_000_000n, L_fee: 1_000_000_000n },
    inFlight: [], queueFree: 4_096, currentTreeRoom: 100_000, nextTreeOpen: false, canOpenNextTree: true,
    slot, stageSlots: 10n, marginSlots: 20n, pool: POOL,
  };
}

const settle = async (n = 80) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

/** a key whose balance moves like the chain's: tx A takes the rent out, the end of the flow gives it back */
function harness(o: { balance: bigint; key?: { balance: bigint; locked: bigint }; feeOnFail?: bigint; budget?: Partial<BudgetConfig>; abuse?: Partial<AbuseConfig>; flowMs?: number; fail?: () => boolean; failWith?: () => string | null } ) {
  const clock = { t: 1_000_000, slot: 1_100n };
  // the key on chain (shared by every relayer instance of a test) and the rent this instance's own flows hold
  const key = o.key ?? { balance: o.balance, locked: 0n };
  let mine = 0n;
  const calls = { flows: 0, running: 0, maxConcurrent: 0, balanceReads: 0 };
  const logs: string[] = [];
  const relayer = createRelayer({
    endpoints: ['https://a.example'],
    transport: {
      runFlow: async () => {
        calls.flows++;
        calls.running++; calls.maxConcurrent = Math.max(calls.maxConcurrent, calls.running);
        key.balance -= PER_FLOW; key.locked += PER_FLOW; mine += PER_FLOW; // tx A
        try {
          await new Promise((r) => setTimeout(r, o.flowMs ?? 20));
          const m = o.fail?.() ? 'flow failed' : o.failWith?.();
          if (m) { key.balance -= o.feeOnFail ?? 0n; throw new Error(m); } // a failed flow's fees are gone
          return 'sig' + calls.flows;
        } finally {
          key.balance += PER_FLOW; key.locked -= PER_FLOW; mine -= PER_FLOW; // vp_vjs or close_per_flow
          calls.running--;
        }
      },
    },
    view: async () => view(clock.slot),
    verifyProof: () => true,
    rng: platformCsprng, epochSlots: 750n, store: new MemoryStore(), now: () => clock.t, sleep: async () => {},
    ratePerWindow: 1_000_000, ohttpPerWindow: 1_000_000, log: (l) => logs.push(l), bounds: BOUNDS,
    abuse: { ...DEFAULT_ABUSE, ...o.abuse },
    budget: {
      balance: async () => { calls.balanceReads++; return key.balance; },
      lockedRent: () => mine,
      // the chain's view of the key: its balance and the rent of every open buffer of the key, whichever instance holds it
      chainWorth: async () => key.balance + key.locked,
      perFlowLamports: PER_FLOW, floorLamports: 0n, maxWaitMs: 60_000,
      // a real wait: lets the running flows end; the test clock moves with it
      wait: async (ms) => { clock.t += ms; await new Promise((r) => setTimeout(r, 5)); },
      ...o.budget,
    },
  });
  return { relayer, calls, logs, clock, key };
}

describe('one fixed budget: solvency first, flows wait instead of failing', () => {
  it('a key that covers one flow at a time runs the second flow after the first gives its rent back (no failure, no shed)', async () => {
    const H = harness({ balance: 2n * SOL, flowMs: 30 });
    await H.relayer.submit('x', encodeSubmission(makeSub()));
    await H.relayer.submit('x', encodeSubmission(makeSub()));
    await H.relayer.idle();
    expect(H.calls.flows).toBe(2);
    expect(H.calls.maxConcurrent).toBe(1);
    expect(H.relayer.counters().flows.landed).toBe(2);
    expect(H.relayer.counters().shed.budget).toBe(0);
    expect(H.key.balance).toBe(2n * SOL); // every lamport of rent came back
  });

  it('16 SOL covers 12 flows at once at the measured per-flow need; the 13th waits and then lands', async () => {
    const H = harness({ balance: 16n * SOL, flowMs: 40, abuse: { maxRunning: 32 } });
    for (let i = 0; i < 13; i++) await H.relayer.submit('x', encodeSubmission(makeSub()));
    await H.relayer.idle();
    expect(H.calls.maxConcurrent).toBe(12);
    expect(H.calls.flows).toBe(13);
    expect(H.relayer.counters().flows.landed).toBe(13);
  });

  it('a key that can never cover a flow sends nothing: the flow is dropped as "budget" once the wait bound passes', async () => {
    const H = harness({ balance: 1n * SOL, budget: { maxWaitMs: 10_000 } });
    await H.relayer.submit('x', encodeSubmission(makeSub()));
    await H.relayer.idle();
    expect(H.calls.flows).toBe(0);
    expect(H.relayer.counters().shed.budget).toBe(1);
    expect(H.relayer.counters().flows.started).toBe(0); // nothing committed against the hourly caps either
  });

  it('a flow that waited for the budget is dropped as stale, with nothing sent, when its window can no longer land', async () => {
    const H = harness({ balance: 1n * SOL, budget: { maxWaitMs: 10_000_000 } });
    // every wait moves the chain 2,000 slots: t_hi 2,500 is behind after the first one
    const w = H.clock;
    const sub = makeSub();
    const R = createRelayer({
      endpoints: ['https://a.example'],
      transport: { runFlow: async () => { H.calls.flows++; return 'sig'; } },
      view: async () => view(w.slot), verifyProof: () => true, rng: platformCsprng, epochSlots: 750n, store: new MemoryStore(),
      now: () => w.t, sleep: async () => {}, ratePerWindow: 1_000_000, bounds: BOUNDS, log: (l) => H.logs.push(l),
      budget: { balance: async () => 1n * SOL, lockedRent: () => 0n, perFlowLamports: PER_FLOW, floorLamports: 0n, maxWaitMs: 10_000_000, wait: async (ms) => { w.t += ms; w.slot += 2_000n; } },
    });
    await R.submit('x', encodeSubmission(sub));
    await R.idle();
    expect(H.calls.flows).toBe(0);
    expect(H.logs.some((l) => l === 'refused: stale after budget wait')).toBe(true);
  });

  it('the floor stays liquid: 3 SOL with a 2 SOL floor runs nothing (3 - 1.241 < 2)', async () => {
    const H = harness({ balance: 3n * SOL, budget: { floorLamports: 2n * SOL, maxWaitMs: 5_000 } });
    await H.relayer.submit('x', encodeSubmission(makeSub()));
    await H.relayer.idle();
    expect(H.calls.flows).toBe(0);
    expect(H.relayer.counters().shed.budget).toBe(1);
  });

  it('the stop-loss: once the worth falls under it, nothing starts, whatever the balance covers', async () => {
    const H = harness({ balance: 14n * SOL, budget: { stopLossWorthLamports: 15n * SOL, maxWaitMs: 5_000 } });
    await H.relayer.submit('x', encodeSubmission(makeSub()));
    await H.relayer.idle();
    expect(H.calls.flows).toBe(0);
    expect(H.relayer.counters().shed.budget).toBe(1);
    expect(H.logs.some((l) => /stop-loss/.test(l))).toBe(true);
  });
});

describe('a daily net-loss cap: failed flows cannot drain the budget', () => {
  const cost = DEFAULT_ABUSE.flowCostLamports;
  it('with a cap of two failed flows, the third flow of the day is shed as "loss" with nothing sent; the next day it runs', async () => {
    const H = harness({ balance: 16n * SOL, fail: () => true, abuse: { lossLamportsPerDay: 2n * cost, breaker: { failures: 1_000, windowMs: 60_000, cooldownMs: 1 } } });
    for (let i = 0; i < 3; i++) { await H.relayer.submit('x', encodeSubmission(makeSub())); await H.relayer.idle(); }
    expect(H.calls.flows).toBe(2);
    expect(H.relayer.counters().shed.loss).toBe(1);
    expect(H.relayer.counters().lossToday).toBe(2n * cost);
    H.clock.t += 24 * 3_600_000;
    H.clock.slot += 216_000n; // a day of 400 ms slots: the next day's statement names the next day's window
    await H.relayer.submit('x', encodeSubmission(makeSub({ tLo: H.clock.slot - 100n, tHi: H.clock.slot + 1_400n }))); await H.relayer.idle();
    expect(H.calls.flows).toBe(3);
  });

  it('what landed flows earned (F - 2 kappa per flow, over their fees) pays for later failures the same day', async () => {
    let fail = false;
    const H = harness({ balance: 16n * SOL, fail: () => fail, abuse: { lossLamportsPerDay: 2n * cost, breaker: { failures: 1_000, windowMs: 60_000, cooldownMs: 1 } } });
    await H.relayer.submit('x', encodeSubmission(makeSub())); await H.relayer.idle(); // earns F - 2 kappa - cost
    fail = true;
    for (let i = 0; i < 4; i++) { await H.relayer.submit('x', encodeSubmission(makeSub())); await H.relayer.idle(); }
    const earned = F - 2n * KAPPA - cost; // 349,062 lamports at the defaults
    const allowedFails = (2n * cost + earned) / cost; // 3
    expect(BigInt(H.calls.flows - 1)).toBe(allowedFails);
    expect(H.relayer.counters().shed.loss).toBe(4 - Number(allowedFails));
  });
});

describe('idle(): the host can keep a detached flow alive until it ends', () => {
  it('resolves only after the admitted flow has landed', async () => {
    const H = harness({ balance: 16n * SOL, flowMs: 60 });
    await H.relayer.submit('x', encodeSubmission(makeSub()));
    expect(H.calls.flows === 0 || H.calls.running === 1).toBe(true);
    await H.relayer.idle();
    expect(H.calls.running).toBe(0);
    expect(H.relayer.counters().flows.landed).toBe(1);
  });
  it('resolves at once when nothing is in flight', async () => {
    const H = harness({ balance: 16n * SOL });
    await settle();
    await H.relayer.idle();
    expect(H.calls.flows).toBe(0);
  });
});

describe('a transient RPC failure on the relayer side is retried once by the relayer, not after the 2-minute landing wait of the wallet', () => {
  // WP10b l16, devnet 2026-10-05 18:12Z: "[relayer] flow failed: fetch failed", then the wallet waited out its landing
  // wait and re-proved: 195,434 ms for that payment. The relayer knows at once; the wallet only by timeout.
  it('"fetch failed" once: the relayer runs the flow again at once and it lands', async () => {
    let n = 0;
    const H = harness({ balance: 16n * SOL, failWith: () => (n++ === 0 ? 'fetch failed' : null) });
    await H.relayer.submit('x', encodeSubmission(makeSub())); await H.relayer.idle();
    expect(H.calls.flows).toBe(2);
    expect(H.relayer.counters().flows.landed).toBe(1);
    expect(H.logs.some((l) => l === 'retry: transient')).toBe(true);
  });
  it('only once: a second transient failure is final (no loop)', async () => {
    const H = harness({ balance: 16n * SOL, failWith: () => 'fetch failed' });
    await H.relayer.submit('x', encodeSubmission(makeSub())); await H.relayer.idle();
    expect(H.calls.flows).toBe(2);
    expect(H.relayer.counters().flows.failed).toBe(2);
  });
  it('a program error (a spent nullifier, a refused proof) is never retried', async () => {
    const H = harness({ balance: 16n * SOL, failWith: () => 'Transaction simulation failed: custom program error: 0x1771' });
    await H.relayer.submit('x', encodeSubmission(makeSub())); await H.relayer.idle();
    expect(H.calls.flows).toBe(1);
  });
});

describe('a reset connection on the view read does not drop the submission', () => {
  // WP10b litesvm b18: "[relayer] error: fetch failed (ECONNRESET read ECONNRESET)" three times, the payment never ran
  it('one ECONNRESET on the view: the relayer reads again and the flow runs', async () => {
    let n = 0; let flows = 0;
    const R = createRelayer({
      endpoints: ['https://a.example'],
      transport: { runFlow: async () => { flows++; return 'sig'; } },
      view: async () => { if (n++ === 0) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET', message: 'read ECONNRESET' } }); return view(1_100n); },
      verifyProof: () => true, rng: platformCsprng, epochSlots: 750n, store: new MemoryStore(), now: () => 1_000_000, sleep: async () => {},
      ratePerWindow: 1_000_000, bounds: BOUNDS,
    });
    await R.submit('x', encodeSubmission(makeSub()));
    await R.idle();
    expect(flows).toBe(1);
  });
});

describe('the lifetime loss bound holds across relayer instances: it is read from the chain, not kept in memory', () => {
  // verify:wp10b (v06-restart-repro): the day cap lives in one process; a restarted relayer, or a second serverless
  // instance on the same key, admitted the whole cap again. The stop-loss reads the key's worth from the chain.
  const cost = DEFAULT_ABUSE.flowCostLamports;
  const opts = (key: { balance: bigint; locked: bigint }, stop: bigint) => ({
    balance: 0n, key, feeOnFail: cost, fail: () => true,
    abuse: { lossLamportsPerDay: 2n * cost, breaker: { failures: 1_000, windowMs: 60_000, cooldownMs: 1 } },
    budget: { stopLossWorthLamports: stop, maxWaitMs: 5_000 },
  });
  it('a fresh relayer on the same key and day stays within the bound: 2 failed flows in all, not 2 per instance', async () => {
    const key = { balance: 16n * SOL, locked: 0n };
    const stop = 16n * SOL - 2n * cost;
    const A = harness(opts(key, stop));
    for (let i = 0; i < 3; i++) { await A.relayer.submit('x', encodeSubmission(makeSub())); await A.relayer.idle(); }
    const B = harness(opts(key, stop)); // the restart: a new process, a new day cap, the same key
    for (let i = 0; i < 3; i++) { await B.relayer.submit('x', encodeSubmission(makeSub())); await B.relayer.idle(); }
    expect(A.calls.flows + B.calls.flows).toBe(2);
    expect(key.balance).toBeGreaterThanOrEqual(stop);
    expect(B.logs.some((l) => /stop-loss/.test(l))).toBe(true);
  });
  it('flows running at once each reserve their fees under the bound: 4 at once on a 2-flow bound start only 2', async () => {
    const key = { balance: 16n * SOL, locked: 0n };
    const stop = 16n * SOL - 2n * cost;
    const H = harness({ ...opts(key, stop), flowMs: 40 });
    for (let i = 0; i < 4; i++) await H.relayer.submit('x', encodeSubmission(makeSub()));
    await H.relayer.idle();
    expect(H.calls.flows).toBe(2);
    expect(key.balance).toBeGreaterThanOrEqual(stop);
  });
  it('the rent another instance holds in an open buffer counts in the worth: no false stop while it runs', async () => {
    const key = { balance: 16n * SOL, locked: 0n };
    const mk = () => harness({ balance: 0n, key, flowMs: 60, budget: { stopLossWorthLamports: 15n * SOL, maxWaitMs: 5_000 } });
    const A = mk(); const B = mk();
    await A.relayer.submit('x', encodeSubmission(makeSub()));
    for (let i = 0; i < 500 && key.locked === 0n; i++) await settle(1); // A's tx A has landed: 1.24 SOL sits in A's buffer, not in B's book
    expect(key.locked).toBe(PER_FLOW);
    await B.relayer.submit('x', encodeSubmission(makeSub()));
    await Promise.all([A.relayer.idle(), B.relayer.idle()]);
    expect(A.calls.flows + B.calls.flows).toBe(2);
    expect(B.relayer.counters().shed.budget).toBe(0);
  });
  it('a chain worth that cannot be read stops the flow (fail closed): nothing is sent, shed as "budget"', async () => {
    const H = harness({ balance: 16n * SOL, budget: { stopLossWorthLamports: 1n * SOL, maxWaitMs: 3_000, chainWorth: async () => { throw new Error('getProgramAccounts: 503'); } } });
    await H.relayer.submit('x', encodeSubmission(makeSub())); await H.relayer.idle();
    expect(H.calls.flows).toBe(0);
    expect(H.relayer.counters().shed.budget).toBe(1);
  });
  it('the operator defaults: the stop-loss is on, the budget 16 SOL and the lifetime loss 1 SOL unless set', () => {
    expect(budgetFromEnv({}).stopLossWorthLamports).toBe(15n * SOL);
    expect(budgetFromEnv({ P01_V2_BUDGET_LAMPORTS: '5000000000', P01_V2_MAX_LOSS_LAMPORTS: '500000000' }).stopLossWorthLamports).toBe(4_500_000_000n);
    expect(budgetFromEnv({ P01_V2_STOP_LOSS_LAMPORTS: '3000000000' }).stopLossWorthLamports).toBe(3n * SOL);
    expect(() => budgetFromEnv({ P01_V2_BUDGET_LAMPORTS: '1', P01_V2_MAX_LOSS_LAMPORTS: '2' })).toThrow();
    expect(() => budgetFromEnv({ P01_V2_STOP_LOSS_LAMPORTS: '0' })).toThrow(/cannot be turned off/);
  });
});

describe('the budget gate fails closed on an RPC error (verify:wp10b mutant I8)', () => {
  it('balance() throws: no flow starts, and the flow is shed as "budget" once the wait bound passes', async () => {
    const H = harness({ balance: 16n * SOL, budget: { maxWaitMs: 4_000, balance: async () => { throw new Error('failed to get balance of account: 503 Service Unavailable'); } } });
    await H.relayer.submit('x', encodeSubmission(makeSub())); await H.relayer.idle();
    expect(H.calls.flows).toBe(0);
    expect(H.relayer.counters().shed.budget).toBe(1);
    expect(H.relayer.counters().flows.started).toBe(0);
  });
  it('verify (perf-2026-10-10 overlap): balance() and the chain worth both fail: no flow starts, shed as "budget", no unhandled rejection', async () => {
    const seen: unknown[] = [];
    const h = (e: unknown) => { seen.push(e); };
    process.on('unhandledRejection', h);
    try {
      const H = harness({ balance: 16n * SOL, budget: { maxWaitMs: 3_000, stopLossWorthLamports: 1n * SOL, balance: async () => { throw new Error('failed to get balance of account: 503'); }, chainWorth: async () => { throw new Error('getProgramAccounts: 503'); } } });
      await H.relayer.submit('x', encodeSubmission(makeSub())); await H.relayer.idle();
      await new Promise((r) => setTimeout(r, 50));
      expect(H.calls.flows).toBe(0);
      expect(H.relayer.counters().shed.budget).toBe(1);
      expect(seen).toEqual([]);
    } finally {
      process.off('unhandledRejection', h);
    }
  });
});

describe('the transient retry keeps every guard (verify:wp10b mutants I10, I12, I13, I16)', () => {
  const cost = DEFAULT_ABUSE.flowCostLamports;
  it('I12: a statement gone stale during the first run is not sent again (its fees would be lost)', async () => {
    let H: ReturnType<typeof harness> | null = null;
    // the first run fails after the chain moved past t_hi - stage - margin (2,500 - 10 - 20): 600 s = 1,500 slots
    H = harness({ balance: 16n * SOL, failWith: () => { H!.clock.t += 600_000; H!.clock.slot += 1_500n; return 'fetch failed'; } });
    await H.relayer.submit('x', encodeSubmission(makeSub())); await H.relayer.idle();
    expect(H.calls.flows).toBe(1);
    expect(H.logs.some((l) => l === 'refused: stale before retry')).toBe(true);
  });
  it('I13: the retry passes the admission caps again (a day loss cap of one flow sheds it as "loss")', async () => {
    const H = harness({ balance: 16n * SOL, failWith: () => 'fetch failed', abuse: { lossLamportsPerDay: 1n * cost } });
    await H.relayer.submit('x', encodeSubmission(makeSub())); await H.relayer.idle();
    expect(H.calls.flows).toBe(1);
    expect(H.relayer.counters().shed.loss).toBe(1);
  });
  it('I13: the retry passes the hourly cap again (one flow per hour sheds it as "hourly")', async () => {
    const H = harness({ balance: 16n * SOL, failWith: () => 'fetch failed', abuse: { flowsPerHour: 1 } });
    await H.relayer.submit('x', encodeSubmission(makeSub())); await H.relayer.idle();
    expect(H.calls.flows).toBe(1);
    expect(H.relayer.counters().shed.hourly).toBe(1);
  });
  it('I10: a program error whose text also carries a transient-looking number is never retried', async () => {
    for (const m of ['Transaction simulation failed: custom program error: 0x1772 at slot 507429001', 'InstructionError [3, Custom 503]']) {
      const H = harness({ balance: 16n * SOL, failWith: () => m });
      await H.relayer.submit('x', encodeSubmission(makeSub())); await H.relayer.idle();
      expect(H.calls.flows).toBe(1);
    }
  });
  it('a status code is matched as a whole number only: 429 inside a slot or a signature is not a rate limit', async () => {
    const H = harness({ balance: 16n * SOL, failWith: () => 'Transaction 5h3k429Xy4504qQ at slot 3504291 failed: account in use' });
    await H.relayer.submit('x', encodeSubmission(makeSub())); await H.relayer.idle();
    expect(H.calls.flows).toBe(1);
  });
  it('I16: a view error that is not transient is read once, not retried', async () => {
    let reads = 0; let flows = 0;
    const R = createRelayer({
      endpoints: ['https://a.example'],
      transport: { runFlow: async () => { flows++; return 'sig'; } },
      view: async () => { reads++; throw new Error('account not found: pool config'); },
      verifyProof: () => true, rng: platformCsprng, epochSlots: 750n, store: new MemoryStore(), now: () => 1_000_000, sleep: async () => {},
      ratePerWindow: 1_000_000, bounds: BOUNDS,
    });
    await R.submit('x', encodeSubmission(makeSub()));
    await R.idle();
    expect(reads).toBe(1);
    expect(flows).toBe(0);
  });
});

describe('perf-2026-10-10: the stop-loss chain worth is read with the balance, not after it', () => {
  it('the chain worth read starts before the balance answers; the decision is the same', async () => {
    const order: string[] = [];
    const H = harness({
      balance: 2n * SOL, flowMs: 5,
      budget: {
        stopLossWorthLamports: SOL / 2n,
        balance: async () => { order.push('balance asked'); await new Promise((r) => setTimeout(r, 20)); order.push('balance answered'); return 2n * SOL; },
        chainWorth: async () => { order.push('worth asked'); return 2n * SOL; },
      },
    });
    await H.relayer.submit('x', encodeSubmission(makeSub()));
    await H.relayer.idle();
    expect(H.calls.flows).toBe(1);
    expect(order.indexOf('worth asked')).toBeLessThan(order.indexOf('balance answered'));
  });
});
