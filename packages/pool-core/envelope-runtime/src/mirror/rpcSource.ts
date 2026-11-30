/**
 * The mirror's source of pool events (Node only): the pool program's
 * transactions of each completed epoch, read once from an RPC, turned into the
 * window events the wallet replays (a TXM meta then the pool's own log fields).
 * The records of a VJS come from the record store our relayer fills (keyed by
 * their hash, which the wallet checks against the landed log); for a VJS that
 * another submitter landed, the chunk reader takes them from the last
 * write_chunk on the flow's buffer (the records close the payload), checked
 * against the same hash. The queries here are the mirror's own, by program,
 * epoch and pool buffer, never by a wallet's note.
 *
 * privacy-2026-11 fix 6 (plan review P9): for each new deposit wallet the mirror
 * also reads, once, who first funded it (public data: the wallet's oldest
 * transactions), and the window carries it in the deposit's meta (sync.ts
 * depositFunder), so every wallet's guard groups a seeded crowd without asking
 * anything about anyone.
 */
import { createHash } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { getBase58Encoder } from '@solana/kit';
import { CHUNK_BYTES, CHUNKS, LAST_CHUNK_BYTES, RECORD_BYTES } from '../constants';
import { encodeDepositAttribution, encodeTxMeta } from '../sync';
import { disc, VERIFIER_V2, ZK_SHIELDED } from '../chain/ix';
import { parsePoolLog } from '../../../src/chain/logs';
import type { EpochSource } from '../../../src/mirror/index';

