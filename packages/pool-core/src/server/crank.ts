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
 */
import type { Connection, Keypair, TransactionInstruction } from '@solana/web3.js';
import { PublicKey, SystemProgram } from '@solana/web3.js';
import { headTree, queueState, treesOf, vpCheckpoint, vpFlush } from '../chain/admin';
import { pdas } from '../chain/ix';
import { readU64le } from '../felt';

export interface CheckpointInput {
  slot: bigint;
  lastCheckpointSlot: bigint;
  E: bigint;
  W: bigint;
  /** the tree and leaf count of the newest checkpoint row, and of the current tree now */
  rowTree: bigint; rowCount: bigint; curTree: bigint; curLeaves: bigint;
  /** slots a new payment needs before t_hi (the relayer's headroom) plus the wallet's proving slack */
  keepAliveSlots: bigint;
}

/** the lazy rule, pure */
export function shouldCheckpoint(i: CheckpointInput): 'leaves' | 'keep-alive' | null {
  if (i.slot < i.lastCheckpointSlot + i.E) return null; // the program refuses earlier (CheckpointEarly)
  if (i.curTree !== i.rowTree || i.curLeaves !== i.rowCount) return 'leaves';
  if (i.slot + i.keepAliveSlots >= i.lastCheckpointSlot + i.W) return 'keep-alive';
  return null;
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
}

export interface CrankTick { flushed: number; checkpoint: 'leaves' | 'keep-alive' | null; refilled: bigint }

export function createCrank(c: CrankConfig): { tick(): Promise<CrankTick>; refilledToday(): bigint } {
  const now = c.now ?? (() => Date.now());
  let day = -1; let today = 0n; let heldLogged = -1;
  async function cfgBytes(): Promise<Uint8Array> {
    const a = await c.conn.getAccountInfo(pdas.config(c.era), 'confirmed');
    if (!a) throw new Error('v2 config missing');
    return new Uint8Array(a.data);
  }
  async function refill(): Promise<bigint> {
    const r = c.refill;
    if (!r) return 0n;
    const d = Math.floor(now() / 86_400_000);
    if (d !== day) { day = d; today = 0n; }
    const bal = BigInt(await c.conn.getBalance(c.crank.publicKey, 'confirmed'));
    if (bal >= r.minLamports) return 0n;
    const amount = refillAmount({ balance: bal, today, minLamports: r.minLamports, targetLamports: r.targetLamports, maxPerDayLamports: r.maxPerDayLamports });
    if (amount <= 0n || !(await r.fund(amount))) {
      if (heldLogged !== day) { heldLogged = day; c.log?.('crank: refill held (daily cap or no margin); logged once a day'); }
      return 0n;
    }
    const sig = await c.send([SystemProgram.transfer({ fromPubkey: r.from.publicKey, toPubkey: c.crank.publicKey, lamports: amount })], [r.from]);
    today += amount;
    c.log?.(`crank: refilled ${amount} lamports (${sig})`);
    return amount;
  }
  return {
    refilledToday: () => today,
    async tick() {
      const refilled = await refill();
      let flushed = 0;
      for (;;) {
        const cfg = await cfgBytes();
        const qk = new PublicKey(cfg.subarray(760, 792));
        const qa = await c.conn.getAccountInfo(qk, 'confirmed');
        if (!qa) throw new Error('queue missing');
        const q = queueState(new Uint8Array(qa.data));
        if (q.head === q.tail) break;
        await c.send(vpFlush(c.crank.publicKey, c.era, qk, headTree(q, treesOf(cfg).current)), [c.crank]);
        flushed++;
      }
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
      const slot = BigInt(await c.conn.getSlot('confirmed'));
      const why = shouldCheckpoint({
        slot, lastCheckpointSlot: readU64le(cfg, 680), E: P(11), W: P(12),
        rowTree: count === 0n ? -1n : BigInt(dv.getUint32(o, true)), rowCount: count === 0n ? -1n : BigInt(dv.getUint32(o + 4, true)),
        curTree: BigInt(cur), curLeaves: readU64le(new Uint8Array(tree.data), 64), keepAliveSlots: c.keepAliveSlots ?? 1_050n,
      });
      if (why) {
        try {
          const sig = await c.send(vpCheckpoint(c.crank.publicKey, c.era, cptKey, cur, new PublicKey(cfg.subarray(760, 792))), [c.crank]);
          c.log?.(`crank: checkpoint (${why}) ${sig}`);
        } catch (e) {
          c.log?.(`crank: checkpoint refused: ${(e as Error).message.slice(0, 120)}`);
          return { flushed, checkpoint: null, refilled };
        }
      }
      return { flushed, checkpoint: why, refilled };
    },
  };
}
