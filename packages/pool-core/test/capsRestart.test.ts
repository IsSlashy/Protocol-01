/**
 * Audit 2026-12-04 (R-13): the "per day" caps lived in memory, so a restart of the relayer (a crash, a redeploy, a
 * scale-down) started them from zero: the day's net-loss cap, the hour's flow and float caps (relayer/guards.ts) and
 * the crank's daily refill cap (server/crank.ts). They are now kept in the relayer's store and taken back at start.
 */
import { describe, expect, it } from 'vitest';
import type { Connection, Keypair, TransactionInstruction } from '@solana/web3.js';
import { Keypair as Kp } from '@solana/web3.js';
import { ADMISSION_CAPS_KEY, createAdmission, DEFAULT_ABUSE, type AbuseConfig } from '../src/relayer/guards.js';
import { createRelayer, encodeSubmission, type RelayerPoolView, type Submission } from '../src/relayer/index.js';
import { computeExt, encodeStatement, type Statement } from '../src/vjs.js';
import { F, PROOF_BYTES_V61, RECORD_BYTES } from '../src/constants.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { MemoryStore } from '../src/vault.js';
import { createCrank, CRANK_REFILL_KEY } from '../src/server/crank.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;
const cost = DEFAULT_ABUSE.flowCostLamports;
const text = (v: Uint8Array | undefined) => (v ? JSON.parse(new TextDecoder().decode(v)) as Record<string, unknown> : undefined);

describe('R-13: the admission caps survive a restart', () => {
  const cfg = (o: Partial<AbuseConfig> = {}): AbuseConfig => ({ ...DEFAULT_ABUSE, lossLamportsPerDay: 2n * cost, ...o });

  it('two failed flows reach a two-flow loss cap; after a restart the same day the next flow is still shed as "loss"', async () => {
    const store = new MemoryStore();
    const clock = { t: 10 * DAY + 5 * HOUR };
    const a = createAdmission(cfg(), () => clock.t);
    expect(await a.restore(store)).toBe('none');
    for (let i = 0; i < 2; i++) { expect(a.commit()).toBeNull(); a.outcome(false); }
    expect(a.commit()).toBe('loss');
    await a.capsSaved();

    clock.t += 2 * HOUR; // the restart, later the same day
    const b = createAdmission(cfg(), () => clock.t);
    expect(await b.restore(store)).toBe('restored');
    expect(b.counters().lossToday).toBe(2n * cost);
    expect(b.commit()).toBe('loss');
    expect(b.counters().shed.loss).toBe(1);

    clock.t += DAY; // the next day: the record counts nothing
    const d = createAdmission(cfg(), () => clock.t);
    expect(await d.restore(store)).toBe('other-day');
    expect(d.counters().lossToday).toBe(0n);
    expect(d.commit()).toBeNull();
  });

  it('a landed flow\'s margin is kept too: the day\'s net loss is taken back with its sign', async () => {
    const store = new MemoryStore();
    const clock = { t: 3 * DAY };
    const a = createAdmission(cfg({ flowEarnLamports: cost + 1_000n }), () => clock.t);
    await a.restore(store);
    expect(a.commit()).toBeNull();
    a.outcome(true);
    await a.capsSaved();
    const b = createAdmission(cfg(), () => clock.t);
    await b.restore(store);
    expect(b.counters().lossToday).toBe(-1_000n);
  });

  it('the hour\'s flow and float caps are taken back in the same hour only; the day\'s loss in the same day', async () => {
    const store = new MemoryStore();
    const clock = { t: 20 * DAY + 7 * HOUR + 1_000 };
    const a = createAdmission(cfg({ flowsPerHour: 2, lossLamportsPerDay: 100n * cost }), () => clock.t);
    await a.restore(store);
    expect(a.commit()).toBeNull();
    expect(a.commit()).toBeNull();
    a.outcome(false);
    await a.capsSaved();

    const b = createAdmission(cfg({ flowsPerHour: 2, lossLamportsPerDay: 100n * cost }), () => clock.t);
    await b.restore(store);
    expect(b.counters().floatCommitted).toBe(2n * cost);
    expect(b.commit()).toBe('hourly');

    clock.t += HOUR; // the next hour of the same day
    const c = createAdmission(cfg({ flowsPerHour: 2, lossLamportsPerDay: 100n * cost }), () => clock.t);
    expect(await c.restore(store)).toBe('restored');
    expect(c.counters().floatCommitted).toBe(0n);
    expect(c.counters().lossToday).toBe(cost);
    expect(c.commit()).toBeNull();
  });

  it('flows in flight at the stop (committed, no outcome yet) still count in the hour after the restart', async () => {
    const store = new MemoryStore();
    const clock = { t: 30 * DAY + 2 * HOUR };
    const a = createAdmission(cfg({ flowsPerHour: 2 }), () => clock.t);
    await a.restore(store);
    expect(a.commit()).toBeNull();
    expect(a.commit()).toBeNull();
    await a.capsSaved(); // the process stops here, both flows still running
    const b = createAdmission(cfg({ flowsPerHour: 2 }), () => clock.t);
    await b.restore(store);
    expect(b.commit()).toBe('hourly');
  });

  it('every change is written: the record holds the latest state, even when the writes were asked in a burst', async () => {
    const store = new MemoryStore();
    const clock = { t: 5 * DAY };
    const a = createAdmission(cfg({ lossLamportsPerDay: 1_000n * cost }), () => clock.t);
    await a.restore(store);
    for (let i = 0; i < 7; i++) { a.commit(); a.outcome(false); }
    await a.capsSaved();
    const rec = text(await store.get(ADMISSION_CAPS_KEY))!;
    expect(rec.lossDay).toBe((7n * cost).toString());
    expect(rec.flowsHour).toBe(7);
    expect(rec.day).toBe(5);
  });

  it('an unreadable record counts nothing and is overwritten by a readable one; a second restore changes nothing', async () => {
    const store = new MemoryStore();
    await store.put(ADMISSION_CAPS_KEY, new TextEncoder().encode('{"day":"x"'));
    const clock = { t: 9 * DAY };
    const a = createAdmission(cfg(), () => clock.t);
    expect(await a.restore(store)).toBe('unreadable');
    expect(a.counters().lossToday).toBe(0n);
    await a.capsSaved();
    expect(text(await store.get(ADMISSION_CAPS_KEY))!.day).toBe(9);
    a.commit(); a.outcome(false);
    expect(await a.restore(store)).toBe('already');
    expect(a.counters().lossToday).toBe(cost);
  });
});

