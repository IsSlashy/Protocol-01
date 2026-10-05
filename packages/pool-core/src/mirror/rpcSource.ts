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
import { CHUNKS, LAST_CHUNK_BYTES, RECORD_BYTES } from '../constants';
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
  /** write_chunk instruction data (after the discriminator) of the transactions on a pool buffer before `before`, newest first */
  chunkData?(buffer: string, before: string, limit: number): Promise<Uint8Array[]>;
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

const VJS_RECIPIENT_INDEX = 12;
const VJS_BUFFER_INDEX = 15;
const CHUNK_SCAN = 120;

/** The records closing a flow's payload, from the write_chunk data on its buffer, when they hash to the landed value. */
export function recordsFromChunks(datas: Uint8Array[], hashHex: string): [Uint8Array, Uint8Array] | undefined {
  for (const d of datas) {
    if (d.length < 5 || d[0] !== CHUNKS - 1) continue;
    const len = new DataView(d.buffer, d.byteOffset).getUint32(1, true);
    if (len !== LAST_CHUNK_BYTES || d.length !== 5 + len) continue;
    const tail = d.subarray(5 + len - 2 * RECORD_BYTES);
    if (createHash('sha256').update(tail).digest('hex') !== hashHex) continue;
    return [tail.slice(0, RECORD_BYTES), tail.slice(RECORD_BYTES)];
  }
  return undefined;
}
const ZREC = new Uint8Array(RECORD_BYTES);

export function rpcEpochSource(rpc: MirrorRpc, o: { epochSlots: number; firstSlot: number; records: RecordStore; program?: PublicKey }): EpochSource {
  const program = o.program ?? ZK_SHIELDED;
  const startOf = (e: bigint) => o.firstSlot + Number(e) * o.epochSlots;
  return {
    async lastCompletedEpoch() {
      const fin = await rpc.finalizedSlot();
      return BigInt(Math.floor((fin - o.firstSlot) / o.epochSlots) - 1);
    },
    async events(e) {
      const lo = startOf(e);
      const hi = lo + o.epochSlots;
      const sigs: string[] = [];
      let before: string | undefined;
      for (;;) {
        const page = await rpc.signatures(program, { before, limit: 1_000 });
        if (page.length === 0) break;
        for (const s of page) if (!s.err && s.slot >= lo && s.slot < hi) sigs.push(s.signature);
        before = page[page.length - 1].signature;
        if (page[page.length - 1].slot < lo) break;
      }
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
            got = recordsFromChunks(await rpc.chunkData(tx.accountKeys[bi], sig, CHUNK_SCAN), hashHex);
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

export function rawRpcOf(endpoint: string): RawRpc {
  return async (method, params) => {
    const res = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const j = (await res.json()) as { result?: unknown; error?: { message?: string } };
    if (j.error) throw new Error(`${method}: ${j.error.message ?? 'rpc error'}`);
    return j.result ?? null;
  };
}

interface JsonTx {
  slot: number; blockTime: number | null;
  meta: { err: unknown; logMessages?: string[]; preBalances?: number[]; postBalances?: number[]; loadedAddresses?: { writable: string[]; readonly: string[] } } | null;
  transaction: { message: { accountKeys: string[]; instructions: { programIdIndex: number; accounts: number[]; data: string }[] } };
}

/**
 * MirrorRpc over @solana/web3.js for signatures and slots; transactions are read by raw JSON-RPC with version 1
 * accepted, because the relayer sends its 3,840-byte chunk writes as version-1 transactions (chain/txv1.ts) and
 * getTransaction with maxSupportedTransactionVersion 0 refuses them (WP10 devnet finding, 2026-10-04).
 */
export function connectionMirrorRpc(conn: import('@solana/web3.js').Connection, raw: RawRpc = rawRpcOf(conn.rpcEndpoint)): MirrorRpc {
  const b58 = getBase58Encoder();
  const getTx = (sig: string) => raw('getTransaction', [sig, { encoding: 'json', commitment: 'finalized', maxSupportedTransactionVersion: 1 }]) as Promise<JsonTx | null>;
  const vjsDisc = createHash('sha256').update('global:vp_vjs').digest().subarray(0, 8);
  const chunkDisc = createHash('sha256').update('global:write_chunk').digest().subarray(0, 8);
  return {
    finalizedSlot: () => conn.getSlot('finalized'),
    async signatures(program, opts) {
      const r = await conn.getSignaturesForAddress(program, { before: opts.before, limit: opts.limit }, 'finalized');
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
    async chunkData(buffer, before, limit) {
      const sigs = await conn.getSignaturesForAddress(new PublicKey(buffer), { before, limit }, 'finalized');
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
        // newest first before the pool tx: this flow's last chunk is normally the first met; the hash check picks it
        if (out.filter((d) => d[0] === CHUNKS - 1).length >= 2) break;
      }
      return out;
    },
  };
}
