/**
 * WP10c item 5: the crank inside the relayer worker (scripts/bench/wp10/crank.mts made durable), lazy and funded
 * from the relayer's earnings.
 *
 * Lazy: vp_flush runs whenever the queue holds leaves (it pays kappa per leaf to the crank). vp_checkpoint runs only
 * when (a) new leaves sit in the tree since the last checkpoint row (a fresh deposit or a payment's outputs must
 * become spendable within 5 minutes: the next row lands at the first slot the program allows, last + E), or (b) the
 * newest row is about to become unusable for a new proof: a payment names a row t_lo and must land by t_lo + W, so a
 * row is kept usable for a proof started now (headroom + proving slack). When the pool is idle, a checkpoint lands
 * every W - headroom - slack slots instead of every E. A row is never written earlier than the program allows.
 *
 * Refill: when the crank key falls below minLamports, the relayer key sends it up to targetLamports, at most
 * maxPerDayLamports a day, and only when the relayer's float ledger says the amount is margin (fund() answers).
 *
 * crank-2026-10-15 (founder pick, lever 10 of the speed study): with a grid, rows land in the last slots of the mirror's
 * windows. A wallet sees a row only once the window that holds it is complete, so a row at last + E that falls early in a
 * window gives nothing sooner, and it pushes the next row E later, often into the next window: a deposit waited for the
 * row (0 to E) and then for that row's window (0 to E). Aimed at the window's end, a row holds every leaf of its window
 * and the wait is one window (0 to E). The program rule, the row count when busy and every parameter stay as they are.
 */
import type { Connection, Keypair, TransactionInstruction } from '@solana/web3.js';
import { PublicKey, SystemProgram } from '@solana/web3.js';
import { headTree, queueState, treesOf, vpCheckpoint, vpFlush } from '../chain/admin';
import { pdas } from '../chain/ix';
import { readU64le } from '../felt';
import type { KeyValueStore } from '../vault';

export interface CheckpointInput {
  slot: bigint;
  lastCheckpointSlot: bigint;
  E: bigint;
  W: bigint;
  /** the tree and leaf count of the newest checkpoint row, and of the current tree now */
  rowTree: bigint; rowCount: bigint; curTree: bigint; curLeaves: bigint;
  /** slots a new payment needs before t_hi (the relayer's headroom) plus the wallet's proving slack */
  keepAliveSlots: bigint;
  /** the mirror grid to aim at; without it, a row lands at the first slot the program allows (the rule of WP10c) */
  grid?: CrankGrid;
}

/** The windows the mirror serves (the worker's P01_V2_FIRST_SLOT and P01_V2_EPOCH_SLOTS) and where a row aims in them. */
export interface CrankGrid {
  firstSlot: bigint;
  slots: bigint;
  /** a row aims at the window's end less these slots: room for a flush, the landing and a busy block */
  aimSlots: bigint;
  /** past the aim (the program allowed it late), a row still goes until the window's end less these slots; later, it
   * waits for the aim of the next window (a row that crossed the end would push the next one a window late) */
  lateSlots: bigint;
  /** an idle keep-alive moves up to these slots earlier to land on an aim slot (0: never; below `slots`) */
  snapSlots: bigint;
}

/**
 * The grid and the in-tick wait from the worker's variables, pure (verify5-2026-10-17). A value is read like the worker's
 * other numbers (trimmed, Number, unset or empty gives the default); one that is not a whole number is named in `bad` and
 * gives no grid (the rule before), or the default wait. Never throws: a typo must not stop the worker and its rows.
 * P01_V2_CRANK_AIM_SLOTS=0 is the off switch; a grid the rule cannot use (aim >= window, late > aim, snap >= window, a
 * negative value) is off too.
 */
