/**
 * ops-2026-11-03 (plan review C6): the worker's liveness watchdog. The threshold follows from E, W, the crank's
 * keep-alive K = E + H and the relayer headroom H; one alert per incident, one recovery line, an optional webhook
 * whose URL never reaches a log.
 */
import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import {
  conditions, createIncidents, createWatchdog, DEFAULT_WATCH, eventLine, thresholds, watchdogFromEnv, webhookBody,
  type WatchConfig, type WatchSample,
} from '../src/server/watchdog.js';
import { planCheckpoint, type CrankGrid } from '../src/server/crank.js';
import { pdas } from '../src/chain/ix.js';
import { u64le } from '../src/felt.js';
import { mulberry32 } from './crankSim.js';

const RAILWAY: WatchConfig = { ...DEFAULT_WATCH, headroomSlots: 300n };
const S: WatchSample = { slot: 10_000n, lastCheckpointSlot: 10_000n, checkpointCount: 10n, E: 750n, W: 2_250n, queueHead: 5n, queueTail: 5n, limEpoch: 0n, limPay: 0n, lOut: 100_000_000_000n };

describe('the stale threshold', () => {
  it('is W - K + E/5 = 1,350 slots, 600 before the relayer refuses new payments at W - H = 1,950 (launch values, H 300)', () => {
    expect(thresholds(S, RAILWAY)).toEqual({ staleSlots: 1_350n, refuseSlots: 1_950n, leadSlots: 600n, queueStallSlots: 150n });
    // the derivation K = E + H: the crank's default keep-alive is exactly the mirror lag plus the Railway headroom
    expect(DEFAULT_WATCH.keepAliveSlots).toBe(S.E + RAILWAY.headroomSlots);
    // W = 2E is the other value the program accepts (mod.rs validate_params): the lead stays E - M
    const t2 = thresholds({ E: 750n, W: 1_500n }, RAILWAY);
    expect(t2.refuseSlots - t2.staleSlots).toBe(600n);
    expect(thresholds(S, { ...RAILWAY, marginSlots: 60n }).staleSlots).toBe(1_260n);
  });

  it('opens at one slot past the threshold, never before the first row of an era', () => {
    expect(conditions({ ...S, slot: S.lastCheckpointSlot + 1_350n }, null, RAILWAY).checkpoint).toBeNull();
    expect(conditions({ ...S, slot: S.lastCheckpointSlot + 1_351n }, null, RAILWAY).checkpoint).toMatch('1351 slots old');
    expect(conditions({ ...S, slot: 99_999n, checkpointCount: 0n }, null, RAILWAY).checkpoint).toBeNull();
  });

  it('a healthy crank never trips it: 2,000,000 slots of the worker crank (grid, tick 10 slots, landing 2 to 4) with random deposits; a stopped crank trips it once, at least 525 slots before payments stop', () => {
    const grid: CrankGrid = { firstSlot: 0n, slots: 750n, aimSlots: 60n, lateSlots: 20n, snapSlots: 375n };
    const rng = mulberry32(5);
    const inc = createIncidents(RAILWAY);
    let last = 1_000n; let rowCount = 0n; let leaves = 0n; const stopAt = 1_900_000n;
    let alerts: bigint[] = []; let nextDeposit = 1_000n + BigInt(Math.floor(rng() * 3_000));
    let landAt: bigint | null = null; let rows = 0; let maxAge = 0n;
    for (let s = 1_000n; s < 2_000_000n; s++) {
      if (s === nextDeposit) { leaves++; nextDeposit = s + 30n + BigInt(Math.floor(rng() * 5_000)); }
      if (landAt !== null && s >= landAt) { if (s < stopAt && landAt - last > maxAge) maxAge = landAt - last; last = landAt; rowCount = leaves; landAt = null; rows++; }
      if (s < stopAt && landAt === null && s % 10n === 0n) {
        const p = planCheckpoint({ slot: s - 1n, lastCheckpointSlot: last, E: 750n, W: 2_250n, keepAliveSlots: 1_050n, rowTree: 0n, rowCount, curTree: 0n, curLeaves: leaves, grid });
        if (s - 1n >= p.at) landAt = s + 2n + BigInt(Math.floor(rng() * 3));
      }
      // the watchdog samples every 75 slots (30 s at 400 ms)
      if (s % 75n === 0n) {
        const sample = { ...S, slot: s, lastCheckpointSlot: last };
        for (const e of inc.step(sample, conditions(sample, inc.headSince(sample), RAILWAY))) if (e.state === 'alert') alerts.push(e.slot);
      }
    }
    // the crank really ran: between one row per W - K and one per E, and no row ever older than W - K plus its delay
    expect(rows).toBeGreaterThan(1_899_000 / 1_215);
    expect(rows).toBeLessThan(1_899_000 / 750);
    expect(maxAge).toBeLessThanOrEqual(1_215n);
    console.log(`[watchdog] healthy crank: ${rows} rows, oldest gap ${maxAge} slots, alert threshold 1350`);
    expect(alerts.length).toBe(1);
    const lastRow = last;
    expect(alerts[0] - lastRow).toBeGreaterThan(1_350n);
    // alerted with at least the lead less one sample period before the relayer refuses (W - H = 1,950)
    expect(lastRow + 1_950n - alerts[0]).toBeGreaterThanOrEqual(525n);
    alerts = [];
  });
});

