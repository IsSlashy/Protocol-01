/**
 * ops-2026-11-03 (plan review C6): a standalone cranker anyone can run with their own key and RPC. It needs no
 * relayer, no OHTTP key, no secret of ours: vp_flush and vp_checkpoint are permissionless (ix.rs flush, checkpoint),
 * and it runs the worker's own crank (server/crank.ts createCrank, unchanged) on a plain RPC.
 *
 *   node --import tsx packages/pool-core/src/server/cranker.ts --rpc <url> --keypair <file> [options]
 *   node ops/styx-cranker/dist/cranker.mjs --rpc <url> --keypair <file> [options]      (the one-file bundle)
 *
 * Options:
 *   --rpc <url>              the RPC it reads and sends through (required)
 *   --keypair <file>         a Solana CLI keypair file (a JSON array of 64 numbers): the fee payer, read once,
 *                            never printed. It pays 5,000 lamports a transaction and earns kappa (469) per flushed leaf.
 *   --era <n>                the value pool era (default 0)
 *   --dry-run                send nothing: print the transactions it would send this tick and the flush plan, then stop
 *   --payer <pubkey>         dry run without a key: the fee payer the printed transactions name
 *   --simulate               dry run only: simulateTransaction each printed transaction (sigVerify off, nothing sent)
 *   --once                   one tick, then exit (a dry run is always one tick)
 *   --every-ms <n>           tick period (default 4,000, the worker's P01_V2_CRANK_EVERY_MS)
 *   --keepalive-slots <n>    the idle row bound W - n (default 1,050 = E + the relayer headroom 300, as the worker)
 *   --first-slot <n> --epoch-slots <n> --aim-slots <n> --late-slots <n> --snap-slots <n> --near-slots <n>
 *                            the mirror grid the rows aim at (the worker's P01_V2_FIRST_SLOT, P01_V2_EPOCH_SLOTS and
 *                            P01_V2_CRANK_*). Without --first-slot there is no grid: rows land at the first slot the
 *                            program allows, which is correct but lands rows off the mirror's windows.
 *   --standby-slots <n>      a second cranker: act only when the primary is late, i.e. the newest row is older than
 *                            W - keepalive + n slots, or the queue holds leaves and its head has not moved for n slots.
 *                            While the primary keeps up, a standby sends nothing and pays nothing.
 *   --cu-price <microlamports>  a compute unit price on every transaction it sends (default none, as the worker);
 *                            with a price, a checkpoint asks for CHECKPOINT_CU_LIMIT units instead of 400,000 so the
 *                            priority fee is paid on what it uses (7,453 CU measured, c02-crank.jsonl, 2026-10-05).
 */
import { readFileSync } from 'node:fs';
import {
  ComputeBudgetProgram, Connection, Keypair, PublicKey, Transaction, TransactionMessage, VersionedTransaction,
  type AccountInfo, type Commitment, type TransactionInstruction,
} from '@solana/web3.js';
import { createCrank, type CrankGrid } from './crank';
import { flushPlan, treeStepOf, type FlushPlan } from './flushPlan';
import { disc, pdas } from '../chain/ix';
import { headTree, queueState, treesOf } from '../chain/admin';
import { readU64le } from '../felt';

/** A checkpoint uses 7,453 CU (c02-crank.jsonl, 2026-10-05, 341 rows); this limit leaves 2.7 times that. */
export const CHECKPOINT_CU_LIMIT = 20_000;

export interface CrankerArgs {
  rpc: string;
  keypair?: string;
  payer?: string;
  era: bigint;
  dryRun: boolean;
  simulate: boolean;
  once: boolean;
  everyMs: number;
  keepAliveSlots: bigint;
  grid?: CrankGrid;
  nearSlots: bigint;
  standbySlots?: bigint;
  cuPrice?: bigint;
}

