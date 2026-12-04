/**
 * WP10c (founder point 45, item 3): every precondition vp_vjs checks on chain (programs/zk_shielded value_pool ix.rs
 * vjs and check_row), checked off-chain on what the chain holds now, BEFORE the flow's first transaction. A refusal
 * costs nothing and carries a reason the client can act on; a flow that passes can still lose only to an external
 * event (a network halt or congestion past its window). Pure: the caller reads the accounts.
 */
import type { Statement } from '../vjs';
import { readU64le } from '../felt';

export const TREE_POSITIONS = 1n << 22n;
export const EXIT_GRID = 100_000n;
export const V40 = 1n << 40n;
export const Q_CAP = 1024n;
const P = { ASSET: 0, F: 1, CNOTE: 2, VMIN: 3, VEXIT: 4, DDEP: 8, DEXIT: 9, K: 10, E: 11, W: 12, LOUT: 13, LFEE: 14, CLAIMS: 20 } as const;

/** what a client may act on: re-prove on a newer checkpoint, wait, or stop */
export type PrecheckReason =
  | 'era' | 'pinned' | 'v-out' | 'same-nullifier' | 'tree' | 'row' | 'window' | 'root' | 'bound' | 'claims-off'
  | 'turnstile' | 'limit-out' | 'limit-fee' | 'spent' | 'queue-full' | 'headroom' | 'recipient';

export interface PrecheckChain {
  /** the config account bytes of the era */
  config: Uint8Array;
  /** the checkpoint table bytes */
  cptable: Uint8Array;
  /** the tree state of the statement's tree g (null when it does not exist) */
  tree: Uint8Array | null;
  /** the commitment queue bytes */
  queue: Uint8Array;
  /** the current slot */
  slot: bigint;
  /** true when this nullifier is already in the pool's nullifier set, the open epoch included (read from the chain) */
  spent: (nf: Uint8Array) => boolean;
  /**
   * audit 2026-12-04 (R-2): the public recipient of a payment with v_out > 0 as the chain holds it now. The relayer
   * service always passes it for such a payment (and refuses one it cannot read); a pure caller without it skips the check.
   */
  recipient?: RecipientView;
}

/**
 * Audit 2026-12-04 (R-2): the runtime's reserved account keys (agave ReservedAccountKeys: the builtin programs, the
 * sysvars, the native loader and the sysvar owner). A message never write-locks one, so a payout to it fails the pool
 * transaction at the end of vp_vjs, after the whole flow was paid for. Text ids, as in chain/cuLimits.ts.
 */
export const RESERVED_KEYS: ReadonlySet<string> = new Set([
  'AddressLookupTab1e1111111111111111111111111', 'BPFLoader1111111111111111111111111111111111', 'BPFLoader2111111111111111111111111111111111',
  'BPFLoaderUpgradeab1e11111111111111111111111', 'ComputeBudget111111111111111111111111111111', 'Config1111111111111111111111111111111111111',
  'Ed25519SigVerify111111111111111111111111111', 'Feature111111111111111111111111111111111111', 'LoaderV411111111111111111111111111111111111',
  'KeccakSecp256k11111111111111111111111111111', 'Secp256r1SigVerify1111111111111111111111111', 'StakeConfig11111111111111111111111111111111',
  'Stake11111111111111111111111111111111111111', '11111111111111111111111111111111', 'Vote111111111111111111111111111111111111111',
  'ZkE1Gama1Proof11111111111111111111111111111', 'ZkTokenProof1111111111111111111111111111111',
  'SysvarC1ock11111111111111111111111111111111', 'SysvarEpochRewards1111111111111111111111111', 'SysvarEpochSchedu1e111111111111111111111111',
  'SysvarFees111111111111111111111111111111111', 'Sysvar1nstructions1111111111111111111111111', 'SysvarLastRestartS1ot1111111111111111111111',
  'SysvarRecentB1ockHashes11111111111111111111', 'SysvarRent111111111111111111111111111111111', 'SysvarRewards111111111111111111111111111111',
  'SysvarS1otHashes111111111111111111111111111', 'SysvarS1otHistory11111111111111111111111111', 'SysvarStakeHistory1111111111111111111111111',
  'NativeLoader1111111111111111111111111111111', 'Sysvar1111111111111111111111111111111111111',
]);
const SYSVAR_OWNER = 'Sysvar1111111111111111111111111111111111111';
const NATIVE_LOADER = 'NativeLoader1111111111111111111111111111111';
/** the rent-exempt minimum of an account of `len` data bytes: (128 + len) x 3,480 lamports per byte-year x 2 years */
export const rentExempt = (len: number): bigint => BigInt(128 + len) * 6_960n;

