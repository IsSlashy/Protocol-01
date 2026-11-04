/**
 * The mirror's source of pool events (Node only): the pool program's
 * transactions of each completed epoch, read once from an RPC, turned into the
 * window events the wallet replays (a TXM meta then the pool's own log fields).
 * The records of a VJS come from the record store our relayer fills (keyed by
 * their hash, which the wallet checks against the landed log); for a VJS that
 * another submitter landed, the chunk reader takes them from the last
 * write_chunk on the flow's buffer (the records close the payload), checked
 * against the same hash. The queries here are the mirror's own, by program,
 * epoch and pool buffer, never by a wallet's address or note.
 */
import { createHash } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { getBase58Encoder } from '@solana/kit';
import { CHUNK_BYTES, CHUNKS, LAST_CHUNK_BYTES, RECORD_BYTES } from '../constants';
import { encodeTxMeta } from '../sync';
import { VERIFIER_V2, ZK_SHIELDED } from '../chain/ix';
import type { EpochSource } from './index';

export interface RawTx {
  slot: number;
  blockTime: number | null;
  err: unknown;
  logMessages: string[];
  accountKeys: string[];
  /** the vp_vjs instruction's account indices, when present */
  vjsAccounts?: number[];
  preBalances: number[];
  postBalances: number[];
}

export interface MirrorRpc {
  finalizedSlot(): Promise<number>;
  /** newest first, like getSignaturesForAddress */
  signatures(program: PublicKey, opts: { before?: string; limit: number }): Promise<{ signature: string; slot: number; err: unknown }[]>;
  transaction(signature: string): Promise<RawTx | null>;
  /**
   * write_chunk instruction data (after the discriminator) of the transactions on a pool buffer before `before`, newest
   * first; `enough` (w1fix) ends the read as soon as the data read so far holds what the caller looks for
   */
  chunkData?(buffer: string, before: string, limit: number, enough?: (datas: Uint8Array[]) => boolean): Promise<Uint8Array[]>;
}

export interface RecordStore {
  put(records: [Uint8Array, Uint8Array]): void;
  get(hashHex: string): [Uint8Array, Uint8Array] | undefined;
}

export function memoryRecordStore(): RecordStore {
  const m = new Map<string, [Uint8Array, Uint8Array]>();
  return {
    put(r) { m.set(createHash('sha256').update(r[0]).update(r[1]).digest('hex'), r); },
    get: (h) => m.get(h),
  };
}

/**
 * WP10c durable worker: the records kept in memory AND written to `store` under rec:<hash>, so a restarted worker
 * still serves the records of every flow it landed before (load() reads them back once, at start).
 */
export function persistentRecordStore(store: { put(k: string, v: Uint8Array): Promise<void>; get(k: string): Promise<Uint8Array | undefined>; keys(): Promise<string[]> }): RecordStore & { load(): Promise<number> } {
  const m = new Map<string, [Uint8Array, Uint8Array]>();
  return {
    put(r) {
      const h = createHash('sha256').update(r[0]).update(r[1]).digest('hex');
      if (m.has(h)) return;
      m.set(h, r);
      const v = new Uint8Array(4 + r[0].length + r[1].length);
      new DataView(v.buffer).setUint32(0, r[0].length, true);
      v.set(r[0], 4); v.set(r[1], 4 + r[0].length);
      void store.put(`rec:${h}`, v).catch(() => {});
    },
    get: (h) => m.get(h),
    async load() {
      let n = 0;
      for (const k of await store.keys()) {
        if (!k.startsWith('rec:')) continue;
        const v = await store.get(k);
        if (!v || v.length < 4) continue;
        const a = new DataView(v.buffer, v.byteOffset).getUint32(0, true);
        m.set(k.slice(4), [v.slice(4, 4 + a), v.slice(4 + a)]);
        n++;
      }
      return n;
    },
  };
}

const VJS_RECIPIENT_INDEX = 12;
const VJS_BUFFER_INDEX = 15;
const CHUNK_SCAN = 120;

/** The two records close the payload. When the last chunk is shorter than them (profile V61: 2,432 bytes against
 *  2,688), they start in the chunk before it: RECORDS_IN_PREV bytes there, the rest in the last chunk. */
const RECORDS_BYTES = 2 * RECORD_BYTES;
const RECORDS_IN_PREV = Math.max(0, RECORDS_BYTES - LAST_CHUNK_BYTES);