const FLAGS = new Set(['dry-run', 'simulate', 'once']);
const VALUES = new Set(['rpc', 'keypair', 'payer', 'era', 'every-ms', 'keepalive-slots', 'first-slot', 'epoch-slots', 'aim-slots', 'late-slots', 'snap-slots', 'near-slots', 'standby-slots', 'cu-price']);

/** The command line, pure. Never throws: an error names the bad option. */
export function parseCrankerArgs(argv: string[]): { args?: CrankerArgs; error?: string } {
  const v: Record<string, string> = {}; const f = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) return { error: `unexpected argument ${a}` };
    const k = a.slice(2);
    if (FLAGS.has(k)) { f.add(k); continue; }
    if (!VALUES.has(k)) return { error: `unknown option --${k}` };
    const x = argv[i + 1];
    if (x === undefined || x.startsWith('--')) return { error: `--${k} needs a value` };
    v[k] = x; i++;
  }
  const whole = (k: string, min = 0n): bigint | null | undefined => {
    const s = v[k];
    if (s === undefined) return undefined;
    if (!/^\d+$/.test(s.trim())) return null;
    const n = BigInt(s.trim());
    return n < min ? null : n;
  };
  const bad = ['era', 'every-ms', 'keepalive-slots', 'first-slot', 'epoch-slots', 'aim-slots', 'late-slots', 'snap-slots', 'near-slots', 'standby-slots', 'cu-price']
    .find((k) => whole(k) === null);
  if (bad) return { error: `--${bad} must be a whole number` };
  if (!v.rpc) return { error: '--rpc <url> is required' };
  const dryRun = f.has('dry-run');
  if (!dryRun && !v.keypair) return { error: '--keypair <file> is required (or --dry-run)' };
  if (v.payer !== undefined) { try { new PublicKey(v.payer); } catch { return { error: '--payer is not a public key' }; } }
  if (f.has('simulate') && !dryRun) return { error: '--simulate is for a dry run' };
  // a simulation with the random fee payer of a bare dry run fails on AccountNotFound and says nothing about the pool
  if (f.has('simulate') && !v.payer && !v.keypair) return { error: '--simulate needs --payer <pubkey> (or --keypair): a random fee payer holds no lamports' };
  const everyMs = Number(whole('every-ms') ?? 4_000n);
  if (everyMs < 400) return { error: '--every-ms must be at least 400' };
  let grid: CrankGrid | undefined;
  const first = whole('first-slot');
  if (first !== undefined) {
    const slots = whole('epoch-slots') ?? 750n; const aimSlots = whole('aim-slots') ?? 60n;
    const lateSlots = whole('late-slots') ?? 20n; const snapSlots = whole('snap-slots') ?? 375n;
    // the worker's rule (crankGridFromEnv): a grid the planner cannot use is refused here instead of ignored
    if (!(slots! > 0n && aimSlots! > 0n && aimSlots! < slots! && lateSlots! <= aimSlots! && snapSlots! < slots!)) return { error: 'the grid needs 0 < aim < epoch slots, late <= aim, snap < epoch slots' };
    grid = { firstSlot: first!, slots: slots!, aimSlots: aimSlots!, lateSlots: lateSlots!, snapSlots: snapSlots! };
  } else if (['epoch-slots', 'aim-slots', 'late-slots', 'snap-slots'].some((k) => v[k] !== undefined)) {
    return { error: 'a grid option needs --first-slot (the worker\'s P01_V2_FIRST_SLOT)' };
  }
  return {
    args: {
      rpc: v.rpc, keypair: v.keypair, payer: v.payer, era: whole('era') ?? 0n, dryRun, simulate: f.has('simulate'),
      once: dryRun || f.has('once'), everyMs, keepAliveSlots: whole('keepalive-slots') ?? 1_050n, grid,
      nearSlots: whole('near-slots') ?? 30n, standbySlots: whole('standby-slots') ?? undefined, cuPrice: whole('cu-price') ?? undefined,
    },
  };
}

