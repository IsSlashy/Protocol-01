/**
 * privacy-2026-11 fix 8 (speed lever 2): the compute limit of the relayer's non-pool transactions (chain/cuLimits.ts).
 * One fixed value per kind, derived from its measured base, its failed PDA bump tries and the margin; added by
 * withCuLimit to a transaction that names none, as the runner sends it (legacy or v1, as before). The pool transaction,
 * the verify transactions and every transaction that already names a limit keep theirs. The values hold on the real
 * programs: test/litesvm/cuLimits.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { ComputeBudgetProgram, Keypair, SystemProgram, Transaction, type TransactionInstruction } from '@solana/web3.js';
import {
  BUDGET_PROGRAM_ID, BUMP_TAIL, bumpTriesBound, CU_KINDS, CU_LIMITS, CU_MARGIN, CU_MEASURED_SHAPE, cuLimitFor, cuLimitsAt, ixLike, namedCuLimit, PDA_TRY_CU, signedWithLimit, TRIES,
  SYSTEM_PROGRAM_ID, txKind, withCuLimit,
} from '../src/chain/cuLimits.js';
import {
  chunkBytes, closePerFlow, DEPOSIT_CU, initPerFlowBuffer, PHASE2_PARTS, pdas, RECEIPTS, receiptsOf, VERIFY_CU, verifyFragment, verifyPhase2Part, vpDeposit, vpStageWrite,
  vpVjs, writeChunk,
} from '../src/chain/ix.js';
import { leaseBuffer, OPERATOR_LEASE_MAX_SLOTS, releaseLease, vpExpireReservation, vpReserve } from '../src/chain/operator.js';
import { vpFlush } from '../src/chain/admin.js';
import { STAGE_WRITE_BYTES } from '../src/chain/flow.js';
import { CHUNKS, FRAGMENTS, PAYLOAD_BYTES, RECORD_BYTES } from '../src/constants.js';
import { createChainRunner, LEGACY_MAX_WIRE_BYTES, type RpcLike } from '../src/relayer/runner.js';
import { NfModel } from '../src/chain/nft.js';
import { platformCsprng, randomBytes, randomCanonicalLimbs } from '../src/rng.js';
import type { Submission } from '../src/relayer/submission.js';
import { decodeWire } from './litesvm/shim.js';

const key = () => Keypair.generate().publicKey;
const nf = () => randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b));
const kindOf = (ixs: TransactionInstruction[]) => txKind(ixs.map(ixLike));
const limitOf = (ixs: TransactionInstruction[]) => namedCuLimit(ixs.map(ixLike));
const pa = () => ({ era: 0n, queue: key(), cptable: key(), nfTree: () => key(), currentTree: 0 });
/** true when the instructions name a receipt of a buffer they name (per-flow, or leased at nonce 7 as built below) */
const namesReceipts = (ixs: TransactionInstruction[]) =>
  ixs.some((ix) => {
    const keys = new Set(ix.keys.map((k) => k.pubkey.toBase58()));
    return ix.keys.some((k) => Array.from({ length: RECEIPTS }, (_, f) => f).some((f) => keys.has(pdas.receipt(k.pubkey, f).toBase58()) || keys.has(pdas.leasedReceipt(k.pubkey, 7n, f).toBase58())));
  });
/** P(NB(k, 1/2) + 2 NB(j, 1/2) > t) in exact rationals (bigint numerator over 2^bits), the bound bumpTriesBound computes in floats */
function exactBound(k: number, j: number): number {
  const N = 128;
  const conv = (a: bigint[], b: bigint[]) => {
    const c: bigint[] = Array(N).fill(0n);
    for (let x = 0; x < N; x++) if (a[x]) for (let y = 0; x + y < N; y++) c[x + y] += a[x] * b[y];
    return c;
  };
  // the geometric law over 2^N: P(x) = 2^-(x+1)
  const geo = Array.from({ length: N }, (_, x) => 1n << BigInt(N - x - 1));
  let once: bigint[] = [1n, ...Array(N - 1).fill(0n)];
  let sc = 0;
  for (let i = 0; i < k; i++) { once = conv(once, geo); sc += N; }
  let again: bigint[] = [1n, ...Array(N - 1).fill(0n)];
  let sa = 0;
  for (let i = 0; i < j; i++) { again = conv(again, geo); sa += N; }
  const doubled: bigint[] = Array(N).fill(0n);
  for (let x = 0; 2 * x < N; x++) doubled[2 * x] = again[x];
  const d = conv(once, doubled);
  const scale = 1n << BigInt(sc + sa);
  // P(X > t) <= 2^-30 <=> 2^30 * (scale - sum_{x <= t} d[x]) <= scale (the mass past N is under 2^-100 here)
  let below = 0n;
  for (let t = 0; t < N; t++) {
    below += d[t];
    if ((scale - below) << 30n <= scale) return t;
  }
  return N;
}