export function crankGridFromEnv(env: Record<string, string | undefined>): { grid?: CrankGrid; nearSlots: bigint; bad: string[] } {
  const bad: string[] = [];
  const whole = (k: string, d: bigint): bigint | undefined => {
    const v = env[k]?.trim();
    if (!v) return d;
    const n = Number(v);
    if (Number.isSafeInteger(n)) return BigInt(n);
    bad.push(k);
    return undefined;
  };
  const firstSlot = whole('P01_V2_FIRST_SLOT', 0n); const slots = whole('P01_V2_EPOCH_SLOTS', 750n);
  const aimSlots = whole('P01_V2_CRANK_AIM_SLOTS', 60n); const lateSlots = whole('P01_V2_CRANK_LATE_SLOTS', 20n);
  const snapSlots = whole('P01_V2_CRANK_SNAP_SLOTS', 375n);
  const nearSlots = whole('P01_V2_CRANK_NEAR_SLOTS', 30n) ?? 30n;
  if (firstSlot === undefined || slots === undefined || aimSlots === undefined || lateSlots === undefined || snapSlots === undefined) return { nearSlots, bad };
  const ok = aimSlots > 0n && aimSlots < slots && lateSlots >= 0n && lateSlots <= aimSlots && snapSlots >= 0n && snapSlots < slots;
  return { grid: ok ? { firstSlot, slots, aimSlots, lateSlots, snapSlots } : undefined, nearSlots, bad };
}

const floorDiv = (a: bigint, b: bigint): bigint => (a >= 0n ? a / b : -((-a + b - 1n) / b));
const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);

/** the first slot at or after x where a row lands in the last slots of its window, pure */
export function gridSlot(g: CrankGrid, x: bigint): bigint {
  const end = g.firstSlot + (floorDiv(x - g.firstSlot, g.slots) + 1n) * g.slots;
  if (x <= end - g.aimSlots) return end - g.aimSlots;
  if (x <= end - g.lateSlots) return x;
  return end + g.slots - g.aimSlots;
}

/**
 * The lazy rule, pure: why the next row is written and the slot it waits for (the caller writes it once slot >= at).
 * Never before last + E (the program refuses earlier: CheckpointEarly, ix.rs:451) and, idle, never after the keep-alive
 * slot last + W - keepAlive. With a grid, leaves wait for the aim slot of their window, and an idle keep-alive moves up
 * to snapSlots earlier when that puts it on an aim slot.
 */
export function planCheckpoint(i: CheckpointInput): { why: 'leaves' | 'keep-alive'; at: bigint } {
  const allowed = i.lastCheckpointSlot + i.E;
  const leaves = i.curTree !== i.rowTree || i.curLeaves !== i.rowCount;
  let keep = max(allowed, i.lastCheckpointSlot + i.W - i.keepAliveSlots);
  const g = i.grid;
  if (!g) return leaves ? { why: 'leaves', at: allowed } : { why: 'keep-alive', at: keep };
  // the latest aim (or allowed late) slot of the keep-alive's window or the one before, from now on
  const kd = floorDiv(keep - g.firstSlot, g.slots);
  for (const k of [kd, kd - 1n]) {
    const start = g.firstSlot + k * g.slots;
    const c = gridSlot(g, max(max(allowed, start), i.slot));
    if (c < start + g.slots && c <= keep && keep - c <= g.snapSlots) { keep = c; break; }
  }
  if (!leaves) return { why: 'keep-alive', at: keep };
  const at = gridSlot(g, max(allowed, i.slot));
  return { why: 'leaves', at: at < keep ? at : keep };
}

/** the lazy rule at one slot */
export function shouldCheckpoint(i: CheckpointInput): 'leaves' | 'keep-alive' | null {
  const p = planCheckpoint(i);
  return i.slot >= p.at ? p.why : null;
}

/** the refill rule, pure: nothing at or above minLamports; else up to targetLamports, never past the daily cap */
export function refillAmount(o: { balance: bigint; today: bigint; minLamports: bigint; targetLamports: bigint; maxPerDayLamports: bigint }): bigint {
  if (o.balance >= o.minLamports) return 0n;
  let amount = o.targetLamports - o.balance;
  if (o.today + amount > o.maxPerDayLamports) amount = o.maxPerDayLamports - o.today;
  return amount > 0n ? amount : 0n;
}