/**
 * The standby rule, pure: a second cranker acts only when the primary is late. 'row': the newest checkpoint row is
 * older than W - keepAlive + standby (the primary's idle bound plus the standby margin); 'queue': leaves wait and
 * the queue head has not moved for standby slots. null: the primary keeps up, do nothing.
 */
export function standbyDue(o: { slot: bigint; lastCheckpointSlot: bigint; W: bigint; keepAliveSlots: bigint; standbySlots: bigint; queued: bigint; headSinceSlot: bigint | null }): 'row' | 'queue' | null {
  if (o.slot - o.lastCheckpointSlot > o.W - o.keepAliveSlots + o.standbySlots) return 'row';
  if (o.queued > 0n && o.headSinceSlot !== null && o.slot - o.headSinceSlot >= o.standbySlots) return 'queue';
  return null;
}

/** What a transaction is, by the zk_shielded instruction it carries. */
export function crankTxKind(ixs: TransactionInstruction[]): 'flush' | 'checkpoint' | 'other' {
  const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
  const f = hex(disc('vp_flush')); const c = hex(disc('vp_checkpoint'));
  for (const ix of ixs) {
    const h = hex(ix.data.subarray(0, 8));
    if (h === f) return 'flush';
    if (h === c) return 'checkpoint';
  }
  return 'other';
}

/**
 * The compute budget the cranker sends: unchanged without a price (the worker's own transactions); with a price, the
 * price is added and a checkpoint's limit drops to CHECKPOINT_CU_LIMIT. The flush keeps FLUSH_CU (it uses up to
 * 1,244,491 CU, c01-crank.jsonl).
 */
export function withPrice(ixs: TransactionInstruction[], cuPrice?: bigint): TransactionInstruction[] {
  if (cuPrice === undefined || cuPrice === 0n) return ixs;
  const cb = ComputeBudgetProgram.programId;
  const kind = crankTxKind(ixs);
  const out = ixs.map((ix) => (ix.programId.equals(cb) && ix.data[0] === 2 && kind === 'checkpoint' ? ComputeBudgetProgram.setComputeUnitLimit({ units: CHECKPOINT_CU_LIMIT }) : ix));
  return [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: cuPrice }), ...out];
}

type ConnLike = Pick<Connection, 'getAccountInfo' | 'getMultipleAccountsInfo' | 'getSlot' | 'getBalance'>;

/**
 * A dry run's view of the chain: reads pass through, and once the dry run has "sent" a flush, the queue reads as
 * drained (head = tail) and every tree as flushed (leaves = assigned): the state the crank's flushAll leaves behind.
 * So the unchanged crank goes on to plan its checkpoint on the state it would really see.
 */
export function dryRunView(conn: ConnLike, queue: () => PublicKey | null): { conn: ConnLike; markFlushed(): void; flushed(): boolean } {
  let done = false;
  const patch = (k: PublicKey, a: AccountInfo<Buffer> | null): AccountInfo<Buffer> | null => {
    if (!done || !a) return a;
    const d = Buffer.from(a.data);
    const q = queue();
    if (q && k.equals(q) && d.length >= 32) d.set(d.subarray(24, 32), 16);
    else if (d.length >= 72 && d.subarray(0, 8).toString('latin1') === 'P1V2TRE\0') d.set(d.subarray(56, 64), 64);
    else return a;
    return { ...a, data: d };
  };
  return {
    markFlushed: () => { done = true; },
    flushed: () => done,
    conn: {
      getAccountInfo: (async (k: PublicKey, c?: Commitment) => patch(k, await conn.getAccountInfo(k, c))) as ConnLike['getAccountInfo'],
      getMultipleAccountsInfo: (async (ks: PublicKey[], c?: Commitment) => (await conn.getMultipleAccountsInfo(ks, c)).map((a, i) => patch(ks[i], a))) as ConnLike['getMultipleAccountsInfo'],
      getSlot: conn.getSlot.bind(conn) as ConnLike['getSlot'],
      getBalance: conn.getBalance.bind(conn) as ConnLike['getBalance'],
    },
  };
}

