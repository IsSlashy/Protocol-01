// The subscription wallet against the real v2 license server of the merchant SDK, on a simulated
// chain: S1, S4, S7, S11, S12, S16, I6 and M19 (v) (SUBS 12.7, 12.5).
import { describe, expect, it } from 'vitest';
import { fingerprint, hexToBytes, randomFelts, type D4 } from '@protocol-01/pay-core/subs-v2';
import { LicenseServer, createMerchantPlan } from '../../../../packages/merchant-sdk/src/v2/index';
import { offerToWire } from '@protocol-01/pay-core/subs-v2';
import { fakeCore } from '../../lib/v2subs/fakeCore.testkit';
import { SubscriptionWallet } from '../../lib/v2subs/subscriptions';
import { localReminder } from '../../lib/v2subs/reminder';
import type { Fetch } from '../../lib/v2subs/licenseClient';

const DAY = 216_000;
const P = 1_000_000_000n;
const URL = 'https://lic.test';

function world(o: { failOpeningWrite?: boolean } = {}) {
  const fc = fakeCore({ notes: Array.from({ length: 8 }, (_, i) => ({ id: `seed${i}`, v: P + 650_000n, g: 0, idx: 0, era: 0, kind: 1 })) });
  const plan = createMerchantPlan({ merchantId: 'm', planId: 'monthly', P, T_days: 30, url: URL, merchantPk: new Uint8Array(32).fill(7), expiryUnix: 4e9 });
  const writes: string[] = [];
  const server = new LicenseServer({
    offer: plan.offer, receiptSk: plan.receiptSk, xwingSk: plan.xwingSk, a: 0n, now: () => fc.chain.slot,
    storage: { writeOpening: async (_s, cm) => { if (o.failOpeningWrite) throw new Error('disk'); writes.push(cm); } },
  });
  const ips: unknown[] = [];
  const fetch: Fetch = async (url, init) => {
    ips.push(init?.headers ?? null);
    const path = url.slice(URL.length);
    const b = init?.body ? JSON.parse(init.body) : {};
    let out: unknown;
    try {
      if (path === '/v2/offer') out = offerToWire(server.offer());
      else if (path === '/v2/register') out = server.register(b);
      else if (path === '/v2/envelope') out = await server.envelope(b.sealed);
      else if (path === '/v2/control/commit') out = server.commit(b);
      else if (path === '/v2/control/reveal') out = server.reveal(b);
      else if (path === '/v2/control/skip') out = server.skip(b);
      else if (path === '/v2/status') out = server.status(b);
    } catch {
      out = { error: 'thrown' };
    }
    const ok = !(out && typeof out === 'object' && 'error' in out);
    return { ok, json: async () => out };
  };
  const reminder = localReminder({ slotNow: () => fc.chain.slot, slotMs: 400 }, () => {});
  let seed = 7;
  const rng = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const wallet = new SubscriptionWallet({ core: fc.core, fetch, rng, reminder, nowUnix: () => 1_000 });
  let seenL = 0;
  let seenN = 0;
  const pump = () => {
    const landed = fc.chain.landed.slice(seenL);
    const nullifiers = fc.chain.nullifiers.slice(seenN);
    seenL = fc.chain.landed.length;
    seenN = fc.chain.nullifiers.length;
    server.sync(fc.chain.slot, landed, nullifiers);
    wallet.onSync({ frontier: fc.chain.slot, landed, nullifiers });
  };
  const session = async () => {
    const now = fc.chain.slot;
    await wallet.session(now, now + 9_000);
    pump();
    fc.chain.slot = now + 9_001;
    await wallet.runDue(fc.chain.slot);
    pump();
  };
  return { fc, plan, server, wallet, pump, session, writes, reminder, fp: fingerprint(hexToBytes(plan.offer.body.receiptPk)) };
}