/** The read of a buffer's write_chunk data has reached the flow before this one (see chunkData). */
export function pastPreviousFlow(out: Uint8Array[]): boolean {
  const lasts = out.filter((d) => d[0] === CHUNKS - 1).length;
  return lasts >= 2 && (RECORDS_IN_PREV === 0 || out.filter((d) => d[0] === CHUNKS - 2).length >= 2);
}

/** The body of write_chunk data for chunk `chunk` of length `len` (index u8, length u32 LE, body), or undefined. */
function chunkBody(d: Uint8Array, chunk: number, len: number): Uint8Array | undefined {
  if (d.length < 5 || d[0] !== chunk) return undefined;
  if (new DataView(d.buffer, d.byteOffset).getUint32(1, true) !== len || d.length !== 5 + len) return undefined;
  return d.subarray(5);
}

/** The records closing a flow's payload, from the write_chunk data on its buffer, when they hash to the landed value.
 *  A reused buffer may show the last chunks of several flows: every pairing is tried, and only the landed hash picks. */
export function recordsFromChunks(datas: Uint8Array[], hashHex: string): [Uint8Array, Uint8Array] | undefined {
  const lasts = datas.map((d) => chunkBody(d, CHUNKS - 1, LAST_CHUNK_BYTES)).filter((b): b is Uint8Array => b !== undefined);
  const prevs = RECORDS_IN_PREV === 0 ? [new Uint8Array(0)] : datas.map((d) => chunkBody(d, CHUNKS - 2, CHUNK_BYTES)).filter((b): b is Uint8Array => b !== undefined);
  for (const last of lasts) {
    for (const prev of prevs) {
      const tail = new Uint8Array(RECORDS_BYTES);
      tail.set(prev.subarray(prev.length - RECORDS_IN_PREV), 0);
      tail.set(last.subarray(last.length - (RECORDS_BYTES - RECORDS_IN_PREV)), RECORDS_IN_PREV);
      if (createHash('sha256').update(tail).digest('hex') !== hashHex) continue;
      return [tail.slice(0, RECORD_BYTES), tail.slice(RECORD_BYTES)];
    }
  }
  return undefined;
}
const ZREC = new Uint8Array(RECORD_BYTES);

