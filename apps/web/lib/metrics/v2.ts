/**
 * The v2 counter of /explorer (founder point 52, 2026-10-06), read on the server from the public accounts of the v2
 * value pool. AGGREGATES ONLY: the notes in the pool's tree, the pool transactions, the vault's balance, the
 * checkpoints and the deposits per size. Nothing per item leaves this file: no signature, no time finer than the age
 * of the last checkpoint, no wallet. Everything here is already public on chain; the 60 s snapshot of
 * app/api/metrics/v2/route.ts keeps the counter from ticking per transaction.
 *
 * A failed read gives null for the figures it feeds (the page prints "n/a"), never a 0 that would read as a reading.
 *
 * Layouts: programs/zk_shielded/src/value_pool/mod.rs (raw byte accounts, offsets below, checked against a devnet
 * read in lib/metrics/v2.test.ts). The ten deposit sizes come from the live config's parameter block (P_NDOORS,
 * P_DOORS), the same block pool-core's paramsFromConfig reads; none is written here.
 */
import { PublicKey, type Connection } from '@solana/web3.js';
import { pdas, poolLogsOf, rawRpcOfConnection, readTxLogs, ZK_SHIELDED } from '@protocol-01/pool-core/chain';

/** config (CFG_SIZE 920): magic, parameter block at C_P, totals, trees, checkpoints, stored account keys. */
const CFG = {
  magic: 'P1V2CFG',
  params: 48,
  nDoors: 21,
  doors: 22,
  curTree: 664,
  cpCount: 688,
  vault: 696,
  cptable: 792,
  acc: 824,
} as const;
/** tree state (T_SIZE 1,168): T_G, T_LEAVES (leaves folded into the tree). */
const TREE = { magic: 'P1V2TRE', g: 16, leaves: 64 } as const;
/** accumulator (A_SIZE 2,624): A_INDEX, one per pool transaction (vjs_effects). */
const ACC = { magic: 'P1V2ACC', index: 48 } as const;
/** checkpoint table: CK_ROWS, rows of 64 bytes from CK_BASE; a row holds tree, count, slot, unix time, number, root. */
const CKP = { magic: 'P1V2CKP', rows: 16, base: 32, row: 64, unixTs: 16, number: 24 } as const;
/** DEPOSIT_FEE_BPS_MAX: a deposit's note is worth door - fee, the fee at most 5 % of the door. */
const DEPOSIT_FEE_BPS_MAX = 500n;

const LAMPORTS_PER_SOL = 1e9;

export interface V2DoorMetric {
  /** the size, in SOL */
  sol: number;
  /** deposits of that size since the era opened; null until the count reached the newest transaction */
  deposits: number | null;
}

export interface V2Metrics {
  /** the config read succeeded */
  live: boolean;
  network: 'devnet';
  snapshotAt: number;
  /** notes written to the pool's tree(s), all amounts together, spent ones included */
  notes: number | null;
  /** pool transactions (payments, withdrawals, link claims, merges), each with its proof checked on chain */
  poolTxs: number | null;
  /** the balance of the pool's vault account, in SOL */
  solHeld: number | null;
  /** checkpoints posted since the era opened */
  checkpoints: number | null;
  /** seconds between the last checkpoint and this snapshot */
  checkpointAgeSec: number | null;
  /** the sum of the doors below, null until the count is complete */
  deposits: number | null;
  /** one row per deposit size of the live config, in its order; empty when the config read failed */
  doors: V2DoorMetric[];
  /** the pool's vault account (a program address, not a user's) */
  vault: string | null;
}

/**
 * What the reader needs of a Connection, so a test can stand in for the RPC. fix3: the transactions are read through
 * its raw JSON-RPC (pool-core chain/txLogs.ts), so a test stands in for `_rpcRequest` as well.
 */
export type V2Rpc = Pick<Connection, 'getAccountInfo' | 'getMultipleAccountsInfo' | 'getSignaturesForAddress' | 'rpcEndpoint'>;

const u64 = (b: Buffer, o: number): bigint => b.readBigUInt64LE(o);
const magicOf = (b: Buffer) => b.subarray(0, 7).toString('latin1');

export interface V2Config {
  doors: bigint[];
  curTree: number;
  cpCount: bigint;
  vault: PublicKey;
  cptable: PublicKey;
  acc: PublicKey;
}

export function decodeConfig(b: Buffer): V2Config {
  if (b.length < CFG.acc + 32 || magicOf(b) !== CFG.magic) throw new Error('not a v2 config');
  const P = (i: number) => u64(b, CFG.params + 8 * i);
  const n = Number(P(CFG.nDoors));
  if (n < 1 || n > 10) throw new Error('door count out of range');
  return {
    doors: Array.from({ length: n }, (_, k) => P(CFG.doors + k)),
    curTree: Number(u64(b, CFG.curTree)),
    cpCount: u64(b, CFG.cpCount),
    vault: new PublicKey(b.subarray(CFG.vault, CFG.vault + 32)),
    cptable: new PublicKey(b.subarray(CFG.cptable, CFG.cptable + 32)),
    acc: new PublicKey(b.subarray(CFG.acc, CFG.acc + 32)),
  };
}