/** every kind of the table, built as the relayer builds it, at its largest; R signs and pays, as in the runner */
function builtKinds(R = key()): Record<string, TransactionInstruction[]> {
  const b = key();
  const payload = randomBytes(platformCsprng, PAYLOAD_BYTES);
  return {
    write_chunk: [writeChunk(R, b, 0, chunkBytes(payload, 0), key())],
    vp_stage_write: [vpStageWrite(R, 0, randomBytes(platformCsprng, STAGE_WRITE_BYTES))],
    'system.0+init_buffer': initPerFlowBuffer(R, b, 1_228_000_000),
    'system.0+init_buffer+vp_reserve': [...initPerFlowBuffer(R, b, 1_228_000_000), vpReserve(R, 0n, nf(), nf(), [key(), key()])],
    vp_reserve: [vpReserve(R, 0n, nf(), nf(), [key(), key()])],
    lease: [leaseBuffer(R, b, 7n, OPERATOR_LEASE_MAX_SLOTS)],
    'lease+vp_reserve': [leaseBuffer(R, b, 7n, OPERATOR_LEASE_MAX_SLOTS), vpReserve(R, 0n, nf(), nf(), [key(), key()])],
    release_lease: [releaseLease(R, b, 7n)],
    verify_fragment: verifyFragment(R, b, pdas.leasedReceipt(b, 7n, FRAGMENTS - 1), randomBytes(platformCsprng, 32), FRAGMENTS - 1, pdas.lease(b)),
    verify_phase2_part: verifyPhase2Part(R, b, Array.from({ length: 40 }, (_, i) => BigInt(i) << 56n), R, PHASE2_PARTS - 1, pdas.lease(b), 7n),
    close_per_flow: [closePerFlow(R, b)],
    vp_expire_reservation: [vpExpireReservation(R, 0n, key(), key())],
  };
}