export interface RawTx {
  slot: number;
  blockTime: number | null;
  err: unknown;
  logMessages: string[];
  accountKeys: string[];
  /** the vp_vjs instruction's account indices, when present */
  vjsAccounts?: number[];
  /** Top-level deposit instruction, authorized signer and deposit log emitted by the pool. */
  deposit?: { pool: string; signer: string; field: string };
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
  /**
   * privacy-2026-11 fix 6: the address that sent `address` its first SOL, null when unknown (a history longer than the
   * mirror reads, or no SOL transfer into it among its first transactions)
   */
  firstFunder?(address: string, beforeSlot?: number): Promise<string | null>;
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
const ZERO32 = new Uint8Array(32);
/** fix 6: the signature pages of a wallet the mirror reads back to its first transaction (1,000 each) */
export const FUNDER_PAGES = 3;
/** fix 6: the first successful transactions of a wallet the mirror reads for a SOL transfer into it */
export const FUNDER_TXS = 3;

export function rpcEpochSource(rpc: MirrorRpc, o: { epochSlots: number; firstSlot: number; records: RecordStore; program?: PublicKey; readConcurrency?: number }): EpochSource {
  const program = o.program ?? ZK_SHIELDED;
  const concurrency = o.readConcurrency ?? 4;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) throw new RangeError('mirror read concurrency must be 1 through 4');
  // Shared by all windows of this mirror, including signature pages, record recovery and funding
  // lookups. Each of the latter follows its own sequential RPC chain and stops at the first match.
  let reading = 0;
  const waiting: Array<() => void> = [];
  async function read<T>(op: () => Promise<T>): Promise<T> {
    if (reading < concurrency) reading++;
    else await new Promise<void>(resolve => waiting.push(resolve));
    try { return await op(); }
    finally {
      const next = waiting.shift();
      if (next) next();
      else reading--;
    }
  }
  async function* transactionsInOrder(signatures: string[]) {
    for (let i = 0; i < signatures.length; i += concurrency) {
      const group = signatures.slice(i, i + concurrency);
      const txs = await Promise.all(group.map(sig => read(() => rpc.transaction(sig))));
      for (const [j, sig] of group.entries()) yield [sig, txs[j]] as const;
    }
  }
  const startOf = (e: bigint) => o.firstSlot + Number(e) * o.epochSlots;
  const scan: { desc: { signature: string; slot: number; err: unknown }[]; done: boolean } = { desc: [], done: false };
  // fix 6: one lookup per deposit wallet (an answer is kept, a failure is tried again at the wallet's next deposit)
  const funders = new Map<string, { bytes: Uint8Array; beforeSlot: number }>();
  const funderOf = async (address: string, beforeSlot: number): Promise<Uint8Array> => {
    const known = funders.get(address);
    if (known && known.beforeSlot <= beforeSlot) return known.bytes;
    if (!rpc.firstFunder) return ZERO32;
    let f: string | null;
    try {
      f = await read(() => rpc.firstFunder!(address, beforeSlot));
    } catch {
      return ZERO32;
    }
    const b = f ? new PublicKey(f).toBytes() : ZERO32;
    if (f) funders.set(address, { bytes: b, beforeSlot });
    return b;
  };
  // the scan is shared: one update at a time (fifty wallets asking at once appended the same pages fifty times)
  let scanLock: Promise<void> = Promise.resolve();
  const locked = <T>(f: () => Promise<T>): Promise<T> => { const r = scanLock.then(f); scanLock = r.then(() => {}, () => {}); return r; };
  return {
    async lastCompletedEpoch() {
      const fin = await read(() => rpc.finalizedSlot());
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
            const page = await read(() => rpc.signatures(program, { before, limit: 1_000 }));
            if (page.length === 0) { if (!top) scan.done = true; break; }
            for (const s of page) { if (s.signature === top || s.slot < topSlot) break outer; fresh.push(s); }
            before = page[page.length - 1].signature;
            if (!top && page[page.length - 1].slot < lo) break;
          }
          scan.desc = [...fresh, ...scan.desc];
        }
        while (!scan.done && scan.desc[scan.desc.length - 1].slot >= lo) {
          const page = await read(() => rpc.signatures(program, { before: scan.desc[scan.desc.length - 1].signature, limit: 1_000 }));
          if (page.length === 0) { scan.done = true; break; }
          scan.desc.push(...page);
        }
        const seen = new Set<string>();
        return scan.desc.filter((s) => !s.err && s.slot >= lo && s.slot < hi && !seen.has(s.signature) && (seen.add(s.signature), true)).map((s) => s.signature);
      });
      sigs.reverse(); // landing order
      const out: Uint8Array[] = [];
      for await (const [sig, tx] of transactionsInOrder(sigs)) {
        if (!tx) throw new Error('Missing finalized pool transaction');
        if (tx.err) continue;
        const fields: Uint8Array[] = [];
        const stack: string[] = [];
        for (const line of tx.logMessages) {
          const call = /^Program (\w+) invoke \[\d+\]$/.exec(line);
          if (call) { stack.push(call[1]); continue; }
          if (/^Program \w+ (success|failed:.*)$/.test(line)) { stack.pop(); continue; }
          if (stack.at(-1) !== program.toBase58()) continue;
          const m = /^Program data: (.+)$/.exec(line);
          if (m) for (const f of m[1].split(' ')) fields.push(new Uint8Array(Buffer.from(f, 'base64')));
        }
        const pool = fields.filter((f) => f.length > 7 && /^P1V2(DEP|MIG|VJS|FLB|CKP)$/.test(String.fromCharCode(...f.subarray(0, 7))));
        if (pool.length === 0) continue;
        const vjs = pool.find((f) => String.fromCharCode(...f.subarray(0, 7)) === 'P1V2VJS');
        const dep = pool.some((f) => String.fromCharCode(...f.subarray(0, 7)) === 'P1V2DEP');
        // fix 6: a deposit has no exit; its recipient field carries the deposit wallet's first funder
        let recipient: Uint8Array = !vjs && dep ? await funderOf(tx.accountKeys[0], tx.slot) : new Uint8Array(32);
        let vOut = 0n;
        let records: [Uint8Array, Uint8Array] = [ZREC, ZREC];
        if (vjs) {
          const hashHex = Buffer.from(vjs.subarray(167, 199)).toString('hex');
          let got = o.records.get(hashHex);
          const bi = tx.vjsAccounts?.[VJS_BUFFER_INDEX];
          if (!got && bi !== undefined && rpc.chunkData) {
            // w1fix: the read stops at the last chunk whose records hash to the landed value (a fresh worker read the
            // flow before it too: about 2,000 transactions for a window of 20 payments, 3 minutes on devnet)
            got = recordsFromChunks(await read(() => rpc.chunkData!(tx.accountKeys[bi], sig, CHUNK_SCAN, (d) => !!recordsFromChunks(d, hashHex))), hashHex);
            if (got) o.records.put(got);
          }
          if (!got && createHash('sha256').update(ZREC).update(ZREC).digest('hex') !== hashHex) {
            throw new Error('Finalized envelope records are unavailable');
          }
          records = got ?? records;
          const ri = tx.vjsAccounts?.[VJS_RECIPIENT_INDEX];
          if (ri !== undefined && ri !== 0) {
            const delta = tx.postBalances[ri] - tx.preBalances[ri];
            if (delta > 0) { recipient = new PublicKey(tx.accountKeys[ri]).toBytes(); vOut = BigInt(delta); }
          }
        }
        out.push(encodeTxMeta({ slot: BigInt(tx.slot), unixTs: tx.blockTime ?? 0, feePayer: new PublicKey(tx.accountKeys[0]).toBytes(), recipient, vOut, records }));
        for (const field of pool) {
          if (tx.deposit && Buffer.from(field).toString('base64') === tx.deposit.field &&
              pool.filter(f => Buffer.from(f).equals(field)).length === 1) {
            const funder = tx.deposit.signer === tx.accountKeys[0] && !vjs ? recipient : await funderOf(tx.deposit.signer, tx.slot);
            out.push(encodeDepositAttribution({ pool: new PublicKey(tx.deposit.pool).toBytes(), signer: new PublicKey(tx.deposit.signer).toBytes(), funder }));
          }
          out.push(field);
        }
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

type ParsedIx = { program?: string; parsed?: { type?: string; info?: Record<string, unknown> } };
interface ParsedTx {
  meta: { err: unknown; innerInstructions?: { index?: number; instructions: ParsedIx[] }[] } | null;
  transaction: { message: { instructions: ParsedIx[] } };
}

/**
 * fix 6: the source of the first SOL transfer into `address` in one transaction (jsonParsed): a system transfer, a
 * transfer with seed, or an account created for it, at the top level or inside a program's call
 */
export function solSourceInto(tx: ParsedTx | null, address: string): string | null {
  if (!tx || !tx.meta || tx.meta.err) return null;
  const outer = tx.transaction.message.instructions;
  const inner = tx.meta.innerInstructions ?? [];
  const all = outer.flatMap((ix, idx) => [ix, ...inner.filter(group => (group.index ?? (outer.length === 1 ? 0 : -1)) === idx).flatMap(group => group.instructions)]);
  for (const ix of all) {
    if (ix.program !== 'system' || !ix.parsed?.info) continue;
    const i = ix.parsed.info;
    if (!['transfer', 'transferWithSeed', 'createAccount', 'createAccountWithSeed'].includes(ix.parsed.type ?? '') ||
        typeof i.lamports !== 'number' || !Number.isFinite(i.lamports) || i.lamports <= 0) continue;
    const into = i.destination === address || i.newAccount === address;
    const from = typeof i.source === 'string' ? i.source : null;
    if (into && from && from !== address) return from;
  }
  return null;
}

interface JsonTx {
  slot: number; blockTime: number | null;
  meta: { err: unknown; logMessages?: string[]; preBalances?: number[]; postBalances?: number[]; loadedAddresses?: { writable: string[]; readonly: string[] } } | null;
  transaction: { message: { header?: { numRequiredSignatures: number }; accountKeys: string[]; instructions: { programIdIndex: number; accounts: number[]; data: string }[] } };
}

const depositDisc = Buffer.from(disc('vp_deposit'));
const envelopeDisc = Buffer.from(disc('vp_deposit_envelope'));
/** D75: the door + 3F deposit names the credit it expects after the fee (64 data bytes, 88 base58 characters at most) */
const prepaidEnvelopeDisc = Buffer.from(disc('vp_deposit_envelope_prepaid'));
const base58 = getBase58Encoder();

/** Attribute a successful outer deposit only when its own runtime frame emitted the matching commitment. */
function authenticatedDeposit(t: JsonTx, keys: string[], pidx: number): RawTx['deposit'] {
  if (pidx < 0 || t.meta?.err !== null) return;
  const msg = t.transaction.message;
  const poolInstructions = msg.instructions.filter(ix => ix.programIdIndex === pidx);
  if (poolInstructions.length !== 1) return;
  const ix = poolInstructions[0];
  const signerIndex = ix.accounts[0];
  if (ix.data.length > 88 || !(signerIndex >= 0 && signerIndex < (msg.header?.numRequiredSignatures ?? 0)) || !keys[ix.accounts[1]]) return;
  const data = Buffer.from(base58.encode(ix.data));
  if (!(data.length === 48 && data.subarray(0, 8).equals(depositDisc)) &&
      !(data.length === 56 && data.subarray(0, 8).equals(envelopeDisc)) &&
      !(data.length === 64 && data.subarray(0, 8).equals(prepaidEnvelopeDisc))) return;
  const program = keys[pidx];
  const stack: string[] = [];
  let deposit: RawTx['deposit'];
  let finished = false;
  for (const line of t.meta.logMessages ?? []) {
    const enter = /^Program (\S+) invoke \[(\d+)\]$/.exec(line);
    if (enter) {
      if (Number(enter[2]) !== stack.length + 1) return;
      stack.push(enter[1]);
      continue;
    }
    const leave = /^Program (\S+) (success|failed: .*)$/.exec(line);
    if (leave) {
      if (stack.pop() !== leave[1]) return;
      if (!stack.length && leave[1] === program) finished = leave[2] === 'success';
      continue;
    }
    if (stack.length !== 1 || stack[0] !== program || !line.startsWith('Program data: ')) continue;
    const field = line.slice(14);
    const log = parsePoolLog(Buffer.from(field, 'base64'));
    if (log?.kind !== 'deposit' || log.migrated) continue;
    if (deposit || !Buffer.from(log.x).equals(data.subarray(-32))) return;
    deposit = { pool: keys[ix.accounts[1]], signer: keys[signerIndex], field };
  }
  if (finished && !stack.length) return deposit;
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
  const sigsOf = async (address: string, before: string | undefined, limit: number): Promise<SigInfo[]> => {
    const rows = await raw('getSignaturesForAddress', [address, { commitment: 'finalized', limit, ...(before ? { before } : {}) }]);
    if (!Array.isArray(rows)) throw new Error('Missing finalized signature page');
    return rows as SigInfo[];
  };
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
      if (!t || !t.meta || !Array.isArray(t.meta.logMessages)) return null;
      // v0 (a claim's pool transaction through the lookup table): static keys, then the loaded writable and readonly ones
      const keys = [...t.transaction.message.accountKeys, ...(t.meta.loadedAddresses?.writable ?? []), ...(t.meta.loadedAddresses?.readonly ?? [])];
      const pidx = keys.indexOf(ZK_SHIELDED.toBase58());
      const ix = t.transaction.message.instructions.find((c) => c.programIdIndex === pidx && Buffer.from(b58.encode(c.data).subarray(0, 8)).equals(vjsDisc));
      return {
        slot: t.slot, blockTime: t.blockTime ?? null, err: t.meta.err as never, logMessages: t.meta.logMessages ?? [], accountKeys: keys,
        vjsAccounts: ix?.accounts, deposit: authenticatedDeposit(t, keys, pidx), preBalances: t.meta.preBalances ?? [], postBalances: t.meta.postBalances ?? [],
      };
    },
    async firstFunder(address, beforeSlot = Infinity) {
      // back to the wallet's first transaction: a history longer than FUNDER_PAGES pages stays unknown
      let before: string | undefined;
      let last: SigInfo[] = [];
      let reached = false;
      for (let k = 0; k < FUNDER_PAGES; k++) {
        const page = await sigsOf(address, before, 1_000);
        if (page.length > 0) last = page;
        if (page.length < 1_000) { reached = true; break; }
        before = page[page.length - 1].signature;
      }
      if (!reached) return null;
      const first = last.filter((x) => !x.err).reverse().slice(0, FUNDER_TXS);
      for (const x of first) {
        if (x.slot >= beforeSlot) return null;
        const t = (await raw('getTransaction', [x.signature, { encoding: 'jsonParsed', commitment: 'finalized', maxSupportedTransactionVersion: 1 }])) as ParsedTx | null;
        if (!t?.meta) return null;
        const from = solSourceInto(t, address);
        if (from) return from;
      }
      return null;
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