// ---- the relayer: resume() takes the caps back before any job ---------------------------------------------------

const POOL = new Uint8Array(32).fill(7);
const rb = (n: number) => randomBytes(platformCsprng, n);
const BOUNDS = { cNote: 10_000_000_000n, vMin: 2_250_000n, vExit: 1_600_000n, windowSlots: 1_500n };
function makeSub(): Submission {
  const records: [Uint8Array, Uint8Array] = [rb(RECORD_BYTES), rb(RECORD_BYTES)];
  const recipient = new Uint8Array(32);
  const st: Statement = {
    root: rb(32), nf1: rb(32), nf2: rb(32), cm1: rb(32), cm2: rb(32),
    a: 0n, vOut: 0n, fee: F, cNote: BOUNDS.cNote, bDep: 10n, bExit: 10n, tLo: 1_000n, tHi: 2_500n,
    pk: new Uint8Array(40), ext: new Uint8Array(32), vMin: BOUNDS.vMin, g: 0n, era: 0n,
  };
  st.ext = computeExt(POOL, recipient, records[0], records[1], st.era, st.g);
  return { mode: 'immediate', kind: 'real', statement: encodeStatement(st), proof: rb(PROOF_BYTES_V61), records, recipient };
}
const view = (): RelayerPoolView => ({
  era: 0n, nullifiers: new Set(), epoch: { payouts: 0n, fees: 0n, L_out: 100_000_000_000n, L_fee: 1_000_000_000n },
  inFlight: [], queueFree: 4_096, currentTreeRoom: 100_000, nextTreeOpen: false, canOpenNextTree: true,
  slot: 1_100n, stageSlots: 10n, marginSlots: 20n, pool: POOL,
});
function relayerOn(store: MemoryStore, clock: { t: number }) {
  let flows = 0;
  const logs: string[] = [];
  const relayer = createRelayer({
    endpoints: ['https://a.example'],
    // a transient-looking failure that is not retried: a program error of the pool transaction would quarantine
    transport: { runFlow: async () => { flows++; throw new Error('simulated: the pool transaction failed'); } },
    view: async () => view(), verifyProof: () => true,
    rng: platformCsprng, epochSlots: 750n, store, now: () => clock.t, sleep: async () => {}, slotMs: Number.POSITIVE_INFINITY,
    ratePerWindow: 1_000_000, ohttpPerWindow: 1_000_000, log: (l) => logs.push(l), bounds: BOUNDS,
    abuse: { ...DEFAULT_ABUSE, lossLamportsPerDay: 2n * cost, breaker: { failures: 1_000, windowMs: 60_000, cooldownMs: 1 } },
  });
  return { relayer, logs, flows: () => flows };
}

