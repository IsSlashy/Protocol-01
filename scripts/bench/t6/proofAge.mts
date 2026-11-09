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
 * so an age below E marks an immediate send; above it, either path.
 *
 * DRY RUN by default: prints the plan, contacts nothing. Live (the founder's go, liveGate.mts): --live, the
 * STYX_T6_FOUNDER_GO phrase and P01_T6_RPC_URL (an RPC the founder picks); reads the last --n pool transactions
 * (getSignaturesForAddress on zk_shielded, getTransaction) and the stage writes before each (getSignaturesForAddress on
 * the stage PDA, account 11 of vp_vjs). Read-only: it never signs or sends a transaction.
 *   tsx scripts/bench/t6/proofAge.mts [--n 200] [--out file.json] [--live]
 */
import { writeFileSync } from 'node:fs';
import { disc, ZK_SHIELDED } from '../../../packages/pool-core/src/chain/ix.ts';
import { PUBLIC_FELTS } from '../../../packages/pool-core/src/constants.ts';
import { gateOrExit } from './liveGate.mts';

export const PI_B_DEP = 24;
export const PI_T_LO = 26;
export const PI_T_HI = 27;
/** the stage's public inputs and row index: 40 x 8 + 8 bytes */
export const STAGE_HEAD = PUBLIC_FELTS * 8 + 8;
/** account index of the stage PDA in vp_vjs (chain/ix.ts vpVjs keys) */
export const VJS_STAGE_ACCOUNT = 11;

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

/** the stage's first STAGE_HEAD bytes from its pieces (any order, later pieces win), or null when not covered */
export function stageHead(pieces: readonly StagePiece[]): Uint8Array | null {
  const out = new Uint8Array(STAGE_HEAD);
  const have = new Uint8Array(STAGE_HEAD);
  for (const p of pieces) {
    for (let i = 0; i < p.bytes.length; i++) {
      const at = p.offset + i;
      if (at >= STAGE_HEAD) break;
      out[at] = p.bytes[i];
      have[at] = 1;
    }
  }
  return have.every((x) => x === 1) ? out : null;
}

export interface StageStatement { tLo: bigint; tHi: bigint; bDep: bigint; row: bigint }
export function statementOf(head: Uint8Array): StageStatement {
  if (head.length < STAGE_HEAD) throw new Error('stage head: too short');
  return { tLo: u64(head, PI_T_LO * 8), tHi: u64(head, PI_T_HI * 8), bDep: u64(head, PI_B_DEP * 8), row: u64(head, PUBLIC_FELTS * 8) };
}

/** what the age says of the path: below E only an immediate send lands; from E on, either */
export function pathOf(ageSlots: bigint, epochSlots = 750n): 'immediate' | 'either' {
  return ageSlots < epochSlots ? 'immediate' : 'either';
}

/* ---------------- live part (the founder's go only) ---------------- */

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

type Json = Record<string, unknown>;
async function rpc(url: string, method: string, params: unknown[]): Promise<Json | null> {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = (await r.json()) as { result?: Json | null; error?: unknown };
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return (j.result ?? null) as Json | null;
}

interface TxIx { programIdIndex: number; accounts: number[]; data: string }
function keysOf(tx: Json): string[] {
  const msg = (tx.transaction as Json).message as Json;
  const loaded = ((tx.meta as Json)?.loadedAddresses ?? { writable: [], readonly: [] }) as { writable: string[]; readonly: string[] };
  return [...(msg.accountKeys as string[]), ...loaded.writable, ...loaded.readonly];
}
function ixsOf(tx: Json): TxIx[] { return ((tx.transaction as Json).message as Json).instructions as TxIx[]; }

async function live(url: string, n: number) {
  const pool = ZK_SHIELDED.toBase58();
  const sigs = ((await rpc(url, 'getSignaturesForAddress', [pool, { limit: n }])) ?? []) as unknown as { signature: string; err: unknown }[];
  const rows: { sig: string; slot: number; tLo: string; age: number; path: string; blockTime: number | null }[] = [];
  for (const s of sigs) {
    if (s.err) continue;
    const tx = await rpc(url, 'getTransaction', [s.signature, { encoding: 'json', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }]);
    if (!tx) continue;
    const keys = keysOf(tx);
    const vjs = ixsOf(tx).find((ix) => keys[ix.programIdIndex] === pool && isVjs(b58decode(ix.data)));
    if (!vjs) continue;
    const stagePda = keys[vjs.accounts[VJS_STAGE_ACCOUNT]];
    const before = ((await rpc(url, 'getSignaturesForAddress', [stagePda, { before: s.signature, limit: 6 }])) ?? []) as unknown as { signature: string }[];
    const pieces: StagePiece[] = [];
    for (const b of before) {
      const st = await rpc(url, 'getTransaction', [b.signature, { encoding: 'json', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }]);
      if (!st) continue;
      const sk = keysOf(st);
      for (const ix of ixsOf(st)) if (sk[ix.programIdIndex] === pool) { const p = stageWriteOf(b58decode(ix.data)); if (p) pieces.push(p); }
      if (ixsOf(st).some((ix) => sk[ix.programIdIndex] === pool && isVjs(b58decode(ix.data)))) break; // the previous flow's pool transaction
    }
    const head = stageHead(pieces);
    if (!head) continue;
    const stmt = statementOf(head);
    const slot = tx.slot as number;
    const age = BigInt(slot) - stmt.tLo;
    rows.push({ sig: s.signature, slot, tLo: stmt.tLo.toString(), age: Number(age), path: pathOf(age), blockTime: (tx.blockTime as number) ?? null });
  }
  return rows;
}

const isMain = process.argv[1] && /proofAge\.mts$/.test(process.argv[1].replace(/\\/g, '/'));
if (isMain) {
  const argv = process.argv.slice(2);
  const arg = (k: string, d?: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
  const n = Number(arg('n', '200'));
  const out = arg('out');
  if (!gateOrExit(argv, process.env)) {
    console.log([
      'DRY RUN (nothing contacted). The live run would:',
      `  1. getSignaturesForAddress(${ZK_SHIELDED.toBase58()}, limit ${n}) on P01_T6_RPC_URL;`,
      '  2. getTransaction for each, keep the ones with a vp_vjs instruction, take its slot;',
      `  3. getSignaturesForAddress(stage PDA = vp_vjs account ${VJS_STAGE_ACCOUNT}, before that signature, limit 6) and getTransaction`,
      '     for each, rebuild the stage head from its vp_stage_write pieces, read T_LO (input 26), T_HI, B_DEP and the row;',
      '  4. write age = slot - T_LO per pool transaction and its path class (immediate below E = 750 slots).',
      'Read-only: no signature, no transaction. Live needs --live, STYX_T6_FOUNDER_GO and P01_T6_RPC_URL.',
    ].join('\n'));
    process.exit(0);
  }
  const url = process.env.P01_T6_RPC_URL;
  if (!url) { console.error('refused: P01_T6_RPC_URL is not set'); process.exit(3); }
  const rows = await live(url, n);
  const ages = rows.map((r) => r.age).sort((a, b) => a - b);
  const summary = { n: rows.length, immediateOnly: rows.filter((r) => r.path === 'immediate').length, ageSlotsMin: ages[0], ageSlotsMedian: ages[Math.floor(ages.length / 2)], ageSlotsMax: ages[ages.length - 1] };
  const s = JSON.stringify({ at: new Date().toISOString(), summary, rows }, null, 1);
  if (out) writeFileSync(out, s);
  console.log(JSON.stringify(summary));
}
