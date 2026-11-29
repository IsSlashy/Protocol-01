/**
 * T6 item 4 (frontier run 2026-11-03, lane t6): the proof age a chain reader sees, per pool transaction.
 *
 * Every pool transaction (vp_vjs) proves against one checkpoint row and names it in public: T_LO (public input 26) is
 * the row's slot, T_HI = T_LO + W, B_DEP (24) the row's deposit bound (zk_shielded value_pool/ix.rs:851-870, check_row).
 * The inputs are not in the pool transaction (its data is the discriminator alone, pool-core chain/ix.ts vpVjs): they
 * are the first 320 bytes of the relayer's stage, written just before by vp_stage_write (chain/flow.ts stageWrites,
 * chain/nft.ts stagePayload: 40 x u64 LE, then the row index u64, R_w, two witnesses). So
 *   age = landing slot - T_LO
 * is public for every payment. A discreet release is never before T_LO + E (relayer/index.ts: lo = tLo + epochSlots),
 * so an age below E marks an immediate send; above it, either path. The boundary is on the safe side: a discreet
 * landing is its release slot plus the flow, so ages from E to E plus the shortest flow are immediate sends too and
 * are reported as 'either'.
 *
 * What the reader does (review repair 2026-11-10):
 *   - the stage is one account per relayer key, rewritten by every flow. Its state at a pool transaction is rebuilt
 *     from the stage writes before it, applied in chain order, so the NEWEST write of an offset wins, as on chain. A
 *     flow cut after its stage writes leaves old bytes behind; the next flow overwrites them and so does this reader;
 *   - a FAILED transaction changed nothing on chain: failed pool transactions and failed stage writes are skipped;
 *   - --n counts POOL TRANSACTIONS. The signatures of the program hold deposits, reservations, stage writes, flushes
 *     and checkpoints too, so the reader pages back until n pool transactions are read, the history ends or
 *     --max-sigs signatures were looked at, and says which;
 *   - E and W are READ from the pool's config account (account 1 of vp_vjs), never assumed;
 *   - a statement whose T_HI - T_LO is not the config's W is reported apart and kept out of the summary;
 *   - an RPC error ends the run with the rows read so far and the error in the output (exit 1).
 *
 * DRY RUN by default: prints the plan, contacts nothing. Live (the founder's go, liveGate.mts): --live, the
 * STYX_T6_FOUNDER_GO phrase of the day and P01_T6_RPC_URL (an RPC the founder picks). It contacts that one host and
 * no other. Read-only: getSignaturesForAddress, getTransaction, getAccountInfo; it never signs or sends a
 * transaction and reads no key file.
 *   tsx scripts/bench/t6/proofAge.mts [--n 200] [--max-sigs 20000] [--out file.json] [--live]
 */
import { writeFileSync } from 'node:fs';
import { disc, ZK_SHIELDED } from '../../../packages/pool-core/src/chain/ix.ts';
import { paramsFromConfig } from '../../../packages/pool-core/src/chain/poolChain.ts';
import { PUBLIC_FELTS } from '../../../packages/pool-core/src/constants.ts';
import { gateOrExit, GO_ENV } from './liveGate.mts';

export const PI_B_DEP = 24;
export const PI_T_LO = 26;
export const PI_T_HI = 27;
/** the stage's public inputs and row index: 40 x 8 + 8 bytes */
export const STAGE_HEAD = PUBLIC_FELTS * 8 + 8;
/** account indices in vp_vjs (chain/ix.ts vpVjs keys): the pool config and the relayer's stage PDA */
export const VJS_CONFIG_ACCOUNT = 1;
export const VJS_STAGE_ACCOUNT = 11;
/** signatures asked per page (the RPC's maximum is 1,000) */
export const SIG_PAGE = 1_000;
/** stage signatures read back from one pool transaction before giving up on its stage */
export const STAGE_BACK_MAX = 100;