describe('one alert per incident', () => {
  const step = (inc: ReturnType<typeof createIncidents>, s: WatchSample) => inc.step(s, conditions(s, inc.headSince(s), RAILWAY));

  it('a stale row: one alert, silence while it lasts, one recovery two clean samples after a new row', () => {
    const inc = createIncidents(RAILWAY);
    const ev: string[] = [];
    for (let k = 0; k < 40; k++) for (const e of step(inc, { ...S, slot: 10_000n + 100n * BigInt(k) })) ev.push(`${e.kind}:${e.state}`);
    expect(ev).toEqual(['checkpoint:alert']);
    expect(inc.openKinds()).toEqual(['checkpoint']);
    expect(step(inc, { ...S, slot: 14_100n, lastCheckpointSlot: 14_050n })).toEqual([]);
    const r = step(inc, { ...S, slot: 14_200n, lastCheckpointSlot: 14_050n });
    expect(r.map((e) => `${e.kind}:${e.state}`)).toEqual(['checkpoint:recovered']);
    expect(r[0].detail).toMatch('after');
    expect(inc.openKinds()).toEqual([]);
  });

  it('a flapping condition never repeats its alert; a new incident after a real recovery alerts again', () => {
    const inc = createIncidents(RAILWAY);
    const bad = { ...S, slot: 20_000n, lastCheckpointSlot: 10_000n }; const good = { ...S, slot: 20_000n, lastCheckpointSlot: 19_900n };
    const ev: string[] = [];
    for (let k = 0; k < 30; k++) for (const e of step(inc, k % 2 ? good : bad)) ev.push(e.state);
    expect(ev).toEqual(['alert']);
    for (let k = 0; k < 2; k++) for (const e of step(inc, good)) ev.push(e.state);
    for (const e of step(inc, bad)) ev.push(e.state);
    expect(ev).toEqual(['alert', 'recovered', 'alert']);
  });

  it('a queue whose head stays still for 150 slots while leaves wait; recovered when the head moves', () => {
    const inc = createIncidents(RAILWAY);
    const q = (slot: bigint, head: bigint) => ({ ...S, slot, lastCheckpointSlot: slot - 10n, queueHead: head, queueTail: 9n });
    expect(step(inc, q(1_000n, 5n))).toEqual([]);
    expect(step(inc, q(1_149n, 5n))).toEqual([]);
    expect(step(inc, q(1_150n, 5n)).map((e) => e.kind)).toEqual(['queue']);
    expect(step(inc, q(1_300n, 5n))).toEqual([]);
    expect(step(inc, q(1_310n, 7n))).toEqual([]);
    expect(step(inc, { ...S, slot: 1_320n, lastCheckpointSlot: 1_300n, queueHead: 9n, queueTail: 9n }).map((e) => e.state)).toEqual(['recovered']);
    // an empty queue is never stalled
    const inc2 = createIncidents(RAILWAY);
    expect(step(inc2, { ...S, slot: 1n })).toEqual([]);
    expect(step(inc2, { ...S, slot: 100_000n, lastCheckpointSlot: 99_000n })).toEqual([]);
  });

  it('exits of the current epoch at half of L_out: one alert; the next epoch recovers it; another epoch\'s count does not count', () => {
    const inc = createIncidents(RAILWAY);
    const e0 = 10_000n / 750n;
    expect(step(inc, { ...S, limEpoch: e0, limPay: 49_999_999_999n })).toEqual([]);
    expect(step(inc, { ...S, limEpoch: e0, limPay: 50_000_000_000n }).map((e) => e.kind)).toEqual(['exits']);
    expect(step(inc, { ...S, limEpoch: e0, limPay: 90_000_000_000n })).toEqual([]);
    const next = { ...S, slot: 10_000n + 750n, lastCheckpointSlot: 10_700n, limEpoch: e0, limPay: 90_000_000_000n };
    expect(step(inc, next)).toEqual([]);
    expect(step(inc, { ...next, slot: next.slot + 30n }).map((e) => e.state)).toEqual(['recovered']);
    expect(conditions({ ...S, limEpoch: e0, limPay: 100_000_000_000n }, null, { ...RAILWAY, exitPct: 0n }).exits).toBeNull();
  });
});

