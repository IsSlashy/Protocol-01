/**
 * The relayer's view of the pool for its pre-upload checks (SD 8), read from
 * the global pool accounts (wp8-interface v2 offsets) and the relayer's own
 * nullifier copy; nothing here is about a user.
 */
import { PublicKey, type Connection } from '@solana/web3.js';
import { readU64le } from '../felt';
import { pdas, vjsPriorityFee, ZK_SHIELDED, type VjsBudget } from '../chain/ix';
import { feeReserveActive } from '../chain/feeReserve';
import { paramsFromConfig } from '../chain/poolChain';
import { envelopePrepaid, isFixedEnvelopePool, isNetEnvelopePool } from '../fixedEnvelope';
import type { Statement } from '../vjs';
import type { RelayerPoolView } from './checks';

export const TREE_CAPACITY = 1 << 22;

export interface PoolLayoutRead {
  era: bigint; epochSlots: bigint; L_out: bigint; L_fee: bigint; limEpoch: bigint; limPayouts: bigint; limFees: bigint;
  currentTree: number; queue: Uint8Array; cptable: Uint8Array;
  /** WP10c: C_note, V_min, V_exit and W of the live parameter block */
  cNote: bigint; vMin: bigint; vExit: bigint; windowSlots: bigint;
  /** run2 relayer: the pool transaction's compute budget, P_CULIM and P_CUPRICE of the live parameter block */
  vjsBudget: VjsBudget;
}

export function parseConfig(b: Uint8Array): PoolLayoutRead {
  if (String.fromCharCode(...b.subarray(0, 7)) !== 'P1V2CFG') throw new Error('not a v2 config');
  const P = (i: number) => readU64le(b, 48 + 8 * i);
  return {
    era: readU64le(b, 8), epochSlots: P(11), L_out: P(13), L_fee: P(14), limEpoch: readU64le(b, 640), limPayouts: readU64le(b, 648),
    limFees: readU64le(b, 656), currentTree: Number(readU64le(b, 664)), queue: b.slice(760, 792), cptable: b.slice(792, 824),
    cNote: P(2), vMin: P(3), vExit: P(4), windowSlots: P(12),
    vjsBudget: { cuLimit: Number(P(17)), cuPrice: P(18) },
  };
}

/**
 * Audit 2026-12-04 (R-2): the accounts vp_vjs refuses as the recipient of a payout (value_pool/ix.rs step 6:
 * IX_CONFIG, IX_VAULT, IX_POT, IX_QUEUE, IX_CPT, IX_ACC, IX_TREE, IX_NFT, IX_CUR, IX_NEXT, IX_STAGE), in base58, as the
 * relayer's pool transaction names them (chain/ix.ts vpVjs). Accounts that do not exist yet (the next tree, the stage)
 * are named here too: the program compares keys, not owners. `treeG`: the tree state of the statement's tree g, whose
 * bytes 24 to 56 name its nullifier tree (readPoolAccounts); null leaves that one out (the precheck refuses 'tree').
 */
export function vjsRefusedRecipients(era: bigint, cfg: PoolLayoutRead, treeG: Uint8Array | null, g: number, submitter: PublicKey): string[] {
  const keys = [
    pdas.config(era), pdas.vault(era), pdas.pot(era), new PublicKey(cfg.queue), new PublicKey(cfg.cptable), pdas.acc(era),
    pdas.tree(era, g), pdas.tree(era, cfg.currentTree), pdas.tree(era, cfg.currentTree + 1), pdas.stage(submitter),
  ];
  if (treeG && treeG.length >= 56) keys.push(new PublicKey(treeG.slice(24, 56)));
  return keys.map((k) => k.toBase58());
}

export function queueFree(b: Uint8Array): number {
  const head = readU64le(b, 16); const tail = readU64le(b, 24); const cap = readU64le(b, 48);
  return Number(cap - (tail - head));
}

export function treeRoom(b: Uint8Array): number {
  return TREE_CAPACITY - Number(readU64le(b, 56));
}

/**
 * 'fixed' for an envelope pool of either deposit rule (D75, relay 2026-12-03): the door + F cap (100 SOL + F, six or
 * nine doors, the devnet program of 2026-11-29) and the door + 3F cap (100 SOL + 3F, nine doors only). The relay ships
 * before the era moves from one to the other, so it takes both; any other cap or door table is 'mismatch' when the
 * envelope profile is required (P01_V2_REQUIRE_ENVELOPE_PROFILE=1), else 'historical'.
 */