const STAGE_DISC = disc('vp_stage_write');
const VJS_DISC = disc('vp_vjs');
const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const u32 = (b: Uint8Array, o: number) => new DataView(b.buffer, b.byteOffset + o, 4).getUint32(0, true);
const u64 = (b: Uint8Array, o: number) => new DataView(b.buffer, b.byteOffset + o, 8).getBigUint64(0, true);

export interface StagePiece { offset: number; bytes: Uint8Array }

/** one vp_stage_write instruction's data (disc 8 | offset u32 | len u32 | bytes, chain/ix.ts vpStageWrite), or null */
export function stageWriteOf(data: Uint8Array): StagePiece | null {
  if (data.length < 16 || !eq(data.subarray(0, 8), STAGE_DISC)) return null;
  const offset = u32(data, 8);
  const len = u32(data, 12);
  if (data.length !== 16 + len) return null;
  return { offset, bytes: data.subarray(16) };
}

export const isVjs = (data: Uint8Array) => data.length === 8 && eq(data, VJS_DISC);

/**
 * The stage's first STAGE_HEAD bytes from its writes IN CHAIN ORDER (oldest first): a later write overwrites an
 * earlier one, as the account does. Null when the writes do not cover the head.
 */
export function stageHead(piecesOldestFirst: readonly StagePiece[]): Uint8Array | null {
  const out = new Uint8Array(STAGE_HEAD);
  const have = new Uint8Array(STAGE_HEAD);
  for (const p of piecesOldestFirst) {
    for (let i = 0; i < p.bytes.length; i++) {
      const at = p.offset + i;
      if (at >= STAGE_HEAD) break;
      out[at] = p.bytes[i];
      have[at] = 1;
    }
  }
  return have.every((x) => x === 1) ? out : null;
}

/** one transaction that named the stage PDA, as the walk back from a pool transaction meets it */
export interface StageTx {
  failed: boolean; vjs: boolean; pieces: StagePiece[];
  /** the transaction could not be read: what it wrote is unknown, so the head before it is unknown too */
  unreadable?: boolean;
}

/**
 * The stage head a pool transaction read, from the transactions that named its stage PDA BEFORE it, newest first (the
 * order getSignaturesForAddress returns). Failed transactions wrote nothing and are skipped. The walk ends at the
 * previous pool transaction of this stage (what that flow staged is older than everything collected) or as soon as the
 * collected writes cover the head (an older write cannot change a byte a newer one set). Null when not covered, or
 * when a transaction met on the way could not be read.
 */
export function stageHeadBefore(newestFirst: Iterable<StageTx>): Uint8Array | null {
  const chainOrder: StagePiece[] = [];
  for (const tx of newestFirst) {
    if (tx.unreadable) return null;
    if (tx.failed) continue;
    if (tx.vjs) break;
    chainOrder.unshift(...tx.pieces);
    const head = stageHead(chainOrder);
    if (head) return head;
  }
  return stageHead(chainOrder);
}

export interface StageStatement { tLo: bigint; tHi: bigint; bDep: bigint; row: bigint }
export function statementOf(head: Uint8Array): StageStatement {
  if (head.length < STAGE_HEAD) throw new Error('stage head: too short');
  return { tLo: u64(head, PI_T_LO * 8), tHi: u64(head, PI_T_HI * 8), bDep: u64(head, PI_B_DEP * 8), row: u64(head, PUBLIC_FELTS * 8) };
}

/**
 * What the age says of the path: below E only an immediate send lands; from E on, either. E is the pool's epoch in
 * slots, read from its config account by the caller: there is no default.
 */
export function pathOf(ageSlots: bigint, epochSlots: bigint): 'immediate' | 'either' {
  if (typeof epochSlots !== 'bigint' || epochSlots <= 0n) throw new Error('pathOf: the epoch must be read from the config');
  return ageSlots < epochSlots ? 'immediate' : 'either';
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function b58decode(s: string): Uint8Array {
  let n = 0n;
  for (const c of s) {
    const v = B58.indexOf(c);
    if (v < 0) throw new Error('base58: bad character');
    n = n * 58n + BigInt(v);
  }
  const bytes: number[] = [];
  while (n > 0n) { bytes.push(Number(n & 0xffn)); n >>= 8n; }
  for (const c of s) { if (c === '1') bytes.push(0); else break; }
  return Uint8Array.from(bytes.reverse());
}
export function b58encode(b: Uint8Array): string {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  let s = '';
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const x of b) { if (x === 0) s = '1' + s; else break; }
  return s;
}