export interface RecipientView {
  /** the recipient key, base58 */
  key: string;
  /** its account now, or null when there is none */
  account: { owner: string; executable: boolean; lamports: bigint; dataLen: number } | null;
  /** the accounts of the pool transaction vp_vjs refuses as recipient (value_pool/ix.rs step 6), base58 */
  poolKeys: readonly string[];
  /** the pool program id, base58 */
  program: string;
}

/**
 * Audit 2026-12-04 (R-2): true when the pool transaction would fail on this recipient. vp_vjs step 6 refuses an
 * account the program owns and every pool account it names (VpError::Recipient); the runtime then refuses a credit to
 * an account the message cannot write-lock (a reserved key, the invoked program), to an executable account, and a
 * credit that leaves an account below its rent-exempt minimum (a new account under it, or an old rent-paying one).
 */
export function recipientRefused(r: RecipientView, vOut: bigint): boolean {
  if (r.key === r.program || r.poolKeys.includes(r.key) || RESERVED_KEYS.has(r.key)) return true;
  const a = r.account;
  if (!a) return vOut < rentExempt(0);
  if (a.owner === r.program || a.executable || a.owner === SYSVAR_OWNER || a.owner === NATIVE_LOADER) return true;
  const min = rentExempt(a.dataLen);
  return a.lamports < min && a.lamports + vOut < min;
}

interface Row { tree: bigint; count: bigint; slot: bigint; ts: bigint; number: bigint; root: Uint8Array }

export function readRow(k: Uint8Array, r: bigint): Row | null {
  const rows = readU64le(k, 16);
  if (r >= rows) return null;
  const o = 32 + 64 * Number(r);
  const dv = new DataView(k.buffer, k.byteOffset, k.byteLength);
  const row = { tree: BigInt(dv.getUint32(o, true)), count: BigInt(dv.getUint32(o + 4, true)), slot: readU64le(k, o + 8), ts: dv.getBigInt64(o + 16, true), number: readU64le(k, o + 24), root: k.slice(o + 32, o + 64) };
  return row.number === 0n ? null : row;
}
function rowOfNumber(k: Uint8Array, n: bigint): Row | null {
  if (n === 0n) return null;
  const r = readRow(k, (n - 1n) % readU64le(k, 16));
  return r && r.number === n ? r : null;
}
/** SD 7.2 Bound(e, Delta) then B(g, e, Delta): the Rust `bound` of ix.rs, line for line */
export function bound(k: Uint8Array, e: Row, kParam: bigint, deltaS: bigint, g: bigint, countG: bigint): bigint {
  const pe = e.tree * TREE_POSITIONS + e.count;
  const limit = e.ts - deltaS;
  let pc = 0n;
  for (let n = e.number; n > 0n;) {
    const r = rowOfNumber(k, n);
    if (!r) break;
    if (r.ts <= limit) { pc = r.tree * TREE_POSITIONS + r.count; break; }
    n -= 1n;
  }
  const sat = (a: bigint, b: bigint) => (a > b ? a - b : 0n);
  const b = sat(pe, kParam) < pc ? sat(pe, kParam) : pc;
  const c = sat(b, g * TREE_POSITIONS);
  return c < countG ? c : countG;
}
const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const u128 = (b: Uint8Array, o: number) => readU64le(b, o) + (readU64le(b, o + 8) << 64n);

