import { createHash } from 'node:crypto';
import { pdas, ZK_SHIELDED } from '@protocol-01/pool-core/envelope/chain';
import { connectionMirrorRpc, rawRpcOf, rpcEpochSource, type MirrorRpc, type RecordStore } from '@protocol-01/pool-core/envelope/mirror-rpc';
import { encodeWindow, type Mirror } from '@protocol-01/pool-core/mirror';

// The first finalized transaction of this program on devnet. Window boundaries are stable across restarts.
const FIRST_SLOT = 527_429_030;
const EPOCH_SLOTS = 750;
const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';

/**
 * Audit 2026-12-04 (R-6, plan step A5): this route spends RPC requests for anonymous visitors (each uncached request
 * rebuilt its windows from the RPC), so it has a global limiter in each instance: every RPC request of an endpoint,
 * each try counted, comes out of that endpoint's hourly budget (STYX_ENVELOPE_MIRROR_RPC_PER_HOUR), and at most
 * STYX_ENVELOPE_MIRROR_MAX_IN_FLIGHT builds run at once. Past either, the route answers 503 with retry-after, which
 * the wallet tries again (envelope-runtime transport/http.ts). The defaults are a calculation, not a measurement: a
 * full rebuild of the devnet history after a deploy is of the order of 36,000 requests (about 27,900 windows on
 * 2026-12-03 per the v1-envelopes lead notes, one getTransaction per pool transaction plus the signature pages).
 */
export const MIRROR_RPC_PER_HOUR_DEFAULT = 100_000;
export const MIRROR_MAX_IN_FLIGHT_DEFAULT = 4;
/** records of about 2.7 KB each (two 1,344-byte records): about 5.6 MB at most per endpoint */
export const MIRROR_RECORDS_MAX = 2_048;

export class MirrorBudgetSpent extends Error {
  constructor() { super('envelope mirror: the hourly RPC budget of this endpoint is spent'); }
}

const positive = (v: string | undefined, fallback: number) => {
  const n = Number((v ?? '').trim());
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
};

/** an hourly count that starts again each clock hour */
export function createRpcBudget(perHour: number, now: () => number = Date.now) {
  let hour = Math.floor(now() / 3_600_000);
  let used = 0;
  const roll = () => { const h = Math.floor(now() / 3_600_000); if (h !== hour) { hour = h; used = 0; } };
  return {
    take(): boolean { roll(); if (used >= perHour) return false; used++; return true; },
    left(): number { roll(); return perHour - used; },
  };
}

const budgets = new Map<string, ReturnType<typeof createRpcBudget>>();
function budgetOf(endpoint: string) {
  let b = budgets.get(endpoint);
  if (!b) { b = createRpcBudget(positive(process.env.STYX_ENVELOPE_MIRROR_RPC_PER_HOUR, MIRROR_RPC_PER_HOUR_DEFAULT)); budgets.set(endpoint, b); }
  return b;
}

let live = 0;
/** 'ok' (the caller must call leaveMirror once done), 'busy' (too many builds at once) or 'spent' (the hour's budget) */
export function enterMirror(endpoint: string): 'ok' | 'busy' | 'spent' {
  if (budgetOf(endpoint).left() <= 0) return 'spent';
  if (live >= positive(process.env.STYX_ENVELOPE_MIRROR_MAX_IN_FLIGHT, MIRROR_MAX_IN_FLIGHT_DEFAULT)) return 'busy';
  live++;
  return 'ok';
}
export function leaveMirror(): void { live = Math.max(0, live - 1); }

/**
 * The records of landed payments, kept between requests (audit 2026-12-04, R-6, plan step A5: each request made an
 * empty store, so every payment of a window cost up to 120 more getTransaction on its buffer each time). A record is
 * keyed by the SHA-256 of its two parts, as memoryRecordStore keys it and as the landed transaction states it, so a
 * kept record can only be the right one. Bounded, the least recently used goes first.
 */