describe('privacy-2026-11 fix 8: compute limits of the non-pool transactions', () => {
  it('the two builtin program ids it names as text are web3.js own', () => {
    expect(BUDGET_PROGRAM_ID).toBe(ComputeBudgetProgram.programId.toBase58());
    expect(SYSTEM_PROGRAM_ID).toBe(SystemProgram.programId.toBase58());
  });

  it('the limit of a kind is its base plus its failed bump tries, plus 10 % and at least 3,000 CU, rounded up to 1,000', () => {
    expect(PDA_TRY_CU).toBe(1_500);
    expect(CU_MARGIN).toEqual({ percent: 10, min: 3_000 });
    expect(BUMP_TAIL).toBe(2 ** -30);
    expect(RECEIPTS).toBe(11);
    expect(TRIES).toEqual({ none: 0, stage: 29, receipts: 58, reserve: 68, receiptsReserve: 84 });
    expect(cuLimitFor({ base: 1_773, tries: 0 })).toBe(5_000); // 1,773 + 3,000 = 4,773
    expect(cuLimitFor({ base: 50_000, tries: 0 })).toBe(55_000); // 10 % above 30,000
    expect(cuLimitFor({ base: 6_000, tries: 29 })).toBe(55_000); // 49,500 x 1.1 = 54,450
    expect(cuLimitFor({ base: 30_001, tries: 0 })).toBe(34_000); // 33,001.1 rounded up
    expect(cuLimitFor({ base: 30_000, tries: 0 })).toBe(33_000); // exactly 33,000: not one step above
    expect(cuLimitFor({ base: 40_000, tries: 0 })).toBe(44_000);
    expect(cuLimitFor({ base: 29_999, tries: 0 })).toBe(33_000); // 3,000 above 30,000 is the larger margin
    for (const [k, v] of Object.entries(CU_KINDS)) expect(CU_LIMITS[k], k).toBe(cuLimitFor(v));
  });

  it('the bump-try bounds are the negative binomial tails at 2^-30, computed exactly, for this proof shape and another', () => {
    for (const [k, j] of [[0, 0], [1, 0], [2, 0], [11, 0], [0, 2], [11, 2], [20, 0], [20, 2]]) expect(bumpTriesBound(k, j), `${k} ${j}`).toBe(exactBound(k, j));
    // one search fails 30 times in a row once in 2^30
    expect(bumpTriesBound(1)).toBe(29);
    // a 20-receipt buffer (another proof shape)
    expect(bumpTriesBound(20)).toBe(76);
    expect(bumpTriesBound(20, 2)).toBe(97);
    expect(bumpTriesBound(0)).toBe(0);
    // the receipts of a buffer are one per verify transaction
    expect(RECEIPTS).toBe(FRAGMENTS + PHASE2_PARTS);
  });

  it('the kinds that depend on the proof shape (they name the receipts) are limited only at the shape they were measured with', () => {
    expect(CU_MEASURED_SHAPE).toEqual({ receipts: RECEIPTS, payloadBytes: PAYLOAD_BYTES });
    const built = builtKinds();
    for (const [kind, ixs] of Object.entries(built)) expect(!!CU_KINDS[kind].perShape, kind).toBe(namesReceipts(ixs));
    const per = Object.keys(CU_KINDS).filter((k) => CU_KINDS[k].perShape).sort();
    expect(per).toEqual(['close_per_flow', 'lease', 'lease+vp_reserve', 'release_lease', 'system.0+init_buffer', 'system.0+init_buffer+vp_reserve', 'verify_fragment', 'verify_phase2_part']);
    expect(cuLimitsAt(CU_KINDS, CU_MEASURED_SHAPE)).toEqual(CU_LIMITS);
    // another receipt count, or another payload with the same receipts: only the shape-free kinds keep a limit
    for (const shape of [{ receipts: 20, payloadBytes: CU_MEASURED_SHAPE.payloadBytes }, { receipts: CU_MEASURED_SHAPE.receipts, payloadBytes: 232_832 }]) {
      const other = cuLimitsAt(CU_KINDS, shape);
      expect(Object.keys(other).sort(), JSON.stringify(shape)).toEqual(['vp_expire_reservation', 'vp_reserve', 'vp_stage_write', 'write_chunk']);
      for (const k of Object.keys(other)) expect(other[k], k).toBe(CU_LIMITS[k]);
    }
  });

  it('the limits as measured (2026-11-04, litesvm, 400 per kind): base + 1,500 per covered try, + max(10 %, 3,000), up to 1,000', () => {
    expect(CU_LIMITS).toEqual({
      write_chunk: 6_000, // 2,600 + 3,000
      vp_stage_write: 55_000, // 6,300 + 29 tries = 49,800, + 10 %
      'system.0+init_buffer': 156_000, // 54,000 + 58 tries = 141,000, + 10 %
      'system.0+init_buffer+vp_reserve': 221_000, // 74,600 + 84 tries = 200,600, + 10 %
      vp_reserve: 136_000, // 20,800 + 68 tries = 122,800, + 10 %
      lease: 158_000, // 56,600 + 58 tries = 143,600, + 10 %
      'lease+vp_reserve': 224_000, // 77,200 + 84 tries = 203,200, + 10 %
      release_lease: 15_000, // 11,200 + 3,000
      close_per_flow: 14_000, // 10,200 + 3,000
      vp_expire_reservation: 10_000, // 6,100 + 3,000
      verify_fragment: 1_052_000, // 956,100 + 10 %: 1,051,710
      verify_phase2_part: 915_000, // 831,300 + 10 %: 914,430
    });
  });

  it('the bump tries each kind covers: one search for a new stage, the receipts, two reservations searched twice each', () => {
    expect(CU_KINDS.write_chunk.tries).toBe(TRIES.none);
    expect(CU_KINDS.vp_stage_write.tries).toBe(TRIES.stage);
    expect(CU_KINDS['system.0+init_buffer'].tries).toBe(TRIES.receipts);
    expect(CU_KINDS.lease.tries).toBe(TRIES.receipts);
    expect(CU_KINDS.vp_reserve.tries).toBe(TRIES.reserve);
    expect(CU_KINDS['system.0+init_buffer+vp_reserve'].tries).toBe(TRIES.receiptsReserve);
    expect(CU_KINDS['lease+vp_reserve'].tries).toBe(TRIES.receiptsReserve);
    for (const k of ['release_lease', 'close_per_flow', 'vp_expire_reservation', 'verify_fragment', 'verify_phase2_part']) expect(CU_KINDS[k].tries, k).toBe(TRIES.none);
  });

  it('every non-pool kind gets its own fixed limit, the same for every flow, below what it asked before', () => {
    const built = builtKinds();
    expect(Object.keys(built).sort()).toEqual(Object.keys(CU_KINDS).sort());
    for (const [kind, ixs] of Object.entries(built)) {
      expect(kindOf(ixs), kind).toBe(kind);
      const out = withCuLimit(ixs);
      expect(out[0].programId.equals(ComputeBudgetProgram.programId), kind).toBe(true);
      expect(limitOf(out), kind).toBe(CU_LIMITS[kind]);
      expect(out.filter((ix) => ix.programId.equals(ComputeBudgetProgram.programId)).length, kind).toBe(1);
      let before: number;
      if (kind.startsWith('verify_')) {
        // built with VERIFY_CU, the 1,400,000 cap: replaced in place, the rest unchanged
        expect(limitOf(ixs), kind).toBe(VERIFY_CU);
        expect(out.length, kind).toBe(ixs.length);
        expect(out.slice(1), kind).toEqual(ixs.slice(1));
        before = VERIFY_CU;
      } else {
        expect(limitOf(ixs), kind).toBeNull();
        expect(out.length, kind).toBe(ixs.length + 1);
        expect(out.slice(1), kind).toEqual(ixs);
        // the runtime default it replaces: 200,000 per program instruction, 3,000 per builtin one
        before = ixs.reduce((s, ix) => s + (ix.programId.equals(SystemProgram.programId) ? 3_000 : 200_000), 0);
      }
      expect(CU_LIMITS[kind], kind).toBeLessThan(before);
      // the same value whatever the flow: other keys, another buffer, other nullifiers
      expect(limitOf(withCuLimit(builtKinds()[kind])), kind).toBe(CU_LIMITS[kind]);
    }
    // the chunks, 46 a flow on one buffer, ask a few thousand CU each, not 200,000
    expect(CU_LIMITS.write_chunk).toBeLessThanOrEqual(6_000);
  });

  it('a transaction that names a limit keeps it, and a kind outside the table is left as it is', () => {
    const R = key();
    const b = key();
    const named: TransactionInstruction[][] = [
      vpVjs({ submitter: R, pa: pa(), g: 0, recipient: R, buffer: b, rentTo: R, receipts: receiptsOf(b) }, 987_654),
      vpDeposit(R, pa(), 10_000_000n, [1n, 2n, 3n, 4n]),
      vpFlush(R, 0n, key(), 0),
    ];
    for (const ixs of named) expect(withCuLimit(ixs)).toBe(ixs);
    // a kind of the table that already names a limit other than VERIFY_CU keeps it alone (a second SetComputeUnitLimit
    // fails the transaction); a verify transaction named with another value too
    for (const [kind, ixs] of Object.entries(builtKinds(R))) {
      const own = ComputeBudgetProgram.setComputeUnitLimit({ units: 123_456 });
      const pre = limitOf(ixs) === null ? [own, ...ixs] : ixs.map((ix) => (ix.programId.equals(ComputeBudgetProgram.programId) ? own : ix));
      expect(withCuLimit(pre), kind).toBe(pre);
      expect(limitOf(pre), kind).toBe(123_456);
    }
    // the pool transaction keeps its limit even when it is VERIFY_CU (its default): it is not a verify kind
    const vjsAtCap = vpVjs({ submitter: R, pa: pa(), g: 0, recipient: R, buffer: b, rentTo: R, receipts: receiptsOf(b) });
    expect(limitOf(vjsAtCap)).toBe(VERIFY_CU);
    expect(withCuLimit(vjsAtCap)).toBe(vjsAtCap);
    expect(limitOf(named[0])).toBe(987_654);
    expect(limitOf(named[1])).toBe(DEPOSIT_CU);
    const transfer = [SystemProgram.transfer({ fromPubkey: R, toPubkey: key(), lamports: 1 })];
    expect(withCuLimit(transfer)).toBe(transfer);
    const vjsAlone = [vpVjs({ submitter: R, pa: pa(), g: 0, recipient: R, buffer: b, rentTo: R, receipts: receiptsOf(b) })[1]];
    expect(kindOf(vjsAlone)).toBe('vp_vjs');
    expect(withCuLimit(vjsAlone)).toBe(vjsAlone);
  });

  it('with the limit, every legacy kind still fits a legacy transaction (1,232 bytes), at its largest', () => {
    const signer = Keypair.generate();
    for (const [kind, ixs] of Object.entries(builtKinds(signer.publicKey))) {
      if (kind === 'write_chunk') continue;
      const tx = new Transaction({ feePayer: signer.publicKey, blockhash: key().toBase58(), lastValidBlockHeight: 1 }).add(...withCuLimit(ixs));
      // a buffer's tx A is also signed by the new buffer (legacy serialize checks only the size here)
      const wire = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
      expect(wire.length, kind).toBeLessThanOrEqual(LEGACY_MAX_WIRE_BYTES);
    }
  });

  it('the runner sends each flow transaction with its limit: tx A, the chunks (v1 config), the stage writes; verify and pool keep theirs', async () => {
    const signer = Keypair.generate();
    const wires: Uint8Array[] = [];
    const rpc: RpcLike = {
      name: 'r',
      latestBlockhash: async () => ({ blockhash: key().toBase58(), lastValidBlockHeight: 1_000 }),
      sendRaw: async (w) => { wires.push(w); return `s${wires.length}`; },
      confirmed: async () => {},
    };
    const runner = createChainRunner({
      rpcs: [rpc], signer, bufferRentLamports: 1_228_000_000, digest: () => new Uint8Array(32), rowOf: async () => 3n,
      nfModel: async () => new NfModel(), pa: async () => pa(),
    });
    const statement = randomCanonicalLimbs(platformCsprng, 40);
    statement.fill(0, 21 * 8, 22 * 8);
    statement.fill(0, 28 * 8, 33 * 8);
    const sub: Submission = { mode: 'immediate', kind: 'real', statement, proof: randomBytes(platformCsprng, PAYLOAD_BYTES - 2 * RECORD_BYTES), records: [new Uint8Array(RECORD_BYTES), new Uint8Array(RECORD_BYTES)], recipient: new Uint8Array(32) };
    await runner.runFlow(sub, { openNextTree: false, endpoints: [] });
    const seen = wires.map((w) => {
      const d = decodeWire(w);
      const like = d.ixs.map((x) => ({ programId: x.p, data: new Uint8Array(Buffer.from(x.d, 'base64')) }));
      return { kind: txKind(like), limit: namedCuLimit(like), env: d.v1 ? 'v1' : 'legacy' };
    });
    const by = (k: string) => seen.filter((s) => s.kind === k);
    expect(by('system.0+init_buffer+vp_reserve')).toEqual([{ kind: 'system.0+init_buffer+vp_reserve', limit: CU_LIMITS['system.0+init_buffer+vp_reserve'], env: 'legacy' }]);
    expect(by('write_chunk').length).toBe(CHUNKS);
    for (const s of by('write_chunk')) expect(s).toEqual({ kind: 'write_chunk', limit: CU_LIMITS.write_chunk, env: 'v1' });
    expect(by('vp_stage_write').length).toBeGreaterThanOrEqual(1);
    for (const s of by('vp_stage_write')) expect(s).toEqual({ kind: 'vp_stage_write', limit: CU_LIMITS.vp_stage_write, env: 'legacy' });
    for (const s of [...by('verify_fragment'), ...by('verify_phase2_part')]) expect(s.limit).toBe(CU_LIMITS[s.kind]);
    expect(CU_LIMITS.verify_fragment).toBeLessThan(VERIFY_CU);
    expect(by('verify_fragment').length + by('verify_phase2_part').length).toBe(FRAGMENTS + PHASE2_PARTS);
    expect(by('vp_vjs').length).toBe(1);
    expect(by('vp_vjs')[0].limit).toBe(VERIFY_CU);
    // nothing else was sent
    expect(seen.length).toBe(1 + CHUNKS + FRAGMENTS + PHASE2_PARTS + by('vp_stage_write').length + 1);
  });

  it('the service sends its cleanup transactions with their limits (signedWithLimit)', () => {
    const signer = Keypair.generate();
    const life = { blockhash: key().toBase58(), lastValidBlockHeight: 9 };
    for (const ix of [closePerFlow(signer.publicKey, key()), releaseLease(signer.publicKey, key(), 3n), vpExpireReservation(signer.publicKey, 0n, key(), signer.publicKey)]) {
      const tx = signedWithLimit(signer, life, ix);
      expect(tx.signatures[0].publicKey.equals(signer.publicKey)).toBe(true);
      expect(tx.verifySignatures()).toBe(true);
      const d = decodeWire(new Uint8Array(tx.serialize()));
      const like = d.ixs.map((x) => ({ programId: x.p, data: new Uint8Array(Buffer.from(x.d, 'base64')) }));
      expect(namedCuLimit(like)).toBe(CU_LIMITS[txKind(like)]);
      expect(d.legacy).not.toBeNull();
    }
  });
});
