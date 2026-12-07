/**
 * The wallet's PoolChain over an RPC connection: global reads only (the v2
 * config, the clock, the accumulator) and one continuous subscription to the
 * pool program's logs, the same for every wallet (SD 8 lever 3). Browser-safe.
 *
 * Point 86 (2026-10-07): over our read route (OHTTP, no WebSocket) `pollLogsMs`
 * replaces the subscription with a polled feed of the accumulator PDA's
 * signatures (every vp_vjs writes it; the same read for every wallet), read only
 * while the wallet awaits a landing, each new transaction's logs fetched once.
 */
import { PublicKey, type Connection } from '@solana/web3.js';
import { readU64le, toHex } from '../../../src/felt';
import { pdas, ZK_SHIELDED } from './ix';
import { poolDataFields } from '../../../src/chain/poolLogFrames';
import type { PoolParams } from '../constants';
import type { PoolChain } from '../wallet/types';
import { rawRpcOfConnection, readTxLogs, type RawRpcCall } from '../../../src/chain/txLogs';
import { assertPoolAuthority, expectedPoolAuthority } from './poolAuthority';

export const SLOT_MS = 400;

export function paramsFromConfig(b: Uint8Array): PoolParams {
  if (String.fromCharCode(...b.subarray(0, 7)) !== 'P1V2CFG') throw new Error('not a v2 config');
  const P = (i: number) => readU64le(b, 48 + 8 * i);
  const nDoors = Number(P(21));
  if (nDoors > 10) throw new RangeError('Pool door count exceeds the configuration table');
  const doors = Array.from({ length: nDoors }, (_, k) => P(22 + k));
  const epochSlots = Number(P(11));
  return {
    a: P(0), F: P(1), C_note: P(2), V_min: P(3), V_exit: P(4), doors, epochSlots, windowSlots: Number(P(12)), slotMs: SLOT_MS,
    // a fresh note is spendable once the next checkpoint names it: at most one epoch (founder: 5 minutes)
    maturitySeconds: Math.max(Number(P(8)), Math.ceil((epochSlots * SLOT_MS) / 1000)),
    // speed2-2026-10-15: P(8) itself, for the screens' wait only (the rule above is unchanged)
    chainMaturitySeconds: Number(P(8)),
    era: readU64le(b, 8), g: readU64le(b, 664),
    depositFeeBps: b.length >= 912 ? readU64le(b, 904) : 0n,
    claimsOn: P(20) === 1n,
  };
}

/**
 * speed2-2026-10-15: the chain's own slot time in ms, from the synced checkpoints (slot and block time, the same for
 * every wallet): the newest one and the newest one at least `minSpanSlots` before it; null when the replica holds no
 * such pair or the value is not a plausible slot time. For what the screens show and when the wallet asks the mirror;
 * never for a rule (maturitySeconds, the guard and the discreet window keep SLOT_MS).
 */
export function observedSlotMs(cps: readonly { slot: bigint; unixTs: bigint | number }[], minSpanSlots = 7_500): number | null {
  const b = cps[cps.length - 1];
  if (!b) return null;
  for (let i = cps.length - 2; i >= 0; i--) {
    const a = cps[i];
    if (b.slot - a.slot < BigInt(minSpanSlots)) continue;
    const ms = ((Number(b.unixTs) - Number(a.unixTs)) * 1000) / Number(b.slot - a.slot);
    return ms >= 50 && ms <= 2_000 ? ms : null;
  }
  return null;
}

/** the nf1 (hex) of a P1V2VJS window event, else null */
export function vjsNf1Of(ev: Uint8Array): string | null {
  if (ev.length < 43 || String.fromCharCode(...ev.subarray(0, 7)) !== 'P1V2VJS') return null;
  return toHex(ev.subarray(11, 43));
}

/** the VJS and other pool events of one transaction's logs ('Program data:' lines), as window events */
const POOL_ID = ZK_SHIELDED.toBase58();
/** W-2 (audit 2026-12-04): only the data lines the pool program itself wrote (poolLogFrames.ts), never a line another
 * program of the same transaction printed with the bytes of a pool event */