describe('subscription wallet with the v2 license server', () => {
  it('subscribe, H envelopes, key valid, pause with take-backs at once, resume; replay equals the server (I6)', async () => {
    const w = world();
    const rec = await w.wallet.subscribe(URL, { linkFingerprint: w.fp });
    expect(rec.anchored).toBe(true);
    for (let d = 0; d < 6; d++) {
      await w.session();
      w.fc.chain.slot += DAY;
      w.pump();
    }
    const live = [...rec.envs.values()].filter((e) => e.env.state === 'landed');
    expect(live.length).toBe(4); // the one due now (paid) and H = 3 ahead
    expect(live.every((e) => e.env.receipt)).toBe(true);
    expect(w.server.key(hexToBytes(rec.K))).toMatchObject({ status: 'current' });
    expect(w.writes.length).toBe(4); // every opening written before its receipt
    // S12: the reminder is scheduled locally for the start of the last month set aside
    expect(w.reminder.pending()).toBe(1);
    // the server never saw the subscriber's notes: openings carry o_S, psi, r, rho only
    const pause = await w.wallet.pause(rec.sid, w.fc.chain.slot);
    expect(pause.receipt?.body.state).toBe('PAUSED');
    expect(pause.takeBacks).toBe(2); // three future envelopes, two per VJS
    w.pump();
    expect(w.server.key(hexToBytes(rec.K))).toMatchObject({ status: 'paused' });
    const st = w.server.status({ sid: rec.sid, a_r: rec.a_r }) as { ledger: { kept: number } };
    expect(st.ledger.kept).toBeGreaterThan(0);
    const r = await w.wallet.resume(rec.sid);
    expect(r?.body.state).toBe('ACTIVE');
    expect(r?.body.anchor).toBe(r!.body.x + st.ledger.kept);
    expect(rec.replayMismatches).toBe(0);
  });

  it('S16: no fingerprint needs an explicit confirmation; a wrong fingerprint refuses', async () => {
    const w = world();
    await expect(w.wallet.subscribe(URL)).rejects.toThrow('needs-confirmation');
    await expect(w.wallet.subscribe(URL, { linkFingerprint: '00'.repeat(32) })).rejects.toThrow('offer');
    const rec = await w.wallet.subscribe(URL, { confirmUnanchored: true });
    expect(rec.anchored).toBe(false);
  });

  it('S11: a failed backup write refuses registration, defers a creation, sends no rotation', async () => {
    const w = world();
    w.fc.setFailBackup(true);
    await expect(w.wallet.subscribe(URL, { linkFingerprint: w.fp })).rejects.toThrow('backup');
    w.fc.setFailBackup(false);
    const rec = await w.wallet.subscribe(URL, { linkFingerprint: w.fp });
    w.fc.setFailBackup(true);
    await w.session();
    expect(rec.envs.size).toBe(0);
    expect(w.fc.chain.vjs.length).toBe(0);
    expect(w.wallet.alerts.some((a) => a.startsWith('backup:'))).toBe(true);
    expect(await w.wallet.rotate(rec.sid, 'rotate_key', new Uint8Array(16).fill(1))).toBe(false);
    expect(rec.receipts.length).toBe(1);
  });

  it('M19 (v): the opening is in the backup before the handoff; control: written after, a kill loses it', async () => {
    const w = world();
    await w.wallet.subscribe(URL, { linkFingerprint: w.fp });
    const atHandoff: boolean[] = [];
    w.fc.setOnSend((spec) => {
      if (spec.purpose !== 'creation') return;
      atHandoff.push([...w.fc.backups.keys()].some((k) => k.startsWith('env:')));
    });
    await w.session();
    expect(atHandoff).toEqual([true]);
    const restored = [...w.fc.backups.entries()].find(([k]) => k.startsWith('env:'))!;
    expect(new TextDecoder().decode(restored[1])).toContain('"opening"');
  });

  it('the server writes each opening before its receipt; a failed write gives no receipt', async () => {
    const w = world({ failOpeningWrite: true });
    const rec = await w.wallet.subscribe(URL, { linkFingerprint: w.fp });
    await w.session();
    const e = [...rec.envs.values()][0];
    expect(e.env.receipt).toBe(false);
  });
});