/* ---------------- the reader (live only with the founder's go; the tests feed it a made-up chain) ---------------- */

/** one JSON-RPC call; throws on an RPC or transport error */
export type RpcFn = (method: string, params: unknown[]) => Promise<unknown>;

type Json = Record<string, unknown>;
interface TxIx { programIdIndex: number; accounts: number[]; data: string }
interface SigRow { signature: string; err: unknown }

function keysOf(tx: Json): string[] {
  const msg = (tx.transaction as Json).message as Json;
  const loaded = ((tx.meta as Json | undefined)?.loadedAddresses ?? { writable: [], readonly: [] }) as { writable: string[]; readonly: string[] };
  return [...(msg.accountKeys as string[]), ...loaded.writable, ...loaded.readonly];
}
function ixsOf(tx: Json): TxIx[] { return ((tx.transaction as Json).message as Json).instructions as TxIx[]; }
const failedTx = (tx: Json) => ((tx.meta as Json | undefined)?.err ?? null) !== null;

export interface AgeRow {
  sig: string; slot: number; blockTime: number | null;
  tLo: string; tHi: string; bDep: string; row: string;
  ageSlots: number; epochSlots: number; windowSlots: number;
  /** T_HI - T_LO equals the config's W: the stage head read is this payment's statement */
  consistent: boolean;
  path: 'immediate' | 'either';
}
export interface Scan {
  rows: AgeRow[];
  /** program signatures looked at, and how they split */
  scanned: number; failedSkipped: number; notPool: number;
  /** pool transactions whose stage head could not be rebuilt (not covered within STAGE_BACK_MAX) */
  stageUnread: number;
  /** why the scan ended */
  ended: 'n-reached' | 'history-end' | 'max-sigs' | 'error';
  error?: string;
}

const TX_OPTS = { encoding: 'json', maxSupportedTransactionVersion: 0, commitment: 'confirmed' };

/** the transactions that named `stagePda` before `sig`, newest first, read one by one until the caller stops */
async function* stageTxsBefore(rpc: RpcFn, pool: string, stagePda: string, sig: string): AsyncGenerator<StageTx> {
  let before = sig;
  let seen = 0;
  while (seen < STAGE_BACK_MAX) {
    const page = ((await rpc('getSignaturesForAddress', [stagePda, { before, limit: Math.min(25, STAGE_BACK_MAX - seen) }])) ?? []) as SigRow[];
    if (!page.length) return;
    for (const b of page) {
      seen++;
      before = b.signature;
      if (b.err) { yield { failed: true, vjs: false, pieces: [] }; continue; }
      const st = (await rpc('getTransaction', [b.signature, TX_OPTS])) as Json | null;
      if (!st) { yield { failed: false, vjs: false, pieces: [], unreadable: true }; return; }
      const sk = keysOf(st);
      const ours = ixsOf(st).filter((ix) => sk[ix.programIdIndex] === pool).map((ix) => b58decode(ix.data));
      const pieces: StagePiece[] = [];
      for (const d of ours) { const p = stageWriteOf(d); if (p) pieces.push(p); }
      yield { failed: failedTx(st), vjs: ours.some(isVjs), pieces };
    }
  }
}

/**
 * The last `n` landed pool transactions, newest first, with the statement each read from its stage. Pages the
 * program's signatures until n are read, the history ends or `maxSigs` signatures were looked at.
 */
