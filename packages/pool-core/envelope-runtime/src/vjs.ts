/**
 * The VJS builder (SPEC-DELTA 4.2, 4.3, 5.1, 8, 9) with the retry rules R1 to
 * R4 of the last design pass:
 *  R1 a dummy input's secrets are drawn once per real slot-1 note and reused in
 *     every attempt of every VJS that spends that note in slot 1, until spent;
 *  R2 recoverable mode: the attempt index i is a per-note counter over every
 *     attempt that spends the same real slot-1 note, written before each
 *     handoff, never restarted (u8: a 256th attempt is refused);
 *  R3 both live in the vault and survive a restart between attempts;
 *  R4 the residual of a sent-and-failed pool transaction is stated (residualR4).
 * Every attempt draws fresh records and fresh secrets for every output the
 * payer owns; a VJS never carries two outputs the payer does not own.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { concat, feltsToBytes, readU64le, u32le, u64le, utf8, toHex, fromHex, bytesToFelts } from '../../src/felt';
import type { NoteHashes, V2Wasm } from './hashes';
import { changeSecrets } from './keys';
import { freshNoteSecrets, sliceRequest, ZERO32, ZERO64, type OwnNote, type RequestCode } from './notes';
import { buildRecord, type RecordSpec } from './records';
import { buildStaticRecord, type StaticAddress } from './staticAddr';
import { randomFelts, type Csprng } from '../../src/rng';
import type { Vault } from './vault';
import {
  EXIT_GRID, MAX_ATTEMPTS_PER_REQUEST, MAX_ATTEMPT_INDEX, PUBLIC_FELTS, REDEEM_ATTEMPTS, TREE_DEPTH, V_OUT_LIMIT, WITNESS_BYTES,
  type PoolParams,
} from './constants';

export type Payee =
  | { kind: 'request'; request: RequestCode; requestId: string; amount: bigint }
  | { kind: 'exit'; recipient: Uint8Array; amount: bigint }
  | { kind: 'merge' }
  | { kind: 'envelope'; o: Uint8Array; psi: Uint8Array; r: Uint8Array; amount: bigint }
  /** an address-bound claim note for pk_B (okind 1): o = S_260(pk_B || o_ref || t_exp), the payer keeps beta_ref for the refund */
  /** linkKey: the one-time key a bearer link carries (WP10e point 63); pkB is its public key */
  | { kind: 'claim'; pkB: Uint8Array; linkKey?: Uint8Array; tExp: bigint; betaRef: Uint8Array; psi: Uint8Array; r: Uint8Array; amount: bigint; seed?: Uint8Array }
  /** a static X-Wing address (advanced): okind 0 to o_d, psi and r fresh per attempt, the opening in an X-Wing record */
  | { kind: 'static'; address: StaticAddress; amount: bigint };

export interface VjsPlan {
  id: string;
  inputs: [OwnNote, OwnNote | null];
  payee: Payee;
  /** value of the payee's note (0 for an exit) */
  payeeNote: bigint;
  vOut: bigint;
  change: bigint;
  /** abandoned to the vault through delta (change below V_min) */
  delta: bigint;
  fee: bigint;
}

export class PlanError extends Error {
  constructor(readonly code: string, msg: string) {
    super(msg);
    this.name = 'PlanError';
  }
}

export function exitAmountOk(v: bigint, p: PoolParams): boolean {
  return v >= p.V_exit && v < V_OUT_LIMIT && v % EXIT_GRID === 0n;
}

/** two entries of one note: the same commitment, or the same leaf of one tree */
export function sameNote(a: OwnNote, b: OwnNote): boolean {
  if (a.cm && b.cm && toHex(a.cm) === toHex(b.cm)) return true;
  return a.idx !== undefined && a.idx === b.idx && a.g === b.g && a.era === b.era;
}

/**
 * Choose inputs for a payment (SD 9 "Change below V_min"): try, before
 * anything else, inputs that give a change of 0 or at least V_min; otherwise
 * the smallest abandoned change. Two inputs always come from one tree.
 */
