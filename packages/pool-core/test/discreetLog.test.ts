/**
 * I1 (plan review 2026-10-19): the hand-over time of a discreet exit is what its random release hides from the payer
 * (linkChecks.ts), and Railway keeps the worker's process logs 90 days with no way to delete them. The relayer printed
 * "queued: discreet" at every hand-over (and the release lines of the same job). Now nothing on the discreet path writes
 * a per-event line: the hand-over, its refusals and the release are counted, aggregate only.
 */
import { describe, expect, it } from 'vitest';
import { createRelayer, encodeSubmission, type RelayerPoolView, type Submission } from '../src/relayer/index.js';
import { computeExt, encodeStatement, type Statement } from '../src/vjs.js';
import { F, PROOF_BYTES_V61, RECORD_BYTES } from '../src/constants.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { MemoryStore } from '../src/vault.js';

const POOL = new Uint8Array(32).fill(7);
const rb = (n: number) => randomBytes(platformCsprng, n);

function makeSub(over: Partial<Statement> = {}, mode: 'immediate' | 'discreet' = 'discreet'): Submission {
  const records: [Uint8Array, Uint8Array] = [rb(RECORD_BYTES), rb(RECORD_BYTES)];
  const recipient = new Uint8Array(32);
  const st: Statement = {
    root: rb(32), nf1: rb(32), nf2: rb(32), cm1: rb(32), cm2: rb(32),
    a: 0n, vOut: 0n, fee: F, cNote: 10_000_000_000n, bDep: 10n, bExit: 10n, tLo: 1_000n, tHi: 3_000n,
    pk: new Uint8Array(40), ext: new Uint8Array(32), vMin: 2_000_000n, g: 0n, era: 0n, ...over,
  };
  st.ext = computeExt(POOL, recipient, records[0], records[1], st.era, st.g);
  return { mode, kind: 'real', statement: encodeStatement(st), proof: rb(PROOF_BYTES_V61), records, recipient };
}

function view(over: Partial<RelayerPoolView> = {}): RelayerPoolView {
  return {
    era: 0n, nullifiers: new Set(), epoch: { payouts: 0n, fees: 0n, L_out: 100_000_000_000n, L_fee: 1_000_000_000n },
    inFlight: [], queueFree: 64, currentTreeRoom: 1_000, nextTreeOpen: false, canOpenNextTree: true,
    slot: 1_100n, stageSlots: 10n, marginSlots: 20n, pool: POOL, ...over,
  };
}

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };

function harness(o: { view?: () => RelayerPoolView; fail?: boolean; maxDiscreetStored?: number; broke?: boolean } = {}) {
  const logs: string[] = [];
  const flows: Submission[] = [];
  let v = o.view ?? (() => view());
  const relayer = createRelayer({
    endpoints: ['https://a.example'],
    transport: { runFlow: async (s) => { flows.push(s); if (o.fail) throw new Error('Blockhash not found'); return 'sig' + flows.length; } },
    view: async () => v(), verifyProof: () => true, rng: platformCsprng, epochSlots: 750n, store: new MemoryStore(),
    now: () => 0, sleep: async () => {}, rateWindowMs: 60_000, ratePerWindow: 100, log: (l) => logs.push(l),
    abuse: o.maxDiscreetStored !== undefined ? { maxDiscreetStored: o.maxDiscreetStored } : undefined,
    // a key below its floor: a flow waits for the budget, then is shed
    budget: o.broke ? { balance: async () => 0n, lockedRent: () => 0n, perFlowLamports: 1n, floorLamports: 1n, maxWaitMs: 0, wait: async () => {} } : undefined,
  });
  return { relayer, logs, flows, setView: (f: () => RelayerPoolView) => { v = f; } };
}

describe('I1: the discreet path writes no per-event line', () => {
  it('a discreet hand-over and its release log nothing; both are counted; an immediate payment still logs its landing', async () => {
    const H = harness();
    await H.relayer.submit('ip', encodeSubmission(makeSub()));
    await settle();
    expect(H.logs).toEqual([]);
    expect(H.relayer.counters().discreet).toEqual({ stored: 1, released: 0, late: 0, window: 0, refusedAtRelease: 0 });
    await H.relayer.tick(3_000n);
    expect(H.flows.length).toBe(1);
    expect(H.logs).toEqual([]);
    expect(H.relayer.counters().discreet).toEqual({ stored: 1, released: 1, late: 0, window: 0, refusedAtRelease: 0 });
    expect(H.relayer.counters().flows.landed).toBe(1);
    // the immediate path is not changed by this
    await H.relayer.submit('ip', encodeSubmission(makeSub({}, 'immediate')));
    await settle();
    expect(H.logs).toEqual(['landed: sig2']);
  });

  it('a release whose flow fails, and its retry, log nothing either (the failures are counted)', async () => {
    const H = harness({ fail: true });
    await H.relayer.submit('ip', encodeSubmission(makeSub()));
    await settle();
    await H.relayer.tick(3_000n);
    expect(H.flows.length).toBe(2); // the transient failure ran once more
    expect(H.logs).toEqual([]);
    expect(H.relayer.counters().flows.failed).toBe(2);
  });

  it('a release the budget sheds logs nothing (the same shed of an immediate payment is logged)', async () => {
    const H = harness({ broke: true });
    await H.relayer.submit('ip', encodeSubmission(makeSub()));
    await settle();
    await H.relayer.tick(3_000n);
    expect(H.flows.length).toBe(0);
    expect(H.logs).toEqual([]);
    expect(H.relayer.counters().shed.budget).toBe(1);
    await H.relayer.submit('ip', encodeSubmission(makeSub({}, 'immediate')));
    await settle();
    expect(H.logs).toEqual(['shed: budget']);
  });

  it('the refusals on the discreet path (late, no window, full, refused at release) log nothing and are counted', async () => {
    const late = harness({ view: () => view({ slot: 1_800n }) });
    await late.relayer.submit('ip', encodeSubmission(makeSub()));
    const narrow = harness();
    await narrow.relayer.submit('ip', encodeSubmission(makeSub({ tHi: 1_770n })));
    const full = harness({ maxDiscreetStored: 1 });
    await full.relayer.submit('ip', encodeSubmission(makeSub()));
    await full.relayer.submit('ip', encodeSubmission(makeSub()));
    await settle();
    // a release that no longer passes the checks at its slot (its nullifier landed meanwhile)
    const gone = harness();
    const sub = makeSub();
    await gone.relayer.submit('ip', encodeSubmission(sub));
    await settle();
    const nf1 = Buffer.from(sub.statement.slice(32, 64)).toString('hex');
    gone.setView(() => view({ nullifiers: new Set([nf1]) }));
    expect(await gone.relayer.tick(3_000n)).toEqual([]);
    for (const H of [late, narrow, full, gone]) expect(H.logs).toEqual([]);
    expect(late.relayer.counters().discreet.late).toBe(1);
    expect(narrow.relayer.counters().discreet.window).toBe(1);
    expect(full.relayer.counters().shed['discreet-full']).toBe(1);
    expect(gone.relayer.counters().discreet.refusedAtRelease).toBe(1);
    expect(gone.flows.length).toBe(0);
  });
});