export interface CrankConfig {
  conn: Connection;
  crank: Keypair;
  era: bigint;
  /** signs, sends and confirms; resolves with the signature (the worker's sender) */
  send: (ixs: TransactionInstruction[], signers: Keypair[]) => Promise<string>;
  keepAliveSlots?: bigint;
  /** crank-2026-10-15: aim the rows at the mirror grid (planCheckpoint) */
  grid?: CrankGrid;
  /** with a grid, a row due within these slots is waited for inside the tick (getSlot every pollMs, at most maxWaitMs),
   * then the leaves that came meanwhile are flushed into it: a 4 s tick alone lands rows about 10 slots late, and each
   * late row pushes the next one (default 30 slots, 250 ms, 20 s) */
  nearSlots?: bigint;
  pollMs?: number;
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  refill?: {
    from: Keypair;
    minLamports: bigint;
    targetLamports: bigint;
    maxPerDayLamports: bigint;
    /** true when `amount` is margin of the relayer key (balance minus every reservation, above its floor) */
    fund: (amount: bigint) => Promise<boolean>;
  };
  log?: (line: string) => void;
  now?: () => number;
  /**
   * Audit 2026-12-04 (R-13): where the day's refill total is kept, so a restart in the same clock day does not give
   * the crank a fresh `maxPerDayLamports`. Without it the total lives in memory only, as before.
   */
  store?: KeyValueStore;
}

/** R-13: the store key of the crank's refill total of the current clock day */
export const CRANK_REFILL_KEY = 'crank:refill';

export interface CrankTick { flushed: number; checkpoint: 'leaves' | 'keep-alive' | null; refilled: bigint }