export function planVjs(notes: OwnNote[], payee: Payee, p: PoolParams, id: string, primaryId?: string): VjsPlan {
  const ready = notes.filter((n) => n.state === 'ready' && n.v > 0n);
  let payeeNote = 0n;
  let vOut = 0n;
  if (payee.kind === 'exit') {
    if (!exitAmountOk(payee.amount, p)) throw new PlanError('exit-grid', 'an exit is exact, on the 0.0001 SOL grid and at least V_exit');
    if (payee.recipient.length !== 32) throw new PlanError('recipient', 'recipient: 32 bytes');
    vOut = payee.amount;
  } else if (payee.kind === 'request' || payee.kind === 'envelope' || payee.kind === 'claim' || payee.kind === 'static') {
    if (payee.amount < p.V_min || payee.amount > p.C_note) throw new PlanError('note-range', 'a created note is at least V_min and at most C_note');
    payeeNote = payee.amount;
  }
  const need = payeeNote + vOut + p.F;
  type Cand = { ins: [OwnNote, OwnNote | null]; sum: bigint };
  const cands: Cand[] = [];
  for (const a of ready) if (primaryId === undefined || a.id === primaryId) cands.push({ ins: [a, null], sum: a.v });
  for (let i = 0; i < ready.length; i++)
    for (let j = i + 1; j < ready.length; j++) {
      if (ready[i].g !== ready[j].g || ready[i].era !== ready[j].era) continue; // never two trees in one VJS
      if (sameNote(ready[i], ready[j])) continue; // dupnote 2026-10-16: never one note twice (nf_1 = nf_2, always refused)
      if (primaryId !== undefined && ready[i].id !== primaryId && ready[j].id !== primaryId) continue;
      const first = primaryId === undefined ? ready[i].v >= ready[j].v : ready[i].id === primaryId;
      const [x, y] = first ? [ready[i], ready[j]] : [ready[j], ready[i]];
      cands.push({ ins: [x, y], sum: x.v + y.v });
    }
  const feasible = cands.filter((c) => c.sum >= need);
  if (!feasible.length) throw new PlanError('insufficient', 'not enough ready value in one tree');
  const score = (c: Cand) => {
    const ch = c.sum - need;
    const clean = ch === 0n || ch >= p.V_min;
    if (payee.kind === 'merge' && ch > p.C_note) return null;
    return { clean, ch, inputs: c.ins[1] ? 2 : 1 };
  };
  let best: { c: Cand; s: NonNullable<ReturnType<typeof score>> } | null = null;
  for (const c of feasible) {
    const s = score(c);
    if (!s) continue;
    if (s.ch > p.C_note) continue;
    if (!best) best = { c, s };
    else if (s.clean !== best.s.clean) { if (s.clean) best = { c, s }; }
    else if (!s.clean && s.ch < best.s.ch) best = { c, s };
    else if (s.clean && (s.ch < best.s.ch || (s.ch === best.s.ch && s.inputs < best.s.inputs))) best = { c, s };
  }
  if (!best) throw new PlanError('insufficient', 'no input set fits');
  const ch = best.c.sum - need;
  const clean = ch === 0n || ch >= p.V_min;
  return {
    id,
    inputs: best.c.ins,
    payee,
    payeeNote,
    vOut,
    change: clean ? ch : 0n,
    delta: clean ? 0n : ch,
    fee: p.F,
  };
}

/** PK as the circuit takes it (5 felts, 40 bytes): a 32-byte Ed25519 key in 4 limbs of 7 bytes and one of 4, little-endian (WP8 claim_sig). */
export function pkLimbs(pk: Uint8Array): Uint8Array {
  if (pk.length !== 32) throw new Error('pk: 32 bytes');
  const out = new Uint8Array(40);
  for (let i = 0; i < 5; i++) out.set(pk.subarray(7 * i, 7 * i + (i < 4 ? 7 : 4)), 8 * i);
  return out;
}