export function rpcEpochSource(rpc: MirrorRpc, o: { epochSlots: number; firstSlot: number; records: RecordStore; program?: PublicKey }): EpochSource {
  const program = o.program ?? ZK_SHIELDED;
  const startOf = (e: bigint) => o.firstSlot + Number(e) * o.epochSlots;
  const scan: { desc: { signature: string; slot: number; err: unknown }[]; done: boolean } = { desc: [], done: false };
  // the scan is shared: one update at a time (fifty wallets asking at once appended the same pages fifty times)
  let scanLock: Promise<void> = Promise.resolve();
  const locked = <T>(f: () => Promise<T>): Promise<T> => { const r = scanLock.then(f); scanLock = r.then(() => {}, () => {}); return r; };
  return {
    async lastCompletedEpoch() {
      const fin = await rpc.finalizedSlot();
      return BigInt(Math.floor((fin - o.firstSlot) / o.epochSlots) - 1);
    },
    async events(e) {
      const lo = startOf(e);
      const hi = lo + o.epochSlots;
      // WP10c: one shared scan of the program's signatures (newest first): older epochs extend it backwards, a newer
      // epoch reads only what landed since its top (a fresh worker re-paged the whole history for every epoch)
      const sigs = await locked(async () => {
        if (scan.desc.length === 0 || scan.desc[0].slot < hi) {
          const fresh: typeof scan.desc = [];
          let before: string | undefined;
          const top = scan.desc[0]?.signature;
          const topSlot = scan.desc[0]?.slot ?? -1;
          outer: for (;;) {
            const page = await rpc.signatures(program, { before, limit: 1_000 });
            if (page.length === 0) { if (!top) scan.done = true; break; }
            for (const s of page) { if (s.signature === top || s.slot < topSlot) break outer; fresh.push(s); }
            before = page[page.length - 1].signature;
            if (!top && page[page.length - 1].slot < lo) break;
          }
          scan.desc = [...fresh, ...scan.desc];
        }
        while (!scan.done && scan.desc[scan.desc.length - 1].slot >= lo) {
          const page = await rpc.signatures(program, { before: scan.desc[scan.desc.length - 1].signature, limit: 1_000 });
          if (page.length === 0) { scan.done = true; break; }
          scan.desc.push(...page);
        }
        const seen = new Set<string>();
        return scan.desc.filter((s) => !s.err && s.slot >= lo && s.slot < hi && !seen.has(s.signature) && (seen.add(s.signature), true)).map((s) => s.signature);
      });
      sigs.reverse(); // landing order
      const out: Uint8Array[] = [];
      for (const sig of sigs) {
        const tx = await rpc.transaction(sig);
        if (!tx || tx.err) continue;
        const fields: Uint8Array[] = [];
        for (const line of tx.logMessages) {
          const m = /^Program data: (.+)$/.exec(line);
          if (m) for (const f of m[1].split(' ')) fields.push(new Uint8Array(Buffer.from(f, 'base64')));
        }
        const pool = fields.filter((f) => f.length > 7 && /^P1V2(DEP|MIG|VJS|FLB|CKP)$/.test(String.fromCharCode(...f.subarray(0, 7))));
        if (pool.length === 0) continue;
        const vjs = pool.find((f) => String.fromCharCode(...f.subarray(0, 7)) === 'P1V2VJS');
        let recipient: Uint8Array = new Uint8Array(32);
        let vOut = 0n;
        let records: [Uint8Array, Uint8Array] = [ZREC, ZREC];
        if (vjs) {
          const hashHex = Buffer.from(vjs.subarray(167, 199)).toString('hex');
          let got = o.records.get(hashHex);
          const bi = tx.vjsAccounts?.[VJS_BUFFER_INDEX];
          if (!got && bi !== undefined && rpc.chunkData) {
            // w1fix: the read stops at the last chunk whose records hash to the landed value (a fresh worker read the
            // flow before it too: about 2,000 transactions for a window of 20 payments, 3 minutes on devnet)
            got = recordsFromChunks(await rpc.chunkData(tx.accountKeys[bi], sig, CHUNK_SCAN, (d) => !!recordsFromChunks(d, hashHex)), hashHex);
            if (got) o.records.put(got);
          }
          records = got ?? records;
          const ri = tx.vjsAccounts?.[VJS_RECIPIENT_INDEX];
          if (ri !== undefined && ri !== 0) {
            const delta = tx.postBalances[ri] - tx.preBalances[ri];
            if (delta > 0) { recipient = new PublicKey(tx.accountKeys[ri]).toBytes(); vOut = BigInt(delta); }
          }
        }
        out.push(encodeTxMeta({ slot: BigInt(tx.slot), unixTs: tx.blockTime ?? 0, feePayer: new PublicKey(tx.accountKeys[0]).toBytes(), recipient, vOut, records }));
        out.push(...pool);
      }
      return out;
    },
  };
}

/** One raw JSON-RPC call (the result field), for reads @solana/web3.js does not decode. */
export type RawRpc = (method: string, params: unknown[]) => Promise<unknown>;