function eventsOf(lines: readonly string[]): Uint8Array[] {
  return poolDataFields(lines, POOL_ID);
}

/** fix-2026-10-11 D2: how many turns a transaction that cannot be read is asked for again before it is given up */
export const FEED_READ_TRIES = 5;

/**
 * The polled feed: idle (no read) until `awaiting()`; then the newest signature of `address` becomes the cursor (a
 * landing awaited from now on comes after it), and every `everyMs` the signatures after the cursor are read, oldest
 * first, each successful one's logs fetched once and handed over. Back to idle (cursor dropped) when nothing is awaited.
 * fix-2026-10-11 D2 (verify F2): every transaction version is read (chain/txLogs.ts), and the cursor moves past each
 * signature as it is handled: a transaction that cannot be read hands nothing over and is asked for again at the next
 * turns (FEED_READ_TRIES), while the rest of its batch is read now (it was dropped with it).
 */
function pollingLogs(conn: Connection, address: PublicKey, cb: (events: Uint8Array[], slot?: bigint) => void, awaiting: () => boolean, everyMs: number, idleCheckMs: number, raw: RawRpcCall): () => void {
  let stopped = false;
  let cursor: string | null = null;
  const unread = new Map<string, number>(); // signature -> failed reads, oldest first
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const handOver = async (sig: string): Promise<boolean> => {
    try {
      const tx = await readTxLogs(raw, sig, 'confirmed');
      if (!tx) return false;
      const evs = tx.err ? [] : eventsOf(tx.logMessages);
      // perf-2026-10-10: with the slot the transaction landed in (no clock read after it)
      if (evs.length) cb(evs, typeof tx.slot === 'number' ? BigInt(tx.slot) : undefined);
      return true;
    } catch {
      return false;
    }
  };
  const retryLater = (sig: string) => {
    const n = (unread.get(sig) ?? 0) + 1;
    unread.delete(sig);
    if (n < FEED_READ_TRIES) unread.set(sig, n);
  };
  void (async () => {
    while (!stopped) {
      if (!awaiting()) { cursor = null; unread.clear(); await sleep(idleCheckMs); continue; }
      try {
        if (cursor === null) {
          const head = await conn.getSignaturesForAddress(address, { limit: 1 }, 'confirmed');
          cursor = head[0]?.signature ?? '';
        } else {
          for (const sig of [...unread.keys()]) { if (stopped) break; if (await handOver(sig)) unread.delete(sig); else retryLater(sig); }
          const fresh = await conn.getSignaturesForAddress(address, cursor ? { until: cursor, limit: 100 } : { limit: 100 }, 'confirmed');
          for (const s of [...fresh].reverse()) {
            if (stopped) break;
            if (!s.err && !(await handOver(s.signature))) retryLater(s.signature);
            cursor = s.signature;
          }
        }
      } catch {
        // a failed signature list is read again at the next turn (the cursor stays where it was)
      }
      await sleep(everyMs);
    }
  })();
  return () => { stopped = true; };
}

function accumulatorFrom(b: Uint8Array) {
  return { acc: b.slice(16, 48), index: readU64le(b, 48) };
}

function checkpointFrom(b: Uint8Array, n: bigint) {
  const rows = readU64le(b, 16);
  if (rows === 0n || n === 0n) return null;
  const offset = 32 + 64 * Number((n - 1n) % rows);
  if (readU64le(b, offset + 24) !== n) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return { tree: dv.getUint32(offset, true), count: dv.getUint32(offset + 4, true), slot: readU64le(b, offset + 8), root: b.slice(offset + 32, offset + 64) };
}

/**
 * o.authority (S1/N1, 2026-11-30): the config authority this pool must carry; by default the entry of
 * chain/poolAuthority.ts for its config account. params() refuses a config the program does not own or that names
 * another authority, so the wallet never reads the profile of such a pool (no entry: always refused).
 */