/** The 32-byte key back from its 5 limbs; null when a limb is out of range (WP8 claim_sig refuses it). */
export function pkFromLimbs(l: Uint8Array): Uint8Array | null {
  if (l.length !== 40) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 5; i++) {
    const n = i < 4 ? 7 : 4;
    if (l.subarray(8 * i + n, 8 * i + 8).some((b) => b !== 0)) return null;
    out.set(l.subarray(8 * i, 8 * i + n), 7 * i);
  }
  return out;
}

/* ---------------- witness and statement encoding (v2/wasm/src/codec.rs) ---------------- */

interface WInput {
  v: bigint; kind: bigint; okind: bigint; rb: bigint; d: bigint;
  beta: Uint8Array; pk: Uint8Array; oRef: Uint8Array; tExp: bigint;
  rho: Uint8Array; psi: Uint8Array; r: Uint8Array; s: Uint8Array; idx: number; siblings: Uint8Array[];
}
interface WOutput { v: bigint; okind: bigint; o: Uint8Array; psi: Uint8Array; r: Uint8Array }

export function encodeWitness(sk: Uint8Array, ins: [WInput, WInput], outs: [WOutput, WOutput], delta: bigint): Uint8Array {
  const parts: Uint8Array[] = [sk];
  for (const i of ins) {
    parts.push(u64le(i.v), u64le(i.kind), u64le(i.okind), u64le(i.rb), u64le(i.d), i.beta, i.pk, i.oRef, u64le(i.tExp), i.rho, i.psi, i.r, i.s, u64le(BigInt(i.idx)));
    if (i.siblings.length !== TREE_DEPTH) throw new Error('siblings depth');
    parts.push(...i.siblings);
  }
  for (const o of outs) parts.push(u64le(o.v), u64le(o.okind), o.o, o.psi, o.r);
  parts.push(u64le(delta));
  const w = concat(...parts);
  if (w.length !== WITNESS_BYTES) throw new Error(`witness ${w.length} bytes, expected ${WITNESS_BYTES}`);
  return w;
}

export interface Statement {
  root: Uint8Array; nf1: Uint8Array; nf2: Uint8Array; cm1: Uint8Array; cm2: Uint8Array;
  a: bigint; vOut: bigint; fee: bigint; cNote: bigint; bDep: bigint; bExit: bigint; tLo: bigint; tHi: bigint;
  pk: Uint8Array; ext: Uint8Array; vMin: bigint; g: bigint; era: bigint;
}

export function encodeStatement(s: Statement): Uint8Array {
  const b = concat(
    s.root, s.nf1, s.nf2, s.cm1, s.cm2,
    u64le(s.a), u64le(s.vOut), u64le(s.fee), u64le(s.cNote), u64le(s.bDep), u64le(s.bExit), u64le(s.tLo), u64le(s.tHi),
    s.pk, s.ext, u64le(s.vMin), u64le(s.g), u64le(s.era),
  );
  if (b.length !== 8 * PUBLIC_FELTS) throw new Error('statement: 40 felts');
  return b;
}

export function decodeStatement(b: Uint8Array): Statement {
  if (b.length !== 8 * PUBLIC_FELTS) throw new Error('statement: 40 felts');
  const d = (i: number) => b.slice(8 * i, 8 * i + 32);
  const n = (i: number) => readU64le(b, 8 * i);
  return {
    root: d(0), nf1: d(4), nf2: d(8), cm1: d(12), cm2: d(16),
    a: n(20), vOut: n(21), fee: n(22), cNote: n(23), bDep: n(24), bExit: n(25), tLo: n(26), tHi: n(27),
    pk: b.slice(8 * 28, 8 * 33), ext: d(33), vMin: n(37), g: n(38), era: n(39),
  };
}

/**
 * ext (SD 5.1): the leading 252 bits of SHA-256("P01/v2/vjs-ext" || pool (32) ||
 * recipient (32, zero when v_out = 0) || SHA-256(record_1) || SHA-256(record_2)
 * || u64le(era) || u32le(g)) as 4 limbs of 63 bits; limb k holds bits
 * [63k, 63k + 63) of the digest read big-endian (limb 0 the most significant).
 */