/** one legacy transaction, signed by the cranker key, confirmed (the worker's sendLegacy, with an optional price) */
async function sendLegacy(conn: Connection, ixs: TransactionInstruction[], signer: Keypair, cuPrice?: bigint): Promise<string> {
  const lt = await conn.getLatestBlockhash('confirmed');
  const tx = new Transaction({ feePayer: signer.publicKey, blockhash: lt.blockhash, lastValidBlockHeight: lt.lastValidBlockHeight }).add(...withPrice(ixs, cuPrice));
  tx.sign(signer);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  const r = await conn.confirmTransaction({ signature: sig, blockhash: lt.blockhash, lastValidBlockHeight: lt.lastValidBlockHeight }, 'confirmed');
  if (r.value.err) throw new Error(`tx ${sig}: ${JSON.stringify(r.value.err)}`);
  return sig;
}

/** A transaction the dry run would send, as printed. */
export interface WouldSend {
  kind: 'flush' | 'checkpoint' | 'other';
  feePayer: string;
  instructions: { program: string; accounts: { pubkey: string; signer: boolean; writable: boolean }[]; dataHex: string }[];
  simulation?: { err: unknown; unitsConsumed: number | null; logTail: string[] };
}

export function describeTx(ixs: TransactionInstruction[], payer: PublicKey): WouldSend {
  return {
    kind: crankTxKind(ixs), feePayer: payer.toBase58(),
    instructions: ixs.map((ix) => ({
      program: ix.programId.toBase58(),
      accounts: ix.keys.map((k) => ({ pubkey: k.pubkey.toBase58(), signer: k.isSigner, writable: k.isWritable })),
      dataHex: Buffer.from(ix.data).toString('hex'),
    })),
  };
}

export interface DryRunReport {
  slot: string;
  era: string;
  queue: { head: string; tail: string };
  tree: { index: number; leaves: string; assigned: string; phase: number };
  newestRow: { slot: string; ageSlots: string; E: string; W: string };
  standby?: 'row' | 'queue' | null;
  flushPlan: { txs: number; batches: string[]; perms: number[] } | null;
  wouldSend: WouldSend[];
  checkpoint: 'leaves' | 'keep-alive' | null;
  /** where the printed fee payer comes from: the key file, --payer, or a random key (a bare dry run) */
  payerFrom: 'keypair' | 'payer' | 'random';
}

export interface CrankerDeps {
  conn: Connection;
  log: (line: string) => void;
  readKey?: (file: string) => Keypair;
  sleep?: (ms: number) => Promise<void>;
  /** stop a loop (tests, SIGTERM) */
  stopped?: () => boolean;
}

/** the key file, read once; a malformed file gives a fixed message (a JSON error would quote the file's bytes) */
export function readKeyFile(file: string): Keypair {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new Error('the keypair file is not readable JSON'); }
  if (!Array.isArray(raw) || raw.length !== 64 || !raw.every((x) => Number.isInteger(x) && x >= 0 && x <= 255)) throw new Error('the keypair file is not a JSON array of 64 bytes');
  try { return Keypair.fromSecretKey(Uint8Array.from(raw as number[])); } catch { throw new Error('the keypair file does not hold a valid key'); }
}