export function connectionPoolChain(conn: Connection, era: bigint, o: { pollLogsMs?: number; idleCheckMs?: number; raw?: RawRpcCall; authority?: PublicKey } = {}): PoolChain {
  let tableHint: PublicKey | undefined;
  const configKey = pdas.config(era);
  const authority = o.authority ?? expectedPoolAuthority(configKey);
  const accumulatorKey = pdas.acc(era);
  async function finalizedTableKey() {
    const c = await conn.getAccountInfo(configKey, 'finalized');
    if (!c) throw new Error('v2 config missing');
    return new PublicKey(c.data.subarray(792, 824));
  }
  return {
    async params() {
      const a = await conn.getAccountInfo(configKey, 'confirmed');
      if (!a) throw new Error('v2 config missing');
      if (!a.owner.equals(ZK_SHIELDED)) throw new Error('v2 config not owned by the pool program');
      assertPoolAuthority(configKey, a.data, authority);
      const params = paramsFromConfig(a.data);
      tableHint = a.data.length >= 824 ? new PublicKey(a.data.subarray(792, 824)) : undefined;
      return params;
    },
    async clock() {
      const slot = await conn.getSlot('confirmed');
      return { slot: BigInt(slot), unixTs: Math.floor(Date.now() / 1000) };
    },
    async accumulator() {
      const a = await conn.getAccountInfo(accumulatorKey, 'finalized');
      if (!a) throw new Error('v2 accumulator missing');
      return accumulatorFrom(new Uint8Array(a.data));
    },
    async checkpointRow(n) {
      const t = await conn.getAccountInfo(await finalizedTableKey(), 'finalized');
      if (!t) throw new Error('checkpoint table missing');
      return checkpointFrom(new Uint8Array(t.data), n);
    },
    async finalizedState(n) {
      let table = tableHint ?? await finalizedTableKey();
      for (let attempt = 0; attempt < 2; attempt++) {
        const [cfg, cp, acc] = await conn.getMultipleAccountsInfo([configKey, table, accumulatorKey], 'finalized');
        if (!cfg?.owner.equals(ZK_SHIELDED) || !acc?.owner.equals(ZK_SHIELDED)) throw new Error('Invalid finalized pool accounts');
        const actual = new PublicKey(cfg.data.subarray(792, 824));
        if (actual.equals(table)) {
          if (!cp?.owner.equals(ZK_SHIELDED)) throw new Error('Invalid finalized checkpoint table');
          tableHint = actual;
          return { row: checkpointFrom(new Uint8Array(cp.data), n), accumulator: accumulatorFrom(new Uint8Array(acc.data)) };
        }
        table = actual;
      }
      throw new Error('Finalized checkpoint table changed while reading the pool');
    },
    async landingOf(signature, nf1) {
      // speed2-2026-10-15 item 4: the transaction a job status names, read once: it is this payment's landing only when it
      // carries the VJS of this nf1 and no error (the check the polled feed makes); its slot is the chain's, never the worker's
      const tx = await readTxLogs(o.raw ?? rawRpcOfConnection(conn), signature, 'confirmed');
      if (!tx || tx.err || typeof tx.slot !== 'number') return null;
      return eventsOf(tx.logMessages).some((ev) => vjsNf1Of(ev) === nf1) ? BigInt(tx.slot) : null;
    },
    onLogs(cb, awaiting) {
      if (o.pollLogsMs) return pollingLogs(conn, pdas.acc(era), cb, awaiting ?? (() => true), o.pollLogsMs, o.idleCheckMs ?? 500, o.raw ?? rawRpcOfConnection(conn));
      const id = conn.onLogs(ZK_SHIELDED, (l, ctx) => {
        if (l.err) return;
        const out = eventsOf(l.logs);
        if (out.length) cb(out, typeof ctx?.slot === 'number' ? BigInt(ctx.slot) : undefined);
      }, 'confirmed');
      return () => { void conn.removeOnLogsListener(id); };
    },
  };
}

export { PublicKey };