export function computeExt(pool: Uint8Array, recipient: Uint8Array, rec1: Uint8Array, rec2: Uint8Array, era: bigint, g: bigint): Uint8Array {
  const h = sha256(concat(utf8('P01/v2/vjs-ext'), pool, recipient, sha256(rec1), sha256(rec2), u64le(era), u32le(Number(g))));
  let x = BigInt('0x' + toHex(h)) >> 4n;
  const limbs: bigint[] = [0n, 0n, 0n, 0n];
  for (let k = 3; k >= 0; k--) {
    limbs[k] = x & ((1n << 63n) - 1n);
    x >>= 63n;
  }
  return feltsToBytes(limbs);
}

/* ---------------- slot-1 state (R1, R2, R3) ---------------- */

export interface Slot1State {
  noteId: string;
  /** the dummy input's secrets, drawn once (R1) */
  dummy: { beta: string; rho: string; psi: string; r: string } | null;
  /** attempts handed off so far for this slot-1 note (R2) */
  attempts: number;
}

const slot1Key = (noteId: string) => `slot1:${noteId}`;

export async function loadSlot1(vault: Vault, noteId: string): Promise<Slot1State | null> {
  const e = vault.get(slot1Key(noteId));
  if (!e) return null;
  return JSON.parse(e.data.state) as Slot1State;
}

export interface RootContext {
  /** checkpoint root the VJS names, and the input witnesses against it */
  root: Uint8Array;
  siblings: (idx: number) => Uint8Array[];
  tLo: bigint; tHi: bigint; bDep: bigint; bExit: bigint;
  g: bigint; era: bigint;
}

export interface BuilderContext {
  w: V2Wasm;
  h: NoteHashes;
  rng: Csprng;
  vault: Vault;
  sk: Uint8Array;
  nk: Uint8Array;
  self: Uint8Array;
  mode: 'everlasting' | 'recoverable';
  params: PoolParams;
  /** pool account (32 bytes), deployment = zk_shielded id (32), submitter (32) */
  pool: Uint8Array;
  deployment: Uint8Array;
  submitter: Uint8Array;
  /** a test hook only: mutate builder behaviour for positive controls */
  faults?: { redrawDummyEachAttempt?: boolean; restartCounterPerVjs?: boolean };
  /**
   * WP10d point 60 (b): a one-time Ed25519 key (32 bytes) named as PK when no input is claimed, so that every VJS
   * carries a PK and its signature like a claim redemption does (same instructions, fees and deltas on chain). The
   * circuit leaves PK free when no input is a claim (template claim_or_take_back); the program then checks the
   * signature (claim_sig). Only when the pool's claims switch is on.
   */
  padPk?: Uint8Array;
}

/** An attempt: everything the proof and the submission need; not yet written to backup. */
export interface Attempt {
  planId: string;
  /** per-note attempt index (R2) */
  i: number;
  /** per-request attempt index k (0..2) */
  k: number;
  witness: Uint8Array;
  statement: Statement;
  records: [Uint8Array, Uint8Array];
  recipient: Uint8Array;
  /** owned outputs created by this attempt (written pending at the handoff) */
  owned: { j: number; v: bigint; beta: Uint8Array; psi: Uint8Array; r: Uint8Array; d: bigint }[];
  slot1: Slot1State;
  slot1Fresh: boolean;
}

function zeroSiblings(h: NoteHashes): Uint8Array[] {
  return h.zeros().slice(0, TREE_DEPTH);
}

/** Request attempt counter, per request (k in 0..2). */
export function requestAttempts(vault: Vault, requestId: string): number {
  const e = vault.get(`reqk:${requestId}`);
  return e ? Number(e.data.k) : 0;
}