describe('R-13 through the relayer: a restarted worker keeps the day\'s loss', () => {
  it('two failed flows, a restart (resume) the same day: the third flow is shed as "loss" and runs nothing', async () => {
    const store = new MemoryStore();
    const clock = { t: 40 * DAY + 3 * HOUR };
    const A = relayerOn(store, clock);
    await A.relayer.resume();
    for (let i = 0; i < 2; i++) { await A.relayer.submit('x', encodeSubmission(makeSub())); await A.relayer.idle(); }
    expect(A.flows()).toBe(2);
    expect(A.relayer.counters().lossToday).toBe(2n * cost);
    await new Promise((r) => setTimeout(r, 0));

    clock.t += HOUR;
    const B = relayerOn(store, clock);
    await B.relayer.resume();
    expect(B.logs).toContain('admission: the stored caps of this hour and day: restored');
    expect(B.relayer.counters().lossToday).toBe(2n * cost);
    await B.relayer.submit('x', encodeSubmission(makeSub()));
    await B.relayer.idle();
    expect(B.flows()).toBe(0);
    expect(B.relayer.counters().shed.loss).toBe(1);
  });
});

// ---- the crank refill --------------------------------------------------------------------------------------------

function crankOn(store: MemoryStore | undefined, clock: { t: number }, o: { balance: bigint; failSend?: boolean; onSend?: () => Promise<void> }) {
  const sent: bigint[] = [];
  const conn = { getBalance: async () => Number(o.balance), getAccountInfo: async () => null } as unknown as Connection;
  const crank = createCrank({
    conn, crank: Kp.generate(), era: 0n, now: () => clock.t, store,
    send: async (ixs: TransactionInstruction[], _s: Keypair[]) => {
      await o.onSend?.();
      if (o.failSend) throw new Error('simulated: send failed');
      sent.push(ixs[0].data.readBigUInt64LE(4));
      return 'sig';
    },
    refill: { from: Kp.generate(), minLamports: 20_000_000n, targetLamports: 50_000_000n, maxPerDayLamports: 50_000_000n, fund: async () => true },
  });
  // tick refills, then reads the pool config, which this fake connection does not have: the refill is all it does
  const tick = () => crank.tick().catch(() => {});
  return { crank, sent, tick };
}

describe('R-13: the crank\'s daily refill cap survives a restart', () => {
  it('49,000,000 refilled, a restart the same day: the next refill is capped at the 1,000,000 left, not 49,000,000 again', async () => {
    const store = new MemoryStore();
    const clock = { t: 70 * DAY + HOUR };
    const a = crankOn(store, clock, { balance: 1_000_000n });
    await a.tick();
    expect(a.sent).toEqual([49_000_000n]);
    const b = crankOn(store, clock, { balance: 1_000_000n });
    await b.tick();
    expect(b.sent).toEqual([1_000_000n]);
    expect(b.crank.refilledToday()).toBe(50_000_000n);
    clock.t += DAY;
    const c = crankOn(store, clock, { balance: 1_000_000n });
    await c.tick();
    expect(c.sent).toEqual([49_000_000n]);
  });

  it('the total is written before the transfer is sent, and taken back when the send throws', async () => {
    const store = new MemoryStore();
    const clock = { t: 80 * DAY };
    let seen: Record<string, unknown> | undefined;
    const a = crankOn(store, clock, { balance: 1_000_000n, failSend: true, onSend: async () => { seen = text(await store.get(CRANK_REFILL_KEY)); } });
    await a.tick();
    expect(seen).toEqual({ day: 80, today: '49000000' });
    expect(text(await store.get(CRANK_REFILL_KEY))).toEqual({ day: 80, today: '0' });
    expect(a.crank.refilledToday()).toBe(0n);
  });

  it('without a store it behaves as before: the total is the process\'s own', async () => {
    const clock = { t: 90 * DAY };
    const a = crankOn(undefined, clock, { balance: 1_000_000n });
    await a.tick();
    const b = crankOn(undefined, clock, { balance: 1_000_000n });
    await b.tick();
    expect([a.sent, b.sent]).toEqual([[49_000_000n], [49_000_000n]]);
  });
});