/** The chain state the standby rule and the dry-run report read: one config, one queue and one tree read, one slot. */
async function poolState(conn: ConnLike, era: bigint) {
  const cfgAi = await conn.getAccountInfo(pdas.config(era), 'confirmed');
  if (!cfgAi) throw new Error(`no value pool config for era ${era}`);
  const cfg = new Uint8Array(cfgAi.data);
  const qk = new PublicKey(cfg.subarray(760, 792));
  const cur = treesOf(cfg).current;
  const qa = await conn.getAccountInfo(qk, 'confirmed');
  if (!qa) throw new Error('queue missing');
  const q = queueState(new Uint8Array(qa.data));
  const tg = headTree(q, cur);
  const ta = await conn.getAccountInfo(pdas.tree(era, tg), 'confirmed');
  if (!ta) throw new Error('tree missing');
  const tree = new Uint8Array(ta.data);
  const slot = BigInt(await conn.getSlot('confirmed'));
  return {
    cfg, qk, q, tg, tree, slot, E: readU64le(cfg, 48 + 8 * 11), W: readU64le(cfg, 48 + 8 * 12), lastCp: readU64le(cfg, 680),
    // leaves queued for the head tree: up to the boundary while the queue drains into the previous tree
    queuedHead: (q.head < q.boundary ? q.boundary : q.tail) - q.head,
  };
}