export function boundedRecordStore(max = MIRROR_RECORDS_MAX): RecordStore & { size(): number } {
  const m = new Map<string, [Uint8Array, Uint8Array]>();
  return {
    put(r) {
      const k = createHash('sha256').update(r[0]).update(r[1]).digest('hex');
      m.delete(k);
      m.set(k, r);
      while (m.size > max) m.delete(m.keys().next().value as string);
    },
    get(h) {
      const v = m.get(h);
      if (v) { m.delete(h); m.set(h, v); }
      return v;
    },
    size: () => m.size,
  };
}
const recordStores = new Map<string, ReturnType<typeof boundedRecordStore>>();
/** one store per endpoint: the cross-check RPC rebuilds its windows from its own reads */
export function recordsOf(endpoint: string): ReturnType<typeof boundedRecordStore> {
  let r = recordStores.get(endpoint);
  if (!r) { r = boundedRecordStore(); recordStores.set(endpoint, r); }
  return r;
}

async function openArchive(endpoint: string) {
  const budget = budgetOf(endpoint);
  const raw = rawRpcOf(endpoint, {
    tries: 2,
    fetch: ((input: RequestInfo | URL, init?: RequestInit) => (budget.take() ? fetch(input, init) : Promise.reject(new MirrorBudgetSpent()))) as typeof fetch,
  });
  const [genesis, config] = await Promise.all([
    raw('getGenesisHash', []),
    raw('getAccountInfo', [pdas.config(0n).toBase58(), { encoding: 'base64', commitment: 'finalized' }]),
  ]);
  const value = (config as { value?: { owner: string; data: [string, string] } } | null)?.value;
  const data = Buffer.from(value?.data[0] ?? '', 'base64');
  if (genesis !== DEVNET_GENESIS || value?.owner !== ZK_SHIELDED.toBase58() || data.length < 144 ||
      data.toString('ascii', 0, 7) !== 'P1V2CFG' || data.readBigUInt64LE(8) !== 0n || data.readBigUInt64LE(136) !== BigInt(EPOCH_SLOTS)) {
    throw new Error('Envelope devnet pool configuration mismatch');
  }
  return connectionMirrorRpc({ rpcEndpoint: endpoint }, raw);
}

const archives = new Map<string, Promise<MirrorRpc>>();

/**
 * The archive RPC and the second RPC that cross-checks a window before the edge keeps it (F5, 2026-11-30:
 * STYX_ENVELOPE_CHECK_RPC_URL; off when absent or equal to the first). The archive RPC is STYX_ENVELOPE_RPC_URL, the
 * envelope mirror's own (audit 2026-12-04, R-6, plan step A5: its own key, apart from the classic routes', the relay's
 * and the crank's); while that is unset, the first of P01_V2_RPC_URLS, else P01_FUNDER_RPC, as before.
 */
export function envelopeEndpoints(env: Record<string, string | undefined> = process.env): { primary?: string; check?: string } {
  const primary = (env.STYX_ENVELOPE_RPC_URL ?? '').trim() || (env.P01_V2_RPC_URLS ?? '').split(',')[0].trim() || env.P01_FUNDER_RPC?.trim() || undefined;
  const check = (env.STYX_ENVELOPE_CHECK_RPC_URL ?? '').trim();
  return { primary, check: check && check !== primary ? check : undefined };
}

/** One finalized head and one signature pagination per request, including a whole range of 256 windows. */
export async function envelopeMirror(endpoint = envelopeEndpoints().primary): Promise<Mirror> {
  if (!endpoint) throw new Error('Envelope archive RPC unavailable');
  let archive = archives.get(endpoint);
  if (!archive) {
    archive = openArchive(endpoint).catch(error => { archives.delete(endpoint); throw error; });
    archives.set(endpoint, archive);
  }
  const rpc = await archive;
  const slot = await rpc.finalizedSlot();
  if (!Number.isSafeInteger(slot) || slot < FIRST_SLOT) throw new Error('Invalid finalized devnet slot');
  const pages = new Map<string, ReturnType<MirrorRpc['signatures']>>();
  const source = rpcEpochSource({
    ...rpc,
    finalizedSlot: async () => slot,
    signatures(program, options) {
      const key = options.before ?? '';
      const page = pages.get(key) ?? rpc.signatures(program, options);
      pages.set(key, page);
      return page;
    },
  }, { firstSlot: FIRST_SLOT, epochSlots: EPOCH_SLOTS, records: recordsOf(endpoint) });
  const last = await source.lastCompletedEpoch();
  return {
    lastCompletedEpoch: async () => last,
    async window(epoch) {
      if (epoch < 0n || epoch > last) throw new Error('epoch not completed');
      return encodeWindow(epoch, await source.events(epoch));
    },
  };
}