export function decodeTreeLeaves(b: Buffer, g: number): bigint {
  if (b.length < TREE.leaves + 8 || magicOf(b) !== TREE.magic) throw new Error('not a v2 tree');
  if (Number(u64(b, TREE.g)) !== g) throw new Error('tree index mismatch');
  return u64(b, TREE.leaves);
}

export function decodeAccIndex(b: Buffer): bigint {
  if (b.length < ACC.index + 8 || magicOf(b) !== ACC.magic) throw new Error('not a v2 accumulator');
  return u64(b, ACC.index);
}

/** The unix time of checkpoint `n`, or null when its row was overwritten or the table is empty. */
export function decodeCheckpointTime(b: Buffer, n: bigint): bigint | null {
  if (b.length < CKP.base || magicOf(b) !== CKP.magic) throw new Error('not a v2 checkpoint table');
  const rows = u64(b, CKP.rows);
  if (rows === 0n || n === 0n) return null;
  const o = CKP.base + CKP.row * Number((n - 1n) % rows);
  if (b.length < o + CKP.row || u64(b, o + CKP.number) !== n) return null;
  return u64(b, o + CKP.unixTs);
}

/** The door a deposit's minted value came through: value = door - fee, the fee at most DEPOSIT_FEE_BPS_MAX. */
export function doorOfValue(value: bigint, doors: readonly bigint[]): bigint | null {
  for (const d of doors) if (value <= d && value >= d - (d * DEPOSIT_FEE_BPS_MAX) / 10_000n) return d;
  return null;
}

/* ---------------- deposits per size: a running count over the vault's transactions ---------------- */

/**
 * The deposits per size are not stored in any account, so they are counted from the deposit events (P1V2DEP) of the
 * transactions that touch the vault, once each: the count carries the newest vault signature it covered, and the
 * next round reads only what came after. The pool transactions also touch the vault; the ones the accumulator lists
 * are skipped without a read. Kept server side (KV or memory), never sent to a browser.
 */
export interface DoorTally {
  era: string;
  /** newest vault signature covered (finalized), null before the first round */
  vaultCursor: string | null;
  /** newest accumulator signature seen at the last complete round */
  accCursor: string | null;
  /** deposits by door, in lamports as a decimal string */
  counts: Record<string, number>;
  /** deposit events whose value fits no door of the config (none expected) */
  unmatched: number;
  /** the last round reached the newest vault transaction */
  complete: boolean;
}

export function emptyTally(era: bigint): DoorTally {
  return { era: era.toString(), vaultCursor: null, accCursor: null, counts: {}, unmatched: 0, complete: false };
}

type SigInfo = Awaited<ReturnType<Connection['getSignaturesForAddress']>>[number];

const MAX_SIG_PAGES = 50;

/** Signatures of `address` newer than `until` (all of them when null), newest first, finalized. */
async function sigsSince(rpc: V2Rpc, address: PublicKey, until: string | null): Promise<SigInfo[]> {
  const out: SigInfo[] = [];
  let before: string | undefined;
  for (let p = 0; p < MAX_SIG_PAGES; p++) {
    const page = await rpc.getSignaturesForAddress(address, { limit: 1000, before, until: until ?? undefined }, 'finalized');
    out.push(...page);
    if (page.length < 1000) return out;
    before = page[page.length - 1].signature;
  }
  throw new Error('signature history longer than expected');
}

/** Transactions read in parallel per step: enough to finish a cold count in a few rounds, little for the RPC. */
const TX_STEP = 8;

/**
 * Advance the count from `prev` towards the newest vault transaction, within `budgetMs`. Each step moves the counts
 * and the cursor together, so a round cut short (budget, a failed read) keeps a consistent count; `complete` says
 * whether this round reached the newest transaction.
 */