export interface RawRpcOptions {
  /** one request's limit, its answer read included (default 15,000 ms) */
  timeoutMs?: number;
  /** tries of one call (default 4) */
  tries?: number;
  /** the wait before the second try, doubled before each next one (default 1,000 ms) */
  backoffMs?: number;
  /** one line per failed try: the method and the error, never the endpoint (its URL carries the provider's key) */
  log?: (line: string) => void;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * w1fix-2026-10-17 (finding W1): every read of the mirror goes through here, each try cut after timeoutMs and tried again
 * after a growing wait. Without a timeout a read the RPC never answered held a fresh worker's catch-up for minutes
 * (about one window per 3 minutes in the xlock local run: Node's fetch waits 300 s for headers). An error the RPC gives
 * in its answer (a JSON-RPC error) is tried again too: a rate limit says so there.
 */
export function rawRpcOf(endpoint: string, o: RawRpcOptions = {}): RawRpc {
  const f = o.fetch ?? fetch;
  const tries = Math.max(1, o.tries ?? 4);
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  return async (method, params) => {
    for (let k = 1; ; k++) {
      try {
        const res = await f(endpoint, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          signal: AbortSignal.timeout(o.timeoutMs ?? 15_000),
        });
        const j = (await res.json().catch(() => { throw new Error(`HTTP ${res.status}`); })) as { result?: unknown; error?: { message?: string } };
        if (j.error) throw new Error(j.error.message ?? 'rpc error');
        return j.result ?? null;
      } catch (e) {
        const why = ((e as Error).name === 'TimeoutError' ? `no answer in ${o.timeoutMs ?? 15_000} ms` : String((e as Error).message)).replace(/https?:\/\/\S+/g, '<rpc>').slice(0, 120);
        o.log?.(`mirror rpc: ${method} failed (try ${k} of ${tries}): ${why}`);
        if (k >= tries) throw new Error(`${method}: ${why}`);
        await sleep((o.backoffMs ?? 1_000) * 2 ** (k - 1));
      }
    }
  };
}

interface JsonTx {
  slot: number; blockTime: number | null;
  meta: { err: unknown; logMessages?: string[]; preBalances?: number[]; postBalances?: number[]; loadedAddresses?: { writable: string[]; readonly: string[] } } | null;
  transaction: { message: { accountKeys: string[]; instructions: { programIdIndex: number; accounts: number[]; data: string }[] } };
}

type SigInfo = { signature: string; slot: number; err: unknown };

/**
 * MirrorRpc over raw JSON-RPC (the endpoint of `conn`); transactions are read with version 1 accepted, because the
 * relayer sends its 3,840-byte chunk writes as version-1 transactions (chain/txv1.ts) and getTransaction with
 * maxSupportedTransactionVersion 0 refuses them (WP10 devnet finding, 2026-10-04). w1fix-2026-10-17: the slot and the
 * signatures are read there too (they went through @solana/web3.js, which has no timeout), so every read of the mirror
 * has rawRpcOf's timeout, tries and log line.
 */
export function connectionMirrorRpc(conn: Pick<import('@solana/web3.js').Connection, 'rpcEndpoint'>, raw: RawRpc = rawRpcOf(conn.rpcEndpoint)): MirrorRpc {
  const b58 = getBase58Encoder();
  const getTx = (sig: string) => raw('getTransaction', [sig, { encoding: 'json', commitment: 'finalized', maxSupportedTransactionVersion: 1 }]) as Promise<JsonTx | null>;
  const sigsOf = async (address: string, before: string | undefined, limit: number): Promise<SigInfo[]> =>
    ((await raw('getSignaturesForAddress', [address, { commitment: 'finalized', limit, ...(before ? { before } : {}) }])) as SigInfo[] | null) ?? [];
  const vjsDisc = createHash('sha256').update('global:vp_vjs').digest().subarray(0, 8);
  const chunkDisc = createHash('sha256').update('global:write_chunk').digest().subarray(0, 8);
  return {
    finalizedSlot: async () => Number(await raw('getSlot', [{ commitment: 'finalized' }])),
    async signatures(program, opts) {
      const r = await sigsOf(program.toBase58(), opts.before, opts.limit);
      return r.map((s) => ({ signature: s.signature, slot: s.slot, err: s.err }));
    },
    async transaction(sig) {
      const t = await getTx(sig);
      if (!t || !t.meta) return null;
      // v0 (a claim's pool transaction through the lookup table): static keys, then the loaded writable and readonly ones
      const keys = [...t.transaction.message.accountKeys, ...(t.meta.loadedAddresses?.writable ?? []), ...(t.meta.loadedAddresses?.readonly ?? [])];
      const pidx = keys.indexOf(ZK_SHIELDED.toBase58());
      const ix = t.transaction.message.instructions.find((c) => c.programIdIndex === pidx && Buffer.from(b58.encode(c.data).subarray(0, 8)).equals(vjsDisc));
      return {
        slot: t.slot, blockTime: t.blockTime ?? null, err: t.meta.err as never, logMessages: t.meta.logMessages ?? [], accountKeys: keys,
        vjsAccounts: ix?.accounts, preBalances: t.meta.preBalances ?? [], postBalances: t.meta.postBalances ?? [],
      };
    },
    async chunkData(buffer, before, limit, enough) {
      const sigs = await sigsOf(buffer, before, limit);
      const out: Uint8Array[] = [];
      for (const s of sigs) {
        if (s.err) continue;
        const t = await getTx(s.signature);
        if (!t) continue;
        const keys = t.transaction.message.accountKeys;
        for (const c of t.transaction.message.instructions) {
          const data = b58.encode(c.data);
          if (keys[c.programIdIndex] === VERIFIER_V2.toBase58() && Buffer.from(data.subarray(0, 8)).equals(chunkDisc)) out.push(Uint8Array.from(data.subarray(8)));
        }
        // newest first before the pool tx: this flow's last chunks are normally the first met; the hash check picks them.
        // Without a match the read ends once it has passed into the flow before: two last chunks seen, and two of the
        // chunk before the last when the records start there (profile V61)
        if (enough?.(out) || pastPreviousFlow(out)) break;
      }
      return out;
    },
  };
}
