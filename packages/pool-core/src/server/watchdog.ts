/**
 * ops-2026-11-03 (plan review C6): the liveness watchdog of the worker. It reads the chain, not the crank, so it
 * watches whoever cranks (this worker's crank, a standby cranker, anyone).
 *
 * Three incidents, each logged once when it opens and once when it ends, and sent to an optional webhook
 * (P01_V2_ALERT_WEBHOOK, off when unset; its URL is never logged):
 *
 * - 'checkpoint': the newest checkpoint row is older than the stale threshold. Derivation, with the launch values
 *   E = 750, W = 3E = 2,250 (mod.rs launch_params) and the worker's headroom H (P01_V2_HEADROOM_SLOTS, 300 on Railway):
 *     a wallet sees a row only once the mirror window holding it is complete, so up to E after it lands; a payment it
 *     starts must still have H slots before t_hi = row + W when the relayer prechecks it (precheck.ts 'headroom').
 *     So the crank keeps a row no older than W - K with K = E + H = 1,050 (the crank's keep-alive, crank.ts).
 *     A healthy crank therefore never lets the newest row pass W - K = 1,200 slots, plus its tick and landing delay.
 *     The relayer refuses every new payment once the newest row is older than W - H = 1,950 slots.
 *     Alert at   T = W - K + M,  M = the margin for the crank's own delay (default E / 5 = 150): T = 1,350 slots.
 *     Lead time before payments stop: (W - H) - T = E - M = 600 slots (4 minutes at 400 ms).
 * - 'queue': leaves wait in the commitment queue and its head has not moved for Q slots (default E / 5 = 150): no
 *   flush lands, so no deposit and no payment output becomes spendable. A batch takes at most 5 flush transactions
 *   (server/flushPlan.ts), about 33 slots at the 6.5 slots per flush measured on devnet (c01-crank.jsonl).
 * - 'exits': the exits of the current limiter epoch (config C_LIM_PAY) reached P01_V2_WATCHDOG_EXIT_PCT percent of
 *   L_out (default 50): the pattern a drain through a soundness bug would show, the signal for the spend brake.
 *
 * One alert per incident: an open incident says nothing more; it ends only after `recoverSamples` clean samples in a
 * row (default 2), so a flapping condition cannot repeat its alert.
 */
import { PublicKey, type Connection } from '@solana/web3.js';
import { pdas } from '../chain/ix';
import { readU64le } from '../felt';

export type IncidentKind = 'checkpoint' | 'queue' | 'exits';

/** One sample of the chain, as the watchdog reads it. */
export interface WatchSample {
  slot: bigint;
  lastCheckpointSlot: bigint;
  /** 0 before the first row (a fresh era) */
  checkpointCount: bigint;
  E: bigint;
  W: bigint;
  queueHead: bigint;
  queueTail: bigint;
  limEpoch: bigint;
  limPay: bigint;
  lOut: bigint;
}

export interface WatchConfig {
  /** the crank's keep-alive K (default 1,050 = E + 300) */
  keepAliveSlots: bigint;
  /** the relayer's precheck headroom H (default 150, as relayer/service.ts) */
  headroomSlots: bigint;
  /** M; undefined = E / 5 */
  marginSlots?: bigint;
  /** Q; undefined = E / 5 */
  queueStallSlots?: bigint;
  /** percent of L_out spent in the current epoch that opens 'exits' (0 = off) */
  exitPct: bigint;
  /** clean samples in a row that end an incident */
  recoverSamples: number;
}

export const DEFAULT_WATCH: WatchConfig = { keepAliveSlots: 1_050n, headroomSlots: 150n, exitPct: 50n, recoverSamples: 2 };

/** The thresholds a sample is judged by, pure (the derivation is in the header). */
export function thresholds(s: Pick<WatchSample, 'E' | 'W'>, c: WatchConfig): { staleSlots: bigint; refuseSlots: bigint; leadSlots: bigint; queueStallSlots: bigint } {
  const margin = c.marginSlots ?? s.E / 5n;
  const staleSlots = s.W - c.keepAliveSlots + margin;
  const refuseSlots = s.W - c.headroomSlots;
  return { staleSlots, refuseSlots, leadSlots: refuseSlots - staleSlots, queueStallSlots: c.queueStallSlots ?? s.E / 5n };
}

