// The subscription wallet (SPEC-DELTA-SUBSCRIPTIONS 1.2 to 1.10): subscribe with the offer's
// checks, keep the horizon after every sync of an unlocked session, send openings, take back,
// pause / stop / resume through the control chains, replay the server's ledger (I6), back up
// every secret before it is used, and schedule a local reminder (no network request).
import {
  DEFAULT_PARAMS, SubLedger, WalletChains, WalletControl, b3hex, bytesToHex, checkOffer, freshSubSecrets, hexToBytes,
  isLive, offerHash, planPauseTakeBacks, planSession, recoverableSubSecrets, reserveEnd, spacedFromOthers, spacingTarget, verifyReceipt, type Action,
  type ControlBody, type Plan, type Receipt, type RegistrationBody, type SubsParams,
} from '@protocol-01/pay-core/subs-v2';
import type { SubsCore } from './coreAdapter';
import { LicenseClient, type Fetch } from './licenseClient';
import { SubsError, handoffCreation, mOf, prepareEnvelope, sendOpening, takeBack } from './envelopeOps';
import { serialize, type SubRecord } from './records';
import type { Reminder } from './reminder';

export interface SubsWalletDeps {
  core: SubsCore;
  fetch: Fetch;
  rng: () => number;
  reminder: Reminder;
  mode?: 'everlasting' | 'recoverable';
  /** recoverable mode only */
  ms?: Uint8Array;
  params?: SubsParams;
  nowUnix?: () => number;
}

export class SubscriptionWallet {
  readonly subs = new Map<string, SubRecord>();
  private readonly busy = new Set<number>();
  private readonly reserved = new Set<string>();
  private queue: Plan[] = [];
  readonly alerts: string[] = [];
  private readonly p: SubsParams;
  private nextIndex = 0n;
  /** the latest merchant-visible event per subscription, and the spacing holds (adversarial
   *  receiver test, twoSubsOfOneWallet: two subscriptions' events a day or less apart pair them) */
  private readonly lastEvent = new Map<string, number>();
  private readonly holds = new Map<string, number>();
  private deferred: Array<{ sid: string; action: 'pause' | 'stop' | 'resume' | 'resubscribe' | 'restart'; at: number }> = [];
  /** set when a registration was held by spacing: the slot from which it may go */
  registrationHeldUntil: number | null = null;

  constructor(private readonly d: SubsWalletDeps) {
    this.p = d.params ?? DEFAULT_PARAMS;
  }

  /** null: the event may go now (recorded); else the slot it waits for, drawn by spacingTarget
   *  and never after `latest` (a pause before its next take-back limit) */
  private hold(key: string, now: number, latest = Infinity): number | null {
    const h = this.holds.get(key);
    if (h !== undefined && now < h && now < latest) return h;
    if (now >= latest || spacedFromOthers(this.lastEvent, key, now, this.p)) {
      this.holds.delete(key);
      this.lastEvent.set(key, now);
      return null;
    }
    const t = spacingTarget(now, this.d.rng, this.p, latest);
    this.holds.set(key, t);
    return t;
  }

  /** the slot a held pause, stop, resume or restart of `sid` waits for */
  heldUntil(sid: string): number | null {
    return this.deferred.find((x) => x.sid === sid)?.at ?? null;
  }

  private defer(sid: string, action: 'pause' | 'stop' | 'resume' | 'resubscribe' | 'restart', at: number): void {
    this.deferred = this.deferred.filter((x) => x.sid !== sid);
    this.deferred.push({ sid, action, at });
  }

  private async slotNow(now?: number): Promise<number> {
    return now ?? (await this.d.core.pool()).currentSlot;
  }

  private client(rec: SubRecord): LicenseClient {
    return new LicenseClient(rec.offer.body.url, this.d.fetch);
  }