export async function scan(rpc: RpcFn, n: number, o: { maxSigs?: number; pool?: string } = {}): Promise<Scan> {
  const pool = o.pool ?? ZK_SHIELDED.toBase58();
  const maxSigs = o.maxSigs ?? 20_000;
  const out: Scan = { rows: [], scanned: 0, failedSkipped: 0, notPool: 0, stageUnread: 0, ended: 'history-end' };
  const configs = new Map<string, { epochSlots: number; windowSlots: number }>();
  let before: string | undefined;
  try {
    scanning: for (;;) {
      if (out.rows.length >= n) { out.ended = 'n-reached'; break; }
      if (out.scanned >= maxSigs) { out.ended = 'max-sigs'; break; }
      const page = ((await rpc('getSignaturesForAddress', [pool, { limit: Math.min(SIG_PAGE, maxSigs - out.scanned), ...(before ? { before } : {}) }])) ?? []) as SigRow[];
      if (!page.length) { out.ended = 'history-end'; break; }
      for (const s of page) {
        if (out.rows.length >= n) { out.ended = 'n-reached'; break scanning; }
        out.scanned++;
        before = s.signature;
        if (s.err) { out.failedSkipped++; continue; }
        const tx = (await rpc('getTransaction', [s.signature, TX_OPTS])) as Json | null;
        if (!tx || failedTx(tx)) { out.failedSkipped++; continue; }
        const keys = keysOf(tx);
        const vjs = ixsOf(tx).find((ix) => keys[ix.programIdIndex] === pool && isVjs(b58decode(ix.data)));
        if (!vjs) { out.notPool++; continue; }
        const configKey = keys[vjs.accounts[VJS_CONFIG_ACCOUNT]];
        let cfg = configs.get(configKey);
        if (!cfg) {
          const acc = (await rpc('getAccountInfo', [configKey, { encoding: 'base64', commitment: 'confirmed' }])) as { value?: { data?: [string, string] } | null } | null;
          const data = acc?.value?.data?.[0];
          if (!data) throw new Error(`config account ${configKey}: not found`);
          const p = paramsFromConfig(Uint8Array.from(Buffer.from(data, 'base64')));
          cfg = { epochSlots: p.epochSlots, windowSlots: p.windowSlots };
          configs.set(configKey, cfg);
        }
        const h = await stageHeadBeforeAsync(stageTxsBefore(rpc, pool, keys[vjs.accounts[VJS_STAGE_ACCOUNT]], s.signature));
        if (!h) { out.stageUnread++; continue; }
        const stmt = statementOf(h);
        const slot = tx.slot as number;
        const age = BigInt(slot) - stmt.tLo;
        out.rows.push({
          sig: s.signature, slot, blockTime: (tx.blockTime as number | null | undefined) ?? null,
          tLo: stmt.tLo.toString(), tHi: stmt.tHi.toString(), bDep: stmt.bDep.toString(), row: stmt.row.toString(),
          ageSlots: Number(age), epochSlots: cfg.epochSlots, windowSlots: cfg.windowSlots,
          consistent: stmt.tHi - stmt.tLo === BigInt(cfg.windowSlots) && age >= 0n,
          path: pathOf(age, BigInt(cfg.epochSlots)),
        });
      }
    }
  } catch (e) {
    out.ended = 'error';
    out.error = (e as Error).message;
  }
  return out;
}

/** stageHeadBefore over transactions read one by one: nothing older is asked for once the head is covered */
async function stageHeadBeforeAsync(newestFirst: AsyncIterable<StageTx>): Promise<Uint8Array | null> {
  const seen: StageTx[] = [];
  for await (const tx of newestFirst) {
    seen.push(tx);
    if (tx.unreadable) break;
    if (tx.failed) continue;
    if (tx.vjs) break;
    if (stageHeadBefore(seen)) break;
  }
  return stageHeadBefore(seen);
}

export interface AgeSummary {
  poolTransactions: number; inconsistent: number; immediateOnly: number; either: number;
  ageSlotsMin: number | null; ageSlotsMedian: number | null; ageSlotsMax: number | null;
}
/** the summary over the consistent rows only */
export function summarize(rows: readonly AgeRow[]): AgeSummary {
  const ok = rows.filter((r) => r.consistent);
  const ages = ok.map((r) => r.ageSlots).sort((a, b) => a - b);
  return {
    poolTransactions: rows.length, inconsistent: rows.length - ok.length,
    immediateOnly: ok.filter((r) => r.path === 'immediate').length, either: ok.filter((r) => r.path === 'either').length,
    ageSlotsMin: ages.length ? ages[0] : null, ageSlotsMedian: ages.length ? ages[Math.floor(ages.length / 2)] : null, ageSlotsMax: ages.length ? ages[ages.length - 1] : null,
  };
}