/** The conditions true at one sample, pure. headSinceSlot: the first sample slot at which the queue head had its current value. */
export function conditions(s: WatchSample, headSinceSlot: bigint | null, c: WatchConfig): Record<IncidentKind, string | null> {
  const t = thresholds(s, c);
  const age = s.slot - s.lastCheckpointSlot;
  const queued = s.queueTail - s.queueHead;
  const exitLimit = (s.lOut * c.exitPct + 99n) / 100n;
  return {
    checkpoint: s.checkpointCount > 0n && age > t.staleSlots
      ? `the newest checkpoint row is ${age} slots old (alert above ${t.staleSlots}; the relayer refuses new payments above ${t.refuseSlots})` : null,
    queue: queued > 0n && headSinceSlot !== null && s.slot - headSinceSlot >= t.queueStallSlots
      ? `${queued} leaves wait in the commitment queue and its head has not moved for ${s.slot - headSinceSlot} slots` : null,
    exits: c.exitPct > 0n && s.limEpoch === s.slot / s.E && s.limPay >= exitLimit
      ? `exits of the current epoch reached ${s.limPay} lamports, ${c.exitPct} % of L_out ${s.lOut} or more` : null,
  };
}

export interface WatchEvent { kind: IncidentKind; state: 'alert' | 'recovered'; slot: bigint; detail: string; sinceSlot: bigint }

/** The incident tracker: one alert when a condition starts, one recovery after recoverSamples clean samples, pure state. */
export function createIncidents(c: Pick<WatchConfig, 'recoverSamples'>) {
  const open = new Map<IncidentKind, { since: bigint; clean: number }>();
  let headValue: bigint | null = null; let headSince: bigint | null = null;
  return {
    /** the head-tracking part: call once per sample before conditions() */
    headSince(s: WatchSample): bigint | null {
      if (s.queueTail === s.queueHead) { headValue = s.queueHead; headSince = null; return null; }
      if (headValue !== s.queueHead || headSince === null) { headValue = s.queueHead; headSince = s.slot; }
      return headSince;
    },
    step(s: WatchSample, cond: Record<IncidentKind, string | null>): WatchEvent[] {
      const out: WatchEvent[] = [];
      for (const kind of ['checkpoint', 'queue', 'exits'] as IncidentKind[]) {
        const d = cond[kind]; const o = open.get(kind);
        if (d) {
          if (!o) { open.set(kind, { since: s.slot, clean: 0 }); out.push({ kind, state: 'alert', slot: s.slot, detail: d, sinceSlot: s.slot }); } else o.clean = 0;
        } else if (o && ++o.clean >= c.recoverSamples) {
          open.delete(kind);
          out.push({ kind, state: 'recovered', slot: s.slot, detail: `${kind} back to normal after ${s.slot - o.since} slots`, sinceSlot: o.since });
        }
      }
      return out;
    },
    openKinds: () => [...open.keys()],
  };
}

/** The log line of an event: chain facts only (slots, counts, lamports), never a user, a key or the webhook URL. */
export function eventLine(e: WatchEvent): string {
  return e.state === 'alert' ? `watchdog: ALERT ${e.kind}: ${e.detail} (slot ${e.slot})` : `watchdog: recovered ${e.kind}: ${e.detail} (slot ${e.slot})`;
}

/** The webhook body: Slack reads `text`, Discord reads `content`; `event` carries the same facts as fields. */
export function webhookBody(e: WatchEvent, era: bigint): string {
  return JSON.stringify({
    text: eventLine(e), content: eventLine(e),
    event: { kind: e.kind, state: e.state, slot: e.slot.toString(), sinceSlot: e.sinceSlot.toString(), era: era.toString(), detail: e.detail },
  });
}

/** One sample from the chain: the config and the queue in one read, plus the slot. */
export async function readSample(conn: Pick<Connection, 'getAccountInfo' | 'getMultipleAccountsInfo' | 'getSlot'>, era: bigint, queueKey?: PublicKey): Promise<{ sample: WatchSample; queueKey: PublicKey }> {
  const cfgKey = pdas.config(era);
  let qk = queueKey;
  if (!qk) {
    const c = await conn.getAccountInfo(cfgKey, 'confirmed');
    if (!c) throw new Error(`no value pool config for era ${era}`);
    qk = new PublicKey(new Uint8Array(c.data).subarray(760, 792));
  }
  const [cfgAi, qAi] = await conn.getMultipleAccountsInfo([cfgKey, qk], 'confirmed');
  if (!cfgAi || !qAi) throw new Error('config or queue missing');
  const cfg = new Uint8Array(cfgAi.data); const q = new Uint8Array(qAi.data);
  const P = (i: number) => readU64le(cfg, 48 + 8 * i);
  const slot = BigInt(await conn.getSlot('confirmed'));
  return {
    queueKey: qk,
    sample: {
      slot, lastCheckpointSlot: readU64le(cfg, 680), checkpointCount: readU64le(cfg, 688), E: P(11), W: P(12),
      queueHead: readU64le(q, 16), queueTail: readU64le(q, 24), limEpoch: readU64le(cfg, 640), limPay: readU64le(cfg, 648), lOut: P(13),
    },
  };
}

export interface WatchdogEnv {
  everyMs: number;
  webhook?: string;
  config: WatchConfig;
  bad: string[];
}