export async function buildAttempt(ctx: BuilderContext, plan: VjsPlan, rc: RootContext): Promise<Attempt> {
  const { h, rng, params: p } = ctx;
  const [in1, in2] = plan.inputs;
  if (!in1 || in1.v === 0n) throw new PlanError('slot1', 'slot 1 holds a real input');
  for (const n of plan.inputs) if (n && (n.g !== rc.g || n.era !== rc.era)) throw new PlanError('tree', 'inputs must sit in the tree the VJS names');

  // R1 and R3: the slot-1 state lives in the vault
  let s1 = await loadSlot1(ctx.vault, in1.id);
  const slot1Fresh = !s1;
  if (!s1) s1 = { noteId: in1.id, dummy: null, attempts: 0 };
  if (!in2 && (!s1.dummy || ctx.faults?.redrawDummyEachAttempt)) {
    const f = freshNoteSecrets(rng);
    s1 = { ...s1, dummy: { beta: toHex(f.beta), rho: toHex(feltsToBytes(randomFelts(rng, 4))), psi: toHex(f.psi), r: toHex(f.r) } };
  }
  const i = ctx.faults?.restartCounterPerVjs ? 0 : s1.attempts;
  if (i > MAX_ATTEMPT_INDEX) throw new PlanError('attempts', 'a 256th attempt on one note is refused');

  // request attempt index k
  let k = 0;
  if (plan.payee.kind === 'request') {
    k = requestAttempts(ctx.vault, plan.payee.requestId);
    if (k >= MAX_ATTEMPTS_PER_REQUEST) throw new PlanError('fresh-request', 'three attempts on this request: ask the payee for a fresh request');
  }

  const realInput = (n: OwnNote): WInput => {
    if (n.idx === undefined) throw new PlanError('unflushed', 'note not in a tree yet');
    if (n.okind === 2) {
      if (!n.env) throw new PlanError('envelope', 'an envelope input needs its terms');
      const t1 = toHex(h.owner(ctx.nk, n.d, n.beta));
      const rb = t1 === toHex(n.env.oM) ? 1n : t1 === toHex(n.env.oS) ? 0n : -1n;
      if (rb < 0n) throw new PlanError('envelope', 'this wallet is neither the subscriber nor the service of this envelope');
      return {
        v: n.v, kind: BigInt(n.kind), okind: 2n, rb, d: n.d, beta: n.beta,
        pk: concat(n.env.oS, new Uint8Array(8)), oRef: n.env.oM, tExp: n.env.tDue, rho: n.rho, psi: n.psi, r: n.r, s: n.s,
        idx: n.idx, siblings: rc.siblings(n.idx),
      };
    }
    if (n.okind === 1) {
      if (!n.claim) throw new PlanError('claim', 'a claim note input needs its terms');
      // the payer holds o_ref's preimage (refund, rb 1); anyone else spends it as the payee (claim, rb 0: PK's signature)
      const rb = toHex(h.owner(ctx.nk, n.d, n.beta)) === toHex(n.claim.oRef) ? 1n : 0n;
      return {
        v: n.v, kind: BigInt(n.kind), okind: 1n, rb, d: n.d, beta: n.beta, pk: pkLimbs(n.claim.pkB), oRef: n.claim.oRef, tExp: n.claim.tExp,
        rho: n.rho, psi: n.psi, r: n.r, s: n.s, idx: n.idx, siblings: rc.siblings(n.idx),
      };
    }
    return {
      v: n.v, kind: BigInt(n.kind), okind: BigInt(n.okind), rb: 0n, d: n.d, beta: n.beta,
      pk: new Uint8Array(40), oRef: ZERO32, tExp: 0n, rho: n.rho, psi: n.psi, r: n.r, s: n.s,
      idx: n.idx, siblings: rc.siblings(n.idx),
    };
  };
  const dummyInput = (): WInput => {
    const dm = s1!.dummy!;
    const r = fromHex(dm.r);
    return {
      v: 0n, kind: 0n, okind: 0n, rb: 0n, d: 0n, beta: fromHex(dm.beta), pk: new Uint8Array(40), oRef: ZERO32, tExp: 0n,
      rho: fromHex(dm.rho), psi: fromHex(dm.psi), r, s: r, idx: 0, siblings: zeroSiblings(h),
    };
  };
  const ins: [WInput, WInput] = [realInput(in1), in2 ? realInput(in2) : dummyInput()];
  // restore-attempts 2026-10-16: a link redemption (slot 1 the link's note, spent as its payee) is found from the
  // holder's words at the first REDEEM_ATTEMPTS indices only (wallet/scan.ts); a later one would be lost to a restore
  if (ctx.mode === 'recoverable' && ins[0].okind === 1n && ins[0].rb === 0n && i >= REDEEM_ATTEMPTS) {
    throw new PlanError('attempts', `this link was tried ${REDEEM_ATTEMPTS} times from this wallet: claim it from another wallet, or its payer takes it back once it expires`);
  }

  // outputs: j = 0 the payee (or own change for a merge), j = 1 own change or own zero dummy
  const owned: Attempt['owned'] = [];
  const ownedOutput = (j: number, v: bigint, nf1: Uint8Array | null): WOutput => {
    let sec: { beta: Uint8Array; psi: Uint8Array; r: Uint8Array };
    if (ctx.mode === 'recoverable') {
      if (!nf1) throw new Error('recoverable change needs nf_1');
      sec = changeSecrets(ctx.self, nf1, j, i);
    } else sec = freshNoteSecrets(rng);
    owned.push({ j, v, d: 0n, ...sec });
    return { v, okind: 0n, o: h.owner(ctx.nk, 0n, sec.beta), psi: sec.psi, r: sec.r };
  };

  // nf_1 is fixed by input 1 (computed natively, equal to what derive_public returns)
  const nf1 = in1.okind === 0
    ? h.nullifier(ctx.nk, ins[0].beta, ins[0].rho, ins[0].psi, BigInt(ins[0].idx), rc.g, rc.era)
    : h.nullifierOfLeaf(in1.cm!, ins[0].rho, ins[0].psi, BigInt(ins[0].idx), rc.g, rc.era);

  let out0: WOutput;
  let rec0Spec: RecordSpec;
  let notOwned = 0;
  switch (plan.payee.kind) {
    case 'request': {
      const q = sliceRequest(plan.payee.request.S);
      out0 = { v: plan.payeeNote, okind: 0n, o: plan.payee.request.o, psi: q.psi.slice(), r: q.r.slice() };
      // decision 79: the amount travels for every request, fixed amounts too, so the payee's words alone reopen the note
      rec0Spec = { kind: 'request', S: plan.payee.request.S, nf1, j: 0, i: k, openAmount: plan.payeeNote };
      notOwned += 1;
      break;
    }
    case 'envelope': {
      out0 = { v: plan.payeeNote, okind: 2n, o: plan.payee.o, psi: plan.payee.psi, r: plan.payee.r };
      rec0Spec = ctx.mode === 'recoverable' ? { kind: 'self-recoverable', self: ctx.self, nf1, j: 0, i } : { kind: 'self-everlasting' };
      break;
    }
    case 'claim': {
      const oRef = h.owner(ctx.nk, 0n, plan.payee.betaRef);
      out0 = { v: plan.payeeNote, okind: 1n, o: h.claimOwner(pkLimbs(plan.payee.pkB), oRef, plan.payee.tExp), psi: plan.payee.psi, r: plan.payee.r };
      // the opening travels off chain (the link). Recoverable mode (restore-record 2026-10-15): the record carries the
      // seed of the link's secrets, its value and expiry under the payer's claim pad, so the words find it again; it reads
      // as a filler to anyone else. Otherwise a filler (the vault's backup medium keeps the take-back)
      rec0Spec = ctx.mode === 'recoverable' && plan.payee.seed
        ? { kind: 'claim-recoverable', self: ctx.self, nf1, i, seed: plan.payee.seed, v: plan.payeeNote, tExp: plan.payee.tExp }
        : { kind: 'filler' };
      notOwned += 1;
      break;
    }
    case 'static': {
      const s = freshNoteSecrets(rng); // drawn again at every attempt (4.3)
      out0 = { v: plan.payeeNote, okind: 0n, o: plan.payee.address.o, psi: s.psi, r: s.r };
      rec0Spec = { kind: 'filler' }; // replaced by the X-Wing record once cm_1 is known
      notOwned += 1;
      break;
    }
    case 'exit':
      out0 = ownedOutput(0, 0n, nf1);
      rec0Spec = { kind: 'filler' };
      break;
    case 'merge':
      out0 = ownedOutput(0, plan.change, nf1);
      rec0Spec = ctx.mode === 'recoverable' ? { kind: 'self-recoverable', self: ctx.self, nf1, j: 0, i, v: plan.change } : { kind: 'self-everlasting' };
      break;
  }
  const changeV = plan.payee.kind === 'merge' ? 0n : plan.change;
  const out1 = ownedOutput(1, changeV, nf1);
  const rec1Spec: RecordSpec = changeV === 0n
    ? { kind: 'filler' }
    : ctx.mode === 'recoverable' ? { kind: 'self-recoverable', self: ctx.self, nf1, j: 1, i, v: changeV } : { kind: 'self-everlasting' };
  if (notOwned > 1) throw new PlanError('two-foreign', 'never two outputs the payer does not own in one VJS');

  const witness = encodeWitness(ctx.sk, ins, [out0, out1], plan.delta);
  const recipient = plan.payee.kind === 'exit' ? plan.payee.recipient : ZERO32;
  const base: Statement = {
    root: rc.root, nf1: ZERO32, nf2: ZERO32, cm1: ZERO32, cm2: ZERO32,
    a: p.a, vOut: plan.vOut, fee: p.F, cNote: p.C_note, bDep: rc.bDep, bExit: rc.bExit, tLo: rc.tLo, tHi: rc.tHi,
    // PK: pk_B when an input is claimed (rb 0), else the one-time pad key when claims are on (WP10d), else zero (SD 5.1 inputs 28 to 32)
    pk: ins.find((x) => x.okind === 1n && x.rb === 0n)?.pk ?? (ctx.padPk ? pkLimbs(ctx.padPk) : new Uint8Array(40)), ext: ZERO32, vMin: p.V_min, g: rc.g, era: rc.era,
  };
  const derived = decodeStatement(ctx.w.vjs_derive_public(witness, encodeStatement(base)));
  if (toHex(derived.nf1) !== toHex(nf1)) throw new Error('nf_1 mismatch between the wallet and the circuit');
  derived.root = rc.root; // the checkpoint root the VJS names
  const records: [Uint8Array, Uint8Array] = [buildRecord(rec0Spec, rng), buildRecord(rec1Spec, rng)];
  if (plan.payee.kind === 'static') {
    records[0] = buildStaticRecord(plan.payee.address, { nf1: derived.nf1, j: 0, cm: derived.cm1, pool: ctx.pool, v: plan.payeeNote, psi: out0.psi, r: out0.r }, rng);
  }
  derived.ext = computeExt(ctx.pool, recipient, records[0], records[1], rc.era, rc.g);
  const pub = encodeStatement(derived);
  const check = ctx.w.vjs_check(witness, pub);
  if (check) throw new PlanError('relation', `witness outside the relation: ${check}`);
  return { planId: plan.id, i, k, witness, statement: derived, records, recipient, owned, slot1: s1, slot1Fresh };
}