/** JSON-RPC over HTTP: a 429 or 5xx answer and a transport error are tried again (0.5, 1, 2, 4 s), then thrown */
export function httpRpc(url: string, o: { fetchFn?: typeof fetch; sleep?: (ms: number) => Promise<void>; tries?: number } = {}): RpcFn {
  const f = o.fetchFn ?? fetch;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const tries = o.tries ?? 5;
  return async (method, params) => {
    let last = '';
    for (let k = 0; k < tries; k++) {
      if (k > 0) await sleep(250 * 2 ** k);
      let r: Response;
      try {
        r = await f(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      } catch (e) { last = `${method}: ${(e as Error).message}`; continue; }
      if (r.status === 429 || r.status >= 500) { last = `${method}: HTTP ${r.status}`; continue; }
      if (!r.ok) throw new Error(`${method}: HTTP ${r.status}`);
      const j = (await r.json()) as { result?: unknown; error?: unknown };
      if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
      return j.result ?? null;
    }
    throw new Error(`${last} after ${tries} tries`);
  };
}

const isMain = process.argv[1] && /proofAge\.mts$/.test(process.argv[1].replace(/\\/g, '/'));
if (isMain) {
  const argv = process.argv.slice(2);
  const arg = (k: string, d?: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
  const n = Number(arg('n', '200'));
  const maxSigs = Number(arg('max-sigs', '20000'));
  const out = arg('out');
  if (!Number.isSafeInteger(n) || n < 1 || !Number.isSafeInteger(maxSigs) || maxSigs < 1) { console.error('usage: proofAge.mts [--n pool transactions] [--max-sigs signatures] [--out file] [--live]'); process.exit(2); }
  if (!gateOrExit(argv, process.env)) {
    console.log([
      'DRY RUN (nothing contacted). The live run would contact ONE host, the RPC in P01_T6_RPC_URL, read-only:',
      `  1. getSignaturesForAddress(${ZK_SHIELDED.toBase58()}) in pages of ${SIG_PAGE}, newest first, until ${n} landed pool`,
      `     transactions (vp_vjs) are read, the history ends or ${maxSigs} signatures were looked at (deposits, reservations,`,
      '     stage writes, flushes and checkpoints are in that list too; failed transactions are skipped);',
      '  2. getTransaction for each; for a pool transaction, its slot;',
      `  3. getAccountInfo of the pool config (vp_vjs account ${VJS_CONFIG_ACCOUNT}), once: E and W as the chain holds them;`,
      `  4. getSignaturesForAddress(stage PDA = vp_vjs account ${VJS_STAGE_ACCOUNT}, before that signature) and getTransaction for each,`,
      '     newest first, until the stage head is covered: T_LO (input 26), T_HI, B_DEP and the row, the newest write winning;',
      '  5. write age = slot - T_LO per pool transaction and its path class (immediate below E).',
      `No signature, no transaction, no key file. Live needs --live, ${GO_ENV} (the phrase of the day) and P01_T6_RPC_URL.`,
    ].join('\n'));
    process.exit(0);
  }
  const url = process.env.P01_T6_RPC_URL;
  if (!url) { console.error('refused: P01_T6_RPC_URL is not set'); process.exit(3); }
  const res = await scan(httpRpc(url), n, { maxSigs });
  const summary = { ...summarize(res.rows), scanned: res.scanned, failedSkipped: res.failedSkipped, notPool: res.notPool, stageUnread: res.stageUnread, ended: res.ended, error: res.error };
  if (out) writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), asked: { n, maxSigs }, summary, rows: res.rows }, null, 1));
  console.log(JSON.stringify(summary));
  if (res.ended === 'error') process.exit(1);
}