export function envelopeRelayProfile(params: Parameters<typeof isFixedEnvelopePool>[0], required = false) {
  if (isFixedEnvelopePool(params)) return 'fixed';
  return required ? 'mismatch' : 'historical';
}

export async function readRelayerView(conn: Connection, o: {
  era: bigint; pool: PublicKey; nullifiers: () => Set<string>; inFlight: () => { vOut: bigint; fee: bigint }[];
  stageSlots: bigint; marginSlots: bigint; canOpenNextTree: boolean;
  requireEnvelopeProfile?: boolean;
  envelopeCrowd?: (st: Statement, maturitySeconds: number) => boolean;
}): Promise<RelayerPoolView> {
  const [cfgAcc, slot] = await Promise.all([conn.getAccountInfo(pdas.config(o.era), 'confirmed'), conn.getSlot('confirmed')]);
  if (!cfgAcc) throw new Error('v2 config missing');
  if (!cfgAcc.owner.equals(ZK_SHIELDED) || !o.pool.equals(pdas.config(o.era))) throw new Error('invalid v2 config owner or address');
  const c = parseConfig(new Uint8Array(cfgAcc.data));
  const params = paramsFromConfig(new Uint8Array(cfgAcc.data));
  const profile = envelopeRelayProfile(params, o.requireEnvelopeProfile);
  if (c.era !== o.era) throw new Error('invalid v2 config era');
  const [q, cur, next] = await conn.getMultipleAccountsInfo([new PublicKey(c.queue), pdas.tree(o.era, c.currentTree), pdas.tree(o.era, c.currentTree + 1)], 'confirmed');
  const sameEpoch = c.epochSlots > 0n && c.limEpoch === BigInt(slot) / c.epochSlots;
  return {
    era: c.era, nullifiers: o.nullifiers(),
    ...(profile === 'fixed' ? { envelopeCrowd: (st: Statement) => o.envelopeCrowd?.(st, params.maturitySeconds) ?? false } : {}),
    envelopeProfileMismatch: profile === 'mismatch',
    epoch: { payouts: sameEpoch ? c.limPayouts : 0n, fees: sameEpoch ? c.limFees : 0n, L_out: c.L_out, L_fee: c.L_fee },
    inFlight: o.inFlight(), queueFree: q ? queueFree(new Uint8Array(q.data)) : 0, currentTreeRoom: cur ? treeRoom(new Uint8Array(cur.data)) : 0,
    nextTreeOpen: !!next, canOpenNextTree: o.canOpenNextTree, slot: BigInt(slot), stageSlots: o.stageSlots, marginSlots: o.marginSlots,
    pool: o.pool.toBytes(), bounds: { cNote: c.cNote, vMin: c.vMin, vExit: c.vExit, windowSlots: c.windowSlots },
    poolPriorityFeeLamports: vjsPriorityFee(c.vjsBudget),
  };
}

/** The pool accounts a deposit or a pool transaction names, read from the config and tree states. */
export async function readPoolAccounts(conn: Connection, era: bigint): Promise<import('../chain/ix').PoolAccounts> {
  const a = await conn.getAccountInfo(pdas.config(era), 'confirmed');
  if (!a) throw new Error('v2 config missing');
  const cfg = parseConfig(new Uint8Array(a.data));
  const trees = new Map<number, PublicKey>();
  // perf-2026-10-10: both tree states read at once (they were two round trips one after the other)
  const gs = [cfg.currentTree, Math.max(0, cfg.currentTree - 1)];
  const ts = await Promise.all(gs.map((g) => conn.getAccountInfo(pdas.tree(era, g), 'confirmed')));
  gs.forEach((g, i) => { const t = ts[i]; if (t) trees.set(g, new PublicKey(new Uint8Array(t.data).slice(24, 56))); });
  const cd = new Uint8Array(a.data);
  const params = paramsFromConfig(cd);
  return {
    era, queue: new PublicKey(cfg.queue), cptable: new PublicKey(cfg.cptable), currentTree: cfg.currentTree,
    treasuryShare: cd.length >= 896 ? readU64le(cd, 888) : 0n,
    depositFeeBps: params.depositFeeBps, netEnvelopeDeposits: isNetEnvelopePool(params), envelopePrepaid: envelopePrepaid(params),
    feeReserveActive: feeReserveActive(cd),
    vjsBudget: cfg.vjsBudget,
    nfTree: (g) => { const k = trees.get(g); if (!k) throw new Error(`nullifier tree of ${g} unknown`); return k; },
  };
}