  /** S16 and 1.10: check the offer, write the secrets as pending, register, verify the receipt */
  async subscribe(url: string, o: { linkFingerprint?: string; confirmUnanchored?: boolean; now?: number } = {}): Promise<SubRecord> {
    // the registration is an event the merchant sees: spaced from the other subscriptions' events
    const regNow = await this.slotNow(o.now);
    const held = this.hold('registration', regNow);
    this.registrationHeldUntil = held;
    if (held !== null) throw new SubsError('held');
    this.lastEvent.delete('registration');
    const client = new LicenseClient(url, this.d.fetch);
    const offer = await client.offer();
    if (!offer || offer.body.url !== url) throw new SubsError('offer');
    const pool = await this.d.core.pool();
    const pinned = [...this.subs.values()].find((s) => s.offer.body.merchantId === offer.body.merchantId)?.offer.body.receiptPk;
    const chk = checkOffer(offer, { ...pool, nowUnix: (this.d.nowUnix ?? (() => Date.now() / 1000))(), linkFingerprint: o.linkFingerprint, pinnedReceiptPk: pinned });
    if (!chk.ok) throw new SubsError('offer');
    if (!chk.anchored && !o.confirmUnanchored) throw new SubsError('needs-confirmation');
    const mode = this.d.mode ?? 'everlasting';
    const sec = mode === 'recoverable' && this.d.ms
      ? recoverableSubSecrets(this.d.ms, mOf({ offer } as SubRecord), this.nextIndex++)
      : freshSubSecrets();
    const chains = new WalletChains(sec.s_c, sec.g_c, this.p.chainN);
    const sid = bytesToHex(sec.sid);
    try {
      await this.d.core.backup.writePending(`sub:${sid}`, serialize({ sid, K: sec.K, a_r: sec.a_r, s_c: sec.s_c, g_c: sec.g_c, offer, mode }));
    } catch {
      throw new SubsError('backup');
    }
    const { hc, hd } = chains.heads();
    const m = { sid, bK: b3hex(sec.K), bAr: b3hex(sec.a_r), hc: bytesToHex(hc), hd: bytesToHex(hd), offerHash: offerHash(offer.body) };
    const r = await client.register(m);
    if (!r || !verifyReceipt(r, 'registration', offer.body.receiptPk)) throw new SubsError('receipt');
    const b = r.body as RegistrationBody;
    if (b.sid !== m.sid || b.bK !== m.bK || b.bAr !== m.bAr || b.hc !== m.hc || b.hd !== m.hd || b.offerHash !== m.offerHash) throw new SubsError('receipt');
    const replay = new SubLedger({ T: offer.body.T, G_c: offer.body.G_c, R_ret: offer.body.R_ret });
    replay.register(b.slot);
    const rec: SubRecord = {
      sid, offer, anchored: chk.anchored, K: bytesToHex(sec.K), a_r: bytesToHex(sec.a_r), s_c: bytesToHex(sec.s_c), g_c: sec.g_c, mode,
      sched: { id: sid, T: offer.body.T, P: offer.body.P, state: 'ACTIVE', receiptHeld: true, run: 0, anchor: null, nextM: 0, envs: [], waitUntil: null, dry: false },
      envs: new Map(), receipts: [r as Receipt<unknown>], replay, replayMismatches: 0, pendingControl: null, controlBlocked: false,
      lastAnswer: b.slot, unansweredSince: null, autoPauseAlerted: false, creations: new Map(),
    };
    this.subs.set(sid, rec);
    this.lastEvent.set(sid, regNow);
    this.controls.set(sid, new WalletControl(sec.sid, chains, offer.body.receiptPk, this.p.skipCap));
    await this.d.core.backup.confirm(`sub:${sid}`);
    return rec;
  }

  private readonly controls = new Map<string, WalletControl>();

  /** after every sync of an unlocked session: plan, then run what is due */
  async session(now: number, sessionEnd: number, topUpMaturedAt: number | null = null): Promise<Plan[]> {
    this.d.reminder.cancelAll();
    const pool = await this.d.core.pool();
    const mature = (await this.d.core.matureNotes()).filter((n) => !this.reserved.has(n.id)).reduce((a, n) => a + n.v, 0n);
    const plans = planSession({
      subs: [...this.subs.values()].map((s) => s.sched), now, sessionEnd, mature, F: pool.F, topUpMaturedAt, busyEpochs: this.busy, lastEventBySub: this.lastEvent, rng: this.d.rng, p: this.p,
    });
    for (const pl of plans) if (pl.kind === 'warnDry') this.alerts.push(`dry:${pl.sub}:${pl.reserveEnd}`);
    this.queue.push(...plans.filter((x) => x.kind !== 'warnDry'));
    await this.runDue(now);
    for (const s of this.subs.values()) {
      const end = reserveEnd(s.sched);
      if (end !== null) this.d.reminder.schedule(s.sid, end - s.sched.T);
    }
    return plans;
  }

  private readonly openingQueue: Array<{ at: number; sid: string; cm: string }> = [];