/**
 * The worker's variables, pure, never throwing (a typo must not stop the worker): P01_V2_WATCHDOG_EVERY_MS (30,000;
 * 0 = off), P01_V2_ALERT_WEBHOOK (an https URL; anything else is ignored and named), P01_V2_WATCHDOG_MARGIN_SLOTS,
 * P01_V2_WATCHDOG_QUEUE_SLOTS, P01_V2_WATCHDOG_EXIT_PCT (50; 0 = off), and the two it shares with the crank and the
 * relayer: P01_V2_CRANK_KEEPALIVE_SLOTS (1,050) and P01_V2_HEADROOM_SLOTS (150).
 */
export function watchdogFromEnv(env: Record<string, string | undefined>): WatchdogEnv {
  const bad: string[] = [];
  const whole = (k: string): bigint | undefined => {
    const v = env[k]?.trim();
    if (!v) return undefined;
    if (/^\d+$/.test(v) && Number.isSafeInteger(Number(v))) return BigInt(v);
    bad.push(k);
    return undefined;
  };
  const every = whole('P01_V2_WATCHDOG_EVERY_MS');
  const pct = whole('P01_V2_WATCHDOG_EXIT_PCT');
  const hook = env.P01_V2_ALERT_WEBHOOK?.trim();
  let webhook: string | undefined;
  if (hook) { try { if (new URL(hook).protocol === 'https:') webhook = hook; else bad.push('P01_V2_ALERT_WEBHOOK'); } catch { bad.push('P01_V2_ALERT_WEBHOOK'); } }
  if (pct !== undefined && pct > 100n) bad.push('P01_V2_WATCHDOG_EXIT_PCT');
  return {
    everyMs: every === undefined ? 30_000 : Number(every), webhook, bad,
    config: {
      ...DEFAULT_WATCH, keepAliveSlots: whole('P01_V2_CRANK_KEEPALIVE_SLOTS') ?? DEFAULT_WATCH.keepAliveSlots,
      headroomSlots: whole('P01_V2_HEADROOM_SLOTS') ?? DEFAULT_WATCH.headroomSlots, marginSlots: whole('P01_V2_WATCHDOG_MARGIN_SLOTS'),
      queueStallSlots: whole('P01_V2_WATCHDOG_QUEUE_SLOTS'), exitPct: pct !== undefined && pct <= 100n ? pct : DEFAULT_WATCH.exitPct,
    },
  };
}

export interface WatchdogDeps {
  conn: Pick<Connection, 'getAccountInfo' | 'getMultipleAccountsInfo' | 'getSlot'>;
  era: bigint;
  config: WatchConfig;
  webhook?: string;
  log: (line: string) => void;
  fetch?: (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number }>;
}

/** The watchdog: sample() reads the chain once and reports each incident start and end, once. */
export function createWatchdog(d: WatchdogDeps) {
  const inc = createIncidents(d.config);
  let qk: PublicKey | undefined; let first = true; let readFailing = false;
  const send = d.fetch ?? ((url, init) => fetch(url, init));
  async function hook(e: WatchEvent): Promise<void> {
    if (!d.webhook) return;
    try {
      const r = await send(d.webhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: webhookBody(e, d.era), signal: AbortSignal.timeout(5_000) });
      if (!r.ok) d.log(`watchdog: the webhook answered ${r.status} for the ${e.kind} ${e.state}`);
    } catch (x) {
      d.log(`watchdog: the webhook failed for the ${e.kind} ${e.state} (${(x as Error).name})`);
    }
  }
  return {
    async sample(): Promise<WatchEvent[]> {
      let s: WatchSample;
      try {
        const r = await readSample(d.conn, d.era, qk);
        qk = r.queueKey; s = r.sample;
        if (readFailing) { readFailing = false; d.log('watchdog: chain reads work again'); }
      } catch (x) {
        // a failing RPC is not a crank incident; one line until reads work again
        if (!readFailing) { readFailing = true; d.log(`watchdog: chain read failed (${(x as Error).message.slice(0, 120)}); logged once until it works`); }
        return [];
      }
      if (first) {
        first = false;
        const t = thresholds(s, d.config);
        d.log(`watchdog: alert when the newest checkpoint row is older than ${t.staleSlots} slots (the relayer refuses new payments above ${t.refuseSlots}, lead ${t.leadSlots}), or the queue head stays still for ${t.queueStallSlots} slots, or the epoch's exits reach ${d.config.exitPct} % of L_out; webhook ${d.webhook ? 'on' : 'off'}`);
      }
      const events = inc.step(s, conditions(s, inc.headSince(s), d.config));
      for (const e of events) { d.log(eventLine(e)); await hook(e); }
      return events;
    },
    openKinds: inc.openKinds,
  };
}