describe('the worker variables', () => {
  it('defaults: every 30 s, webhook off, K 1,050, H 150, margin E/5, exits at 50 %', () => {
    const d = watchdogFromEnv({});
    expect(d).toEqual({ everyMs: 30_000, webhook: undefined, bad: [], config: { ...DEFAULT_WATCH, marginSlots: undefined, queueStallSlots: undefined } });
    expect(watchdogFromEnv({ P01_V2_WATCHDOG_EVERY_MS: '0' }).everyMs).toBe(0);
  });

  it('reads the shared values; refuses a plain http or malformed webhook and bad numbers, by name, without throwing', () => {
    const d = watchdogFromEnv({ P01_V2_HEADROOM_SLOTS: '300', P01_V2_CRANK_KEEPALIVE_SLOTS: '1050', P01_V2_WATCHDOG_MARGIN_SLOTS: '60', P01_V2_ALERT_WEBHOOK: ' https://hooks.example/abc ' });
    expect(d.config.headroomSlots).toBe(300n);
    expect(d.config.marginSlots).toBe(60n);
    expect(d.webhook).toBe('https://hooks.example/abc');
    expect(watchdogFromEnv({ P01_V2_ALERT_WEBHOOK: 'http://hooks.example/abc' })).toMatchObject({ webhook: undefined, bad: ['P01_V2_ALERT_WEBHOOK'] });
    expect(watchdogFromEnv({ P01_V2_ALERT_WEBHOOK: 'not a url' }).bad).toEqual(['P01_V2_ALERT_WEBHOOK']);
    expect(watchdogFromEnv({ P01_V2_WATCHDOG_EVERY_MS: '30s', P01_V2_WATCHDOG_EXIT_PCT: '150' }).bad).toEqual(['P01_V2_WATCHDOG_EVERY_MS', 'P01_V2_WATCHDOG_EXIT_PCT']);
    expect(watchdogFromEnv({ P01_V2_WATCHDOG_EXIT_PCT: '150' }).config.exitPct).toBe(50n);
  });
});