  async runDue(now: number): Promise<void> {
    // held controls whose target came, then lapsed runs (restart, itself spaced)
    const held = this.deferred.filter((x) => x.at <= now);
    this.deferred = this.deferred.filter((x) => x.at > now);
    for (const x of held) {
      if (x.action === 'pause' || x.action === 'stop') await this.pause(x.sid, now, x.action === 'stop');
      else await this.resume(x.sid, x.action, now);
    }
    const due = this.queue.filter((x) => (x.kind === 'create' || x.kind === 'takeBack' || x.kind === 'restart') && x.at <= now);
    this.queue = this.queue.filter((x) => !due.includes(x));
    for (const pl of due) {
      const rec = this.subs.get(pl.sub)!;
      if (pl.kind === 'restart') {
        if (rec.sched.state === 'ACTIVE') await this.resume(rec.sid, 'restart', now);
      } else if (pl.kind === 'takeBack') {
        const ers = pl.envs.map((e) => [...rec.envs.values()].find((r) => r.env === e)!).filter(Boolean);
        await takeBack(this.d.core, rec, ers);
      } else if (pl.kind === 'create') {
        const g = await this.d.core.guard(rec.offer.body.P, now);
        if (!g.ok) {
          rec.sched.nextM -= 1;
          this.alerts.push(`guard:${rec.sid}:${g.crowd}/${g.threshold}`);
          continue;
        }
        const tDue = pl.tDue === 'handoff' ? now : pl.tDue;
        let er;
        try {
          er = await prepareEnvelope(this.d.core, rec, pl.m, tDue, this.reserved, this.d.ms);
        } catch (e) {
          rec.sched.nextM -= 1;
          this.alerts.push(`${(e as SubsError).code ?? 'error'}:${rec.sid}`);
          continue;
        }
        if (pl.tDue === 'handoff') rec.sched.anchor = tDue;
        if (pl.openingAt !== 'after-handoff' && pl.openingAt <= pl.at) await sendOpening(this.client(rec), rec, er);
        await handoffCreation(this.d.core, rec, er, await this.d.core.matureNotes());
        if (pl.openingAt === 'after-handoff') await sendOpening(this.client(rec), rec, er);
        else if (pl.openingAt > pl.at) this.openingQueue.push({ at: pl.openingAt, sid: rec.sid, cm: er.cm });
      }
    }
    const op = this.openingQueue.filter((x) => x.at <= now);
    for (const x of op) {
      this.openingQueue.splice(this.openingQueue.indexOf(x), 1);
      const rec = this.subs.get(x.sid)!;
      await sendOpening(this.client(rec), rec, rec.envs.get(x.cm)!);
    }
  }

  /** a control message; I6: the replay must equal the receipt */
  private async control(rec: SubRecord, action: Action, params = ''): Promise<Receipt<ControlBody> | null> {
    if (rec.controlBlocked) return null;
    const out = await this.controls.get(rec.sid)!.send(this.client(rec).control(rec.sid), action, hexToBytes(params));
    if (out.kind === 'blocked') {
      rec.controlBlocked = true;
      rec.pendingControl = { action, params };
      this.alerts.push(`control-blocked:${rec.sid}`);
      return null;
    }
    if (out.kind === 'pending') {
      rec.pendingControl = { action, params };
      return null;
    }
    rec.pendingControl = null;
    rec.receipts.push(out.receipt as Receipt<unknown>);
    this.replayControl(rec, out.receipt.body);
    return out.receipt;
  }

  private replayControl(rec: SubRecord, b: ControlBody): void {
    const l = rec.replay;
    l.advance(b.slot);
    try {
      if (b.action === 'pause' || b.action === 'stop') l.pauseOrStop(b.slot, b.action === 'stop', b.x);
      else if (b.action === 'resume' || b.action === 'resubscribe') l.resume(b.slot, b.x);
      else if (b.action === 'restart') l.restart(b.slot, b.x);
    } catch {
      /* the mismatch below records it */
    }
    const v = l.view();
    if (v.state !== b.state || v.run !== b.run || v.anchor !== b.anchor || v.startMin !== b.startMin || v.placedEnd !== b.placedEnd || v.kept !== b.kept || v.bank !== b.bank) {
      rec.replayMismatches += 1;
    }
  }