/** the row index the statement's t_lo names (the relayer's rowOf), or null */
/** WP10c: the ring row of t_lo: from the replica's checkpoints when it knows it, else from the chain's table */
export function rowOfTable(known: readonly { slot: bigint; number: bigint }[], cptable: Uint8Array, tLo: bigint): bigint {
  const rows = readU64le(cptable, 16);
  const cp = known.find((k) => k.slot === tLo);
  if (cp) return (cp.number - 1n) % rows;
  const r = rowIndexOf(cptable, tLo);
  if (r === null) throw new Error('t_lo names no checkpoint the relayer knows');
  return r;
}

export function rowIndexOf(cptable: Uint8Array, tLo: bigint): bigint | null {
  const rows = readU64le(cptable, 16);
  for (let r = 0n; r < rows; r++) {
    const row = readRow(cptable, r);
    if (row && row.slot === tLo) return r;
  }
  return null;
}

/**
 * The vp_vjs preconditions on the chain as it is now, plus a headroom: the flow must land before t_hi, so t_hi must be
 * at least `headroomSlots` ahead (the measured p99 flow duration plus a margin, not a guess).
 */
export function precheck(st: Statement, c: PrecheckChain, headroomSlots: bigint): PrecheckReason | null {
  const cfg = c.config;
  const p = (i: number) => readU64le(cfg, 48 + 8 * i);
  if (readU64le(cfg, 8) !== st.era) return 'era';
  if (st.vMin !== p(P.VMIN) || st.fee !== p(P.F) || st.cNote !== p(P.CNOTE) || st.a !== p(P.ASSET)) return 'pinned';
  if (st.vOut > 0n && (st.vOut >= V40 || st.vOut < p(P.VEXIT) || st.vOut % EXIT_GRID !== 0n)) return 'v-out';
  if (st.vOut > 0n && c.recipient && recipientRefused(c.recipient, st.vOut)) return 'recipient';
  if (eq(st.nf1, st.nf2)) return 'same-nullifier';
  const curTree = readU64le(cfg, 664);
  if (st.g > curTree || !c.tree || readU64le(c.tree, 16) !== st.g) return 'tree';
  const ri = rowIndexOf(c.cptable, st.tLo);
  const e = ri === null ? null : readRow(c.cptable, ri);
  if (!e) return 'row';
  if (st.tHi !== e.slot + p(P.W) || c.slot < e.slot || c.slot > e.slot + p(P.W)) return 'window';
  if (c.slot + headroomSlots > st.tHi) return 'headroom';
  if (st.g > e.tree) return 'root';
  let root: Uint8Array; let countG: bigint;
  if (st.g === e.tree) { root = e.root; countG = e.count; } else {
    if (readU64le(c.tree, 1088) !== 1n) return 'root';
    root = c.tree.slice(1104, 1136); countG = readU64le(c.tree, 1096);
  }
  if (!eq(st.root, root)) return 'root';
  const pkZero = st.pk.every((b) => b === 0);
  if (st.bDep !== bound(c.cptable, e, p(P.K), p(P.DDEP), st.g, countG)) return 'bound';
  const bExit = st.vOut > 0n || !pkZero ? bound(c.cptable, e, p(P.K), p(P.DEXIT), st.g, countG) : countG;
  if (st.bExit !== bExit) return 'bound';
  if (!pkZero && p(P.CLAIMS) !== 1n) return 'claims-off';
  if (u128(cfg, 624) + st.vOut + st.fee > u128(cfg, 608)) return 'turnstile';
  const epoch = c.slot / p(P.E);
  const same = epoch === readU64le(cfg, 640);
  if ((same ? readU64le(cfg, 648) : 0n) + st.vOut > p(P.LOUT)) return 'limit-out';
  if ((same ? readU64le(cfg, 656) : 0n) + st.fee > p(P.LFEE)) return 'limit-fee';
  if (c.spent(st.nf1) || c.spent(st.nf2)) return 'spent';
  if (readU64le(c.queue, 24) - readU64le(c.queue, 16) + 2n > Q_CAP) return 'queue-full';
  return null;
}