/**
 * The handoff write (SD 9 backups item 1; R1 to R3): the attempt's owned output
 * secrets (pending, cleared after t_hi), the slot-1 state with the dummy and the
 * counter i + 1, the request attempt k + 1. Throws when no local medium takes
 * the write: the caller must not hand the VJS to the relayer.
 */
export async function writeHandoff(ctx: BuilderContext, plan: VjsPlan, at: Attempt): Promise<void> {
  const tHi = Number(at.statement.tHi);
  const entries: Parameters<Vault['writePending']>[0] = at.owned
    .filter((o) => o.v > 0n)
    .map((o) => ({
      id: `out:${toHex(o.j === 0 ? at.statement.cm1 : at.statement.cm2)}`,
      type: 'note' as const,
      value: o.v.toString(),
      clear: { kind: 'after-slot' as const, slot: tHi },
      data: { cm: toHex(o.j === 0 ? at.statement.cm1 : at.statement.cm2), nf1: toHex(at.statement.nf1), j: String(o.j), i: String(at.i), v: o.v.toString(), d: o.d.toString(), beta: toHex(o.beta), psi: toHex(o.psi), r: toHex(o.r), g: at.statement.g.toString(), era: at.statement.era.toString() },
    }));
  entries.push({
    id: `attempt:${plan.id}:${at.i}`,
    type: 'vjs-attempt',
    value: '0',
    clear: { kind: 'after-slot', slot: tHi },
    data: { nf1: toHex(at.statement.nf1), nf2: toHex(at.statement.nf2), cm1: toHex(at.statement.cm1), cm2: toHex(at.statement.cm2), tHi: String(tHi) },
  });
  if (plan.payee.kind === 'claim') {
    // the payer's refund opening (SD 9 backups: claim-note refund openings included), before the handoff
    const pc = plan.payee;
    entries.push({
      id: `refund:${toHex(at.statement.cm1)}`, type: 'claim-refund', value: pc.amount.toString(), clear: { kind: 'never' },
      data: { cm: toHex(at.statement.cm1), rho: toHex(at.statement.nf1), v: pc.amount.toString(), psi: toHex(pc.psi), r: toHex(pc.r), betaRef: toHex(pc.betaRef), oRef: toHex(ctx.h.owner(ctx.nk, 0n, pc.betaRef)), pkB: toHex(pc.pkB), ...(pc.linkKey ? { linkKey: toHex(pc.linkKey) } : {}), tExp: pc.tExp.toString(), g: at.statement.g.toString(), era: at.statement.era.toString() },
    });
  }
  const nextS1: Slot1State = { ...at.slot1, attempts: at.i + 1 };
  if (at.slot1Fresh || !ctx.vault.get(slot1Key(at.slot1.noteId))) {
    entries.push({ id: slot1Key(at.slot1.noteId), type: 'slot1', value: '0', clear: { kind: 'never' }, data: { state: JSON.stringify(nextS1) } });
  }
  if (plan.payee.kind === 'request' && !ctx.vault.get(`reqk:${plan.payee.requestId}`)) {
    entries.push({ id: `reqk:${plan.payee.requestId}`, type: 'request', value: '0', clear: { kind: 'never' }, data: { k: String(at.k + 1) } });
  }
  await ctx.vault.writePending(entries);
  if (!at.slot1Fresh && ctx.vault.get(slot1Key(at.slot1.noteId))) {
    await ctx.vault.update(slot1Key(at.slot1.noteId), { data: { state: JSON.stringify(nextS1) } });
  }
  if (plan.payee.kind === 'request' && ctx.vault.get(`reqk:${plan.payee.requestId}`) && entries.every((e) => e.id !== `reqk:${plan.payee.kind === 'request' ? plan.payee.requestId : ''}`)) {
    await ctx.vault.update(`reqk:${plan.payee.requestId}`, { data: { k: String(at.k + 1) } });
  }
}

/** R4: the inherent residual of a pool transaction that was sent and failed. */
export const residualR4 =
  'A payment that was sent and failed left its two nullifiers on chain. Whatever later spends this note repeats the first one, so the chain, and the payee of that later payment, can tie the failed attempt (its moment, and for a withdrawal its recipient and amount) to it. If the later spend pairs the note with a different second input, the failed second nullifier never lands, which shows it was a placeholder.';

export function feltBytesFrom(b: Uint8Array): bigint[] {
  return bytesToFelts(b);
}

/** Payload of the verifier buffer: proof || record_1 || record_2 (176,352 bytes in V48). */
export function bufferPayload(proof: Uint8Array, records: [Uint8Array, Uint8Array]): Uint8Array {
  return concat(proof, records[0], records[1]);
}

export const _internals = { ZERO64 };