  /** pause or stop: the take-backs happen at once, whatever the server does with the message */
  async pause(sid: string, now: number, stop = false): Promise<{ takeBacks: number; receipt: Receipt<ControlBody> | null; heldUntil?: number }> {
    const rec = this.subs.get(sid)!;
    // held by spacing at most until the take-back limit of the next envelope: no period is lost;
    // no creation meanwhile
    const latest = Math.min(...rec.sched.envs.filter((e) => isLive(e) && e.tDue > now + this.p.M_tb).map((e) => e.tDue - this.p.M_tb - 1));
    const h = this.hold(sid, now, latest);
    rec.sched.state = stop ? 'STOPPED' : 'PAUSED';
    if (h !== null) {
      this.defer(sid, stop ? 'stop' : 'pause', h);
      return { takeBacks: 0, receipt: null, heldUntil: h };
    }
    const msg = this.control(rec, stop ? 'stop' : 'pause');
    let n = 0;
    for (const pl of planPauseTakeBacks(rec.sched, now, this.p)) {
      if (pl.kind !== 'takeBack') continue;
      n += await takeBack(this.d.core, rec, pl.envs.map((e) => [...rec.envs.values()].find((r) => r.env === e)!));
    }
    this.queue = this.queue.filter((x) => x.kind === 'warnDry' || x.sub !== sid);
    return { takeBacks: n, receipt: await msg };
  }

  async resume(sid: string, action: 'resume' | 'resubscribe' | 'restart' = 'resume', now?: number): Promise<Receipt<ControlBody> | null> {
    const rec = this.subs.get(sid)!;
    const t = await this.slotNow(now);
    const h = this.hold(sid, t);
    if (h !== null) {
      this.defer(sid, action, h);
      return null;
    }
    const r = await this.control(rec, action);
    if (!r) return null;
    rec.sched.state = 'ACTIVE';
    rec.sched.run = r.body.run;
    rec.sched.anchor = r.body.anchor;
    rec.sched.nextM = 0;
    return r;
  }

  /** rotate_key / rotate_api: the new secret is backed up (pending) before the message */
  async rotate(sid: string, which: 'rotate_key' | 'rotate_api', fresh: Uint8Array): Promise<boolean> {
    const rec = this.subs.get(sid)!;
    try {
      await this.d.core.backup.writePending(`${which}:${sid}`, serialize({ sid, fresh, old: which === 'rotate_key' ? rec.K : rec.a_r }));
    } catch {
      return false;
    }
    const r = await this.control(rec, which, b3hex(fresh));
    if (!r) return false;
    if (which === 'rotate_key') rec.K = bytesToHex(fresh);
    else rec.a_r = bytesToHex(fresh);
    await this.d.core.backup.confirm(`${which}:${sid}`);
    return true;
  }

  /** sync: own envelopes' landings and nullifiers (a set lookup each) into the schedule and the replay */
  onSync(b: { frontier: number; landed: Array<{ cm: string; slot: number }>; nullifiers: Array<{ nf: string; slot: number }> }): void {
    for (const rec of this.subs.values()) {
      const byNf = new Map([...rec.envs.values()].filter((e) => e.nf).map((e) => [e.nf!, e]));
      for (const l of b.landed) if (rec.envs.has(l.cm)) rec.replay.landed(l.cm, l.slot);
      for (const n of b.nullifiers) {
        const e = byNf.get(n.nf);
        if (!e) continue;
        e.env.state = n.slot < e.opening.tDue ? 'takenBack' : 'drawn';
        rec.replay.spent(e.cm, n.slot);
      }
      rec.replay.advance(b.frontier);
    }
  }

  /** auto-pause (1.6): 7 days without the service: alert; 7 more days or a confirmation: take back */
  async serviceCheck(sid: string, now: number, answered: boolean, confirmed = false): Promise<'ok' | 'alert' | 'auto-paused' | 'waiting'> {
    const rec = this.subs.get(sid)!;
    if (answered) {
      rec.unansweredSince = null;
      rec.autoPauseAlerted = false;
      return 'ok';
    }
    rec.unansweredSince ??= now;
    const gone = now - rec.unansweredSince;
    if (gone >= 2 * this.p.autoPauseAlert || (rec.autoPauseAlerted && confirmed)) {
      await this.pause(sid, now);
      return 'auto-paused';
    }
    if (gone >= this.p.autoPauseAlert) {
      rec.autoPauseAlerted = true;
      this.alerts.push(`auto-pause-alert:${sid}`);
      return 'alert';
    }
    return 'waiting';
  }
}