/** The dry run: one tick of the unchanged crank against the real chain, nothing sent; the report of what it would send. */
export async function dryRun(a: CrankerArgs, deps: CrankerDeps): Promise<DryRunReport> {
  const payer = a.keypair ? (deps.readKey ?? readKeyFile)(a.keypair).publicKey : a.payer ? new PublicKey(a.payer) : Keypair.generate().publicKey;
  const st = await poolState(deps.conn, a.era);
  let queueKey: PublicKey | null = st.qk;
  const view = dryRunView(deps.conn, () => queueKey);
  const sent: { ixs: TransactionInstruction[] }[] = [];
  const crank = createCrank({
    conn: view.conn as unknown as Connection, era: a.era,
    // the crank reads only the public key of its signer; nothing is signed in a dry run
    crank: { publicKey: payer } as Keypair,
    send: async (ixs) => {
      sent.push({ ixs: withPrice(ixs, a.cuPrice) });
      if (crankTxKind(ixs) === 'flush') { queueKey = new PublicKey(ixs[ixs.length - 1].keys[3].pubkey); view.markFlushed(); }
      return 'dry-run';
    },
    keepAliveSlots: a.keepAliveSlots, grid: a.grid, nearSlots: a.nearSlots,
    // a dry run never waits inside the tick for a row that is due in a few slots: it reports the plan as it stands
    maxWaitMs: 0, sleep: async () => {},
    log: (l) => deps.log(l),
  });
  const standby = a.standbySlots === undefined ? undefined
    : standbyDue({ slot: st.slot, lastCheckpointSlot: st.lastCp, W: st.W, keepAliveSlots: a.keepAliveSlots, standbySlots: a.standbySlots, queued: st.queuedHead, headSinceSlot: null });
  let tick: Awaited<ReturnType<typeof crank.tick>> | null = null;
  if (standby !== null) tick = await crank.tick();
  const plan: FlushPlan | null = st.queuedHead > 0n || treeStepOf(st.tree).phase !== 0 ? flushPlan(treeStepOf(st.tree), st.queuedHead) : null;
  const wouldSend: WouldSend[] = [];
  for (const s of sent) {
    const d = describeTx(s.ixs, payer);
    if (a.simulate) {
      const bh = await deps.conn.getLatestBlockhash('confirmed');
      const msg = new TransactionMessage({ payerKey: payer, recentBlockhash: bh.blockhash, instructions: s.ixs }).compileToLegacyMessage();
      const sim = await deps.conn.simulateTransaction(new VersionedTransaction(msg), { sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' });
      d.simulation = { err: sim.value.err, unitsConsumed: sim.value.unitsConsumed ?? null, logTail: (sim.value.logs ?? []).slice(-4) };
    }
    wouldSend.push(d);
  }
  return {
    slot: st.slot.toString(), era: a.era.toString(), queue: { head: st.q.head.toString(), tail: st.q.tail.toString() },
    tree: { index: st.tg, leaves: readU64le(st.tree, 64).toString(), assigned: readU64le(st.tree, 56).toString(), phase: Number(readU64le(st.tree, 816)) },
    newestRow: { slot: st.lastCp.toString(), ageSlots: (st.slot - st.lastCp).toString(), E: st.E.toString(), W: st.W.toString() },
    standby, flushPlan: plan ? { txs: plan.txs, batches: plan.batches.map(String), perms: plan.perms } : null,
    wouldSend, checkpoint: tick?.checkpoint ?? null, payerFrom: a.keypair ? 'keypair' : a.payer ? 'payer' : 'random',
  };
}

/** The live cranker: the unchanged crank every everyMs, gated by the standby rule when one is set. */
export async function runCranker(a: CrankerArgs, deps: CrankerDeps): Promise<void> {
  const key = (deps.readKey ?? readKeyFile)(a.keypair!);
  deps.log(`cranker: fee payer ${key.publicKey.toBase58()}, era ${a.era}, ${a.grid ? `grid first ${a.grid.firstSlot} every ${a.grid.slots}` : 'no grid (rows at the first slot the program allows)'}${a.standbySlots !== undefined ? `, standby ${a.standbySlots} slots` : ''}${a.cuPrice ? `, cu price ${a.cuPrice}` : ''}`);
  const crank = createCrank({
    conn: deps.conn, era: a.era, crank: key, send: (ixs) => sendLegacy(deps.conn, ixs, key, a.cuPrice),
    keepAliveSlots: a.keepAliveSlots, grid: a.grid, nearSlots: a.nearSlots, sleep: deps.sleep, log: (l) => deps.log(l),
  });
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let lastHead: bigint | null = null; let headSince: bigint | null = null; let standbyState: string | null = 'start';
  for (;;) {
    if (deps.stopped?.()) return;
    try {
      let act = true;
      if (a.standbySlots !== undefined) {
        const st = await poolState(deps.conn, a.era);
        if (st.queuedHead === 0n) { lastHead = st.q.head; headSince = null; } else if (lastHead !== st.q.head || headSince === null) { lastHead = st.q.head; headSince = st.slot; }
        const due = standbyDue({ slot: st.slot, lastCheckpointSlot: st.lastCp, W: st.W, keepAliveSlots: a.keepAliveSlots, standbySlots: a.standbySlots, queued: st.queuedHead, headSinceSlot: headSince });
        const s = due ?? 'idle';
        if (s !== standbyState) {
          deps.log(due ? `cranker: the primary is late (${due === 'row' ? `newest row ${st.slot - st.lastCp} slots old` : `queue head still for ${st.slot - headSince!} slots`}): cranking` : `cranker: standby, the primary keeps up (newest row ${st.slot - st.lastCp} slots old)`);
          standbyState = s;
        }
        act = due !== null;
      }
      if (act) {
        const t = await crank.tick();
        if (t.flushed > 0 || t.checkpoint) deps.log(`cranker: tick flushed ${t.flushed}, checkpoint ${t.checkpoint ?? 'none'}`);
      }
    } catch (e) {
      deps.log(`cranker: ${(e as Error).message.slice(0, 160)}`);
    }
    if (a.once) return;
    await sleep(a.everyMs);
  }
}

export async function crankerMain(argv: string[], log: (l: string) => void = (l) => console.log(l)): Promise<number> {
  const p = parseCrankerArgs(argv);
  if (!p.args) { log(`cranker: ${p.error}`); return 2; }
  const a = p.args;
  const conn = new Connection(a.rpc, 'confirmed');
  if (a.dryRun) {
    const r = await dryRun(a, { conn, log: (l) => log(`# ${l}`) });
    log(JSON.stringify(r, null, 1));
    return 0;
  }
  let stop = false;
  process.once('SIGTERM', () => { stop = true; });
  process.once('SIGINT', () => { stop = true; });
  await runCranker(a, { conn, log, stopped: () => stop });
  return 0;
}

if (process.argv[1] && /cranker\.(ts|js|mjs)$/.test(process.argv[1])) {
  crankerMain(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(`cranker: ${(e as Error).message}`); process.exit(1); });
}