export function createCrank(c: CrankConfig): { tick(): Promise<CrankTick>; refilledToday(): bigint } {
  const now = c.now ?? (() => Date.now());
  let day = -1; let today = 0n; let heldLogged = -1;
  // R-13: the day's total a previous run kept, read once before the first refill decision; written before each transfer
  let loaded = !c.store;
  async function loadToday(): Promise<void> {
    loaded = true;
    const raw = await c.store!.get(CRANK_REFILL_KEY).catch(() => undefined);
    if (!raw) return;
    try {
      const o = JSON.parse(new TextDecoder().decode(raw)) as { day?: unknown; today?: unknown };
      if (!Number.isSafeInteger(o.day) || typeof o.today !== 'string' || BigInt(o.today) < 0n) throw new Error('shape');
      day = o.day as number; today = BigInt(o.today);
    } catch { c.log?.('crank: the stored refill total is unreadable, the day counts from zero'); }
  }
  const saveToday = async () => {
    await c.store?.put(CRANK_REFILL_KEY, new TextEncoder().encode(JSON.stringify({ day, today: today.toString() })));
  };
  async function cfgBytes(): Promise<Uint8Array> {
    const a = await c.conn.getAccountInfo(pdas.config(c.era), 'confirmed');
    if (!a) throw new Error('v2 config missing');
    return new Uint8Array(a.data);
  }
  async function refill(): Promise<bigint> {
    const r = c.refill;
    if (!r) return 0n;
    if (!loaded) await loadToday();
    const d = Math.floor(now() / 86_400_000);
    if (d !== day) { day = d; today = 0n; }
    const bal = BigInt(await c.conn.getBalance(c.crank.publicKey, 'confirmed'));
    if (bal >= r.minLamports) return 0n;
    const amount = refillAmount({ balance: bal, today, minLamports: r.minLamports, targetLamports: r.targetLamports, maxPerDayLamports: r.maxPerDayLamports });
    if (amount <= 0n || !(await r.fund(amount))) {
      if (heldLogged !== day) { heldLogged = day; c.log?.('crank: refill held (daily cap or no margin); logged once a day'); }
      return 0n;
    }
    // R-13: counted and written before the transfer is sent, so a stop between the two over-counts, never under-counts;
    // a send that throws takes it back, as before (the total only counted a transfer whose send returned)
    today += amount;
    await saveToday();
    let sig: string;
    try {
      sig = await c.send([SystemProgram.transfer({ fromPubkey: r.from.publicKey, toPubkey: c.crank.publicKey, lamports: amount })], [r.from]);
    } catch (e) {
      today -= amount;
      await saveToday().catch(() => {});
      throw e;
    }
    c.log?.(`crank: refilled ${amount} lamports (${sig})`);
    return amount;
  }
  async function flushAll(): Promise<number> {
    let flushed = 0;
    for (;;) {
      const cfg = await cfgBytes();
      const qk = new PublicKey(cfg.subarray(760, 792));
      const qa = await c.conn.getAccountInfo(qk, 'confirmed');
      if (!qa) throw new Error('queue missing');
      const q = queueState(new Uint8Array(qa.data));
      if (q.head === q.tail) return flushed;
      await c.send(vpFlush(c.crank.publicKey, c.era, qk, headTree(q, treesOf(cfg).current)), [c.crank]);
      flushed++;
    }
  }
  /** the newest row and the current tree, as the rule reads them, at the confirmed slot */
  async function view() {
    const cfg = await cfgBytes();
    const P = (i: number) => readU64le(cfg, 48 + 8 * i);
    const cur = treesOf(cfg).current;
    const cptKey = new PublicKey(cfg.subarray(792, 824));
    const [cpt, tree] = await c.conn.getMultipleAccountsInfo([cptKey, pdas.tree(c.era, cur)], 'confirmed');
    if (!cpt || !tree) throw new Error('checkpoint table or tree missing');
    const k = new Uint8Array(cpt.data);
    const count = readU64le(cfg, 688);
    const rows = readU64le(k, 16);
    const o = 32 + 64 * Number(count === 0n ? 0n : (count - 1n) % rows);
    const dv = new DataView(k.buffer, k.byteOffset, k.byteLength);
    const input: CheckpointInput = {
      slot: BigInt(await c.conn.getSlot('confirmed')), lastCheckpointSlot: readU64le(cfg, 680), E: P(11), W: P(12),
      rowTree: count === 0n ? -1n : BigInt(dv.getUint32(o, true)), rowCount: count === 0n ? -1n : BigInt(dv.getUint32(o + 4, true)),
      curTree: BigInt(cur), curLeaves: readU64le(new Uint8Array(tree.data), 64), keepAliveSlots: c.keepAliveSlots ?? 1_050n, grid: c.grid,
    };
    return { cfg, cur, cptKey, input };
  }
  const sleep = c.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  return {
    refilledToday: () => today,
    async tick() {
      const refilled = await refill();
      let flushed = await flushAll();
      let v = await view();
      let plan = planCheckpoint(v.input);
      if (c.grid && v.input.slot < plan.at && plan.at - v.input.slot <= (c.nearSlots ?? 30n)) {
        const until = now() + (c.maxWaitMs ?? 20_000);
        let slot = v.input.slot;
        while (slot < plan.at && now() < until) { await sleep(c.pollMs ?? 250); slot = BigInt(await c.conn.getSlot('confirmed')); }
        if (slot < plan.at) return { flushed, checkpoint: null, refilled };
        flushed += await flushAll();
        v = await view();
        plan = planCheckpoint(v.input);
      }
      const { cfg, cur, cptKey } = v;
      const why = v.input.slot >= plan.at ? plan.why : null;
      if (why) {
        try {
          const sig = await c.send(vpCheckpoint(c.crank.publicKey, c.era, cptKey, cur, new PublicKey(cfg.subarray(760, 792))), [c.crank]);
          c.log?.(`crank: checkpoint (${why}) at slot ${v.input.slot}, aimed ${plan.at} ${sig}`);
        } catch (e) {
          c.log?.(`crank: checkpoint refused: ${(e as Error).message.slice(0, 120)}`);
          return { flushed, checkpoint: null, refilled };
        }
      }
      return { flushed, checkpoint: why, refilled };
    },
  };
}