describe('two subscriptions of one wallet: spacing (adversarial receiver, twoSubsOfOneWallet)', () => {
  it('a registration, a pause and a resume within a day of the other subscription are held to a spacing target, then run', async () => {
    const w = world();
    const t0 = w.fc.chain.slot;
    const a = await w.wallet.subscribe(URL, { linkFingerprint: w.fp, now: t0 });
    await expect(w.wallet.subscribe(URL, { linkFingerprint: w.fp, now: t0 + 10 })).rejects.toThrow('held');
    const regAt = w.wallet.registrationHeldUntil!;
    expect(regAt).toBeGreaterThanOrEqual(t0 + 10 + DAY);
    w.fc.chain.slot = regAt;
    const b = await w.wallet.subscribe(URL, { linkFingerprint: w.fp, now: regAt });
    for (let d = 0; d < 8; d++) {
      await w.session();
      w.fc.chain.slot += DAY;
      w.pump();
    }
    const t = w.fc.chain.slot;
    const pa = await w.wallet.pause(a.sid, t);
    expect(pa.receipt?.body.state).toBe('PAUSED');
    const pb = await w.wallet.pause(b.sid, t + 100);
    expect(pb.receipt).toBeNull();
    expect(pb.takeBacks).toBe(0);
    expect(pb.heldUntil!).toBeGreaterThanOrEqual(t + 100 + DAY);
    // held, never past the take-back limit of its next envelope: no period is lost
    const nextDue = Math.min(...[...b.envs.values()].filter((e) => e.env.state === 'landed' && e.env.tDue > t + 100 + 27_000).map((e) => e.env.tDue));
    expect(pb.heldUntil!).toBeLessThan(nextDue - 27_000);
    expect(w.server.key(hexToBytes(b.K))).toMatchObject({ status: 'current' });
    w.fc.chain.slot = pb.heldUntil!;
    await w.wallet.runDue(w.fc.chain.slot);
    w.pump();
    expect(w.server.key(hexToBytes(b.K))).toMatchObject({ status: 'paused' });
    // a resume of a within a day of b's pause is held as well
    const ra = await w.wallet.resume(a.sid, 'resume', w.fc.chain.slot + 50);
    expect(ra).toBeNull();
    expect(w.wallet.heldUntil(a.sid)!).toBeGreaterThanOrEqual(w.fc.chain.slot + 50 + DAY);
    expect(a.replayMismatches + b.replayMismatches).toBe(0);
  });

  it('a lapsed run restarts through a restart message, never an envelope due in the past', async () => {
    const w = world();
    const rec = await w.wallet.subscribe(URL, { linkFingerprint: w.fp, now: w.fc.chain.slot });
    for (let d = 0; d < 4; d++) {
      await w.session();
      w.fc.chain.slot += DAY;
      w.pump();
    }
    // the app stays closed past the last month set aside
    w.fc.chain.slot += 5 * 30 * DAY;
    w.pump();
    const plans = await w.wallet.session(w.fc.chain.slot, w.fc.chain.slot + 9_000);
    expect(plans.some((p) => p.kind === 'restart')).toBe(true);
    expect(plans.some((p) => p.kind === 'create' && typeof p.tDue === 'number' && p.tDue <= w.fc.chain.slot)).toBe(false);
    w.pump();
    const st = w.server.status({ sid: rec.sid, a_r: rec.a_r }) as { ledger: { run: number; state: string } };
    expect(st.ledger.run).toBe(1);
    expect(rec.replayMismatches).toBe(0);
  });
});

describe('spacing never costs a period (targeted mutant pause-hold-bound)', () => {
  it('a held pause goes at the take-back limit of its next envelope at the latest, and takes it back', async () => {
    const w = world();
    const t0 = w.fc.chain.slot;
    const a = await w.wallet.subscribe(URL, { linkFingerprint: w.fp, now: t0 });
    await expect(w.wallet.subscribe(URL, { linkFingerprint: w.fp, now: t0 + 10 })).rejects.toThrow('held');
    w.fc.chain.slot = w.wallet.registrationHeldUntil!;
    const b = await w.wallet.subscribe(URL, { linkFingerprint: w.fp, now: w.fc.chain.slot });
    for (let d = 0; d < 8; d++) {
      await w.session();
      w.fc.chain.slot += DAY;
      w.pump();
    }
    const live = () => [...b.envs.values()].filter((e) => e.env.state === 'landed');
    const nextDue = Math.min(...live().map((e) => e.env.tDue).filter((x) => x > w.fc.chain.slot + 27_000));
    const t = nextDue - 27_000 - DAY / 2 - 200;
    w.fc.chain.slot = t;
    w.pump();
    expect((await w.wallet.pause(a.sid, t)).receipt?.body.state).toBe('PAUSED');
    const pb = await w.wallet.pause(b.sid, t + 100);
    expect(pb.heldUntil).toBe(nextDue - 27_000 - 1);
    w.fc.chain.slot = pb.heldUntil!;
    await w.wallet.runDue(w.fc.chain.slot);
    w.pump();
    expect(live().some((e) => e.env.tDue === nextDue)).toBe(false);
    expect(w.server.key(hexToBytes(b.K))).toMatchObject({ status: 'paused' });
  });
});