export async function advanceDoorTally(
  rpc: V2Rpc,
  era: bigint,
  cfg: Pick<V2Config, 'vault' | 'acc' | 'doors'>,
  prev: DoorTally | null,
  budgetMs: number,
  now: () => number = Date.now,
): Promise<DoorTally> {
  const t: DoorTally = prev && prev.era === era.toString() ? { ...prev, counts: { ...prev.counts }, complete: false } : emptyTally(era);
  const start = now();
  const raw = rawRpcOfConnection(rpc);
  try {
    const vault = (await sigsSince(rpc, cfg.vault, t.vaultCursor)).reverse(); // oldest first
    const accSigs = await sigsSince(rpc, cfg.acc, t.accCursor);
    const poolTx = new Set(accSigs.map((s) => s.signature));
    let i = 0;
    let steps = 0;
    while (i < vault.length) {
      // at least one step per round, so a slow listing (a throttled RPC) cannot stall the count
      if (steps++ > 0 && now() - start > budgetMs) return t;
      // the next step: up to TX_STEP transactions to read, by their position in `vault`
      const step: number[] = [];
      let j = i;
      while (j < vault.length && step.length < TX_STEP) {
        const s = vault[j];
        if (!s.err && !poolTx.has(s.signature)) step.push(j);
        j++;
      }
      // fix3: every transaction version (v1 first, once more at the version a -32015 names): at version 0, one v1
      // transaction naming the vault was "missing" forever, and every round stopped before it
      const read = (sig: string) => readTxLogs(raw, sig, 'finalized');
      const settled = await Promise.allSettled(step.map((k) => read(vault[k].signature)));
      for (let n = 0; n < step.length; n++) {
        const k = step[n];
        const s = settled[n];
        // A per-method rate limit (the keyless public endpoint refuses parallel reads): a refused read is tried once
        // more on its own. A transaction still missing ends the round just before it: the count and the cursor cover
        // everything older, and the next round starts with it.
        const tx = s.status === 'fulfilled' && s.value ? s.value : await read(vault[k].signature).catch(() => null);
        if (!tx) {
          if (k > 0) t.vaultCursor = vault[k - 1].signature;
          return t;
        }
        for (const ev of poolLogsOf(tx.logMessages)) {
          if (ev.kind !== 'deposit' || ev.migrated) continue;
          const d = doorOfValue(ev.door, cfg.doors);
          if (d === null) t.unmatched++;
          else t.counts[d.toString()] = (t.counts[d.toString()] ?? 0) + 1;
        }
      }
      t.vaultCursor = vault[j - 1].signature;
      i = j;
    }
    if (accSigs.length) t.accCursor = accSigs[0].signature;
    t.complete = true;
    return t;
  } catch {
    return t;
  }
}

/* ---------------- the snapshot ---------------- */

const owned = (a: { owner: PublicKey } | null) => !!a && a.owner.equals(ZK_SHIELDED);

/**
 * One snapshot of the v2 pool: the config, then the accumulator, the vault, the checkpoint table and every tree in
 * one batched read. Each figure is null when its own read fails; `live` is false when the config cannot be read.
 */
export async function readV2Metrics(
  rpc: V2Rpc,
  era: bigint,
  o: { tally: DoorTally | null; tallyBudgetMs: number; now?: () => number },
): Promise<{ metrics: V2Metrics; tally: DoorTally | null }> {
  const now = o.now ?? Date.now;
  const m: V2Metrics = {
    live: false,
    network: 'devnet',
    snapshotAt: now(),
    notes: null,
    poolTxs: null,
    solHeld: null,
    checkpoints: null,
    checkpointAgeSec: null,
    deposits: null,
    doors: [],
    vault: null,
  };
  let cfg: V2Config;
  try {
    const a = await rpc.getAccountInfo(pdas.config(era), 'confirmed');
    if (!a || !owned(a)) return { metrics: m, tally: o.tally };
    cfg = decodeConfig(Buffer.from(a.data));
  } catch {
    return { metrics: m, tally: o.tally };
  }
  m.live = true;
  m.checkpoints = Number(cfg.cpCount);
  m.vault = cfg.vault.toBase58();
  m.doors = cfg.doors.map((d) => ({ sol: Number(d) / LAMPORTS_PER_SOL, deposits: null }));

  try {
    const trees = Array.from({ length: cfg.curTree + 1 }, (_, g) => pdas.tree(era, g));
    const [acc, vault, cpt, ...treeAccs] = await rpc.getMultipleAccountsInfo([cfg.acc, cfg.vault, cfg.cptable, ...trees], 'confirmed');
    try {
      if (owned(acc)) m.poolTxs = Number(decodeAccIndex(Buffer.from(acc!.data)));
    } catch {
      /* stays null */
    }
    if (owned(vault)) m.solHeld = vault!.lamports / LAMPORTS_PER_SOL;
    try {
      const ts = owned(cpt) ? decodeCheckpointTime(Buffer.from(cpt!.data), cfg.cpCount) : null;
      if (ts !== null) m.checkpointAgeSec = Math.max(0, Math.floor(now() / 1000) - Number(ts));
    } catch {
      /* stays null */
    }
    try {
      let notes = 0n;
      treeAccs.forEach((t, g) => {
        if (!owned(t)) throw new Error('tree missing');
        notes += decodeTreeLeaves(Buffer.from(t!.data), g);
      });
      m.notes = Number(notes);
    } catch {
      /* stays null */
    }
  } catch {
    /* the batched read failed: every figure it feeds stays null */
  }

  const tally = await advanceDoorTally(rpc, era, cfg, o.tally, o.tallyBudgetMs, now);
  if (tally.complete) {
    m.doors = cfg.doors.map((d) => ({ sol: Number(d) / LAMPORTS_PER_SOL, deposits: tally.counts[d.toString()] ?? 0 }));
    m.deposits = m.doors.reduce((s, d) => s + (d.deposits ?? 0), 0) + tally.unmatched;
  }
  return { metrics: m, tally };
}