describe('the watchdog in the worker', () => {
  const QUEUE = new PublicKey(new Uint8Array(32).fill(3));
  const chain = (m: () => WatchSample) => {
    const acc = (k: PublicKey) => {
      const s = m();
      if (k.equals(pdas.config(0n))) {
        const c = Buffer.alloc(920);
        c.set(u64le(s.E), 48 + 88); c.set(u64le(s.W), 48 + 96); c.set(u64le(s.lOut), 48 + 104);
        c.set(u64le(s.limEpoch), 640); c.set(u64le(s.limPay), 648); c.set(u64le(s.lastCheckpointSlot), 680); c.set(u64le(s.checkpointCount), 688);
        c.set(QUEUE.toBytes(), 760);
        return { data: c };
      }
      if (k.equals(QUEUE)) { const q = Buffer.alloc(64); q.set(u64le(s.queueHead), 16); q.set(u64le(s.queueTail), 24); return { data: q }; }
      return null;
    };
    return {
      getAccountInfo: async (k: PublicKey) => acc(k),
      getMultipleAccountsInfo: async (ks: PublicKey[]) => ks.map(acc),
      getSlot: async () => Number(m().slot),
    } as never;
  };

  it('logs its thresholds once, then one alert and one recovery, each posted once to the webhook, whose URL is never logged', async () => {
    let cur: WatchSample = { ...S };
    const lines: string[] = []; const posts: { url: string; body: string }[] = [];
    const url = 'https://hooks.example/SECRET-TOKEN';
    const dog = createWatchdog({
      conn: chain(() => cur), era: 0n, config: RAILWAY, webhook: url, log: (l) => lines.push(l),
      fetch: async (u, init) => { posts.push({ url: u, body: init.body }); return { ok: true, status: 204 }; },
    });
    for (let k = 0; k < 30; k++) { cur = { ...S, slot: 10_000n + 75n * BigInt(k) }; await dog.sample(); }
    cur = { ...S, slot: 12_400n, lastCheckpointSlot: 12_300n }; await dog.sample(); await dog.sample();
    expect(lines.filter((l) => l.startsWith('watchdog: alert when'))).toHaveLength(1);
    expect(lines.filter((l) => l.includes('ALERT checkpoint'))).toHaveLength(1);
    expect(lines.filter((l) => l.includes('recovered checkpoint'))).toHaveLength(1);
    expect(posts.map((p) => JSON.parse(p.body).event.state)).toEqual(['alert', 'recovered']);
    expect(posts.every((p) => p.url === url)).toBe(true);
    const b = JSON.parse(posts[0].body);
    expect(b.text).toBe(b.content);
    expect(b.event).toMatchObject({ kind: 'checkpoint', state: 'alert', era: '0' });
    expect(lines.join('\n')).not.toMatch('SECRET');
  });

  it('a failing webhook and a failing chain read are each logged once, without the URL', async () => {
    let fail = false; let cur: WatchSample = { ...S, slot: 20_000n };
    const lines: string[] = [];
    const conn = chain(() => { if (fail) throw new Error('fetch failed'); return cur; });
    const dog = createWatchdog({
      conn, era: 0n, config: RAILWAY, webhook: 'https://hooks.example/SECRET-TOKEN', log: (l) => lines.push(l),
      fetch: async () => { throw Object.assign(new Error('https://hooks.example/SECRET-TOKEN refused'), { name: 'TypeError' }); },
    });
    await dog.sample();
    fail = true; await dog.sample(); await dog.sample(); await dog.sample();
    fail = false; cur = { ...S, slot: 20_100n, lastCheckpointSlot: 20_000n }; await dog.sample();
    expect(lines.filter((l) => l.includes('chain read failed'))).toHaveLength(1);
    expect(lines.filter((l) => l.includes('chain reads work again'))).toHaveLength(1);
    expect(lines.filter((l) => l.includes('webhook failed'))).toHaveLength(1);
    expect(lines.join('\n')).not.toMatch('SECRET');
  });

  it('the event line and the webhook body carry chain facts only', () => {
    const e = { kind: 'checkpoint' as const, state: 'alert' as const, slot: 5n, detail: 'the newest checkpoint row is 2000 slots old', sinceSlot: 5n };
    expect(eventLine(e)).toBe('watchdog: ALERT checkpoint: the newest checkpoint row is 2000 slots old (slot 5)');
    expect(Object.keys(JSON.parse(webhookBody(e, 0n)))).toEqual(['text', 'content', 'event']);
  });
});
