/**
 * privacy-2026-11 fix 8 (speed lever 2): every non-pool transaction kind of the relayer runs on the real programs with
 * the limit chain/cuLimits.ts gives it (withCuLimit, as the runner and the service send it), on random keys, buffers
 * and nullifiers. Each one must land under its limit, and its compute without the failed PDA bump tries (1,500 CU
 * each, counted here from the bumps the seeds give) must stay within the base the limit was derived from.
 * Lane program 2026-12-01: vp_reserve and vp_expire_reservation also search the config PDA of their era, whose failed
 * tries depend on the program id (0 at era 0 on GbVM5, where the bases were measured; 5 on 5oHDaf, where the expire ran
 * out of its former 10,000): they are counted here like the others (CONFIG_KINDS), so the bases hold on any program id.
 * P01_CU_N sets the instances per kind (default 48); P01_CU_LIMITS_OUT receives the per-kind summary.
 * P01_CU_MEASURE=1 is the re-measurement at a new proof shape (T7 merge, 2026-11-04): the kinds that depend on the
 * shape have no limit there (cuLimitsAt), so such a transaction gets a SetComputeUnitLimit at the 1,400,000 cap
 * instead (every sent transaction carries the instruction, and it costs 150 CU: measuring without it made the bases
 * 150 short, found 2026-11-08); only the summary is wanted, the limit checks are skipped.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { chunkBytes, closePerFlow, disc, initPerFlowBuffer, pdas, RECEIPTS, vpStageWrite, writeChunk, VERIFIER_V2, ZK_SHIELDED } from '../../src/chain/ix.js';
import { decodeLease, leaseBuffer, OPERATOR_LEASE_MAX_SLOTS, releaseLease, reservationPda, vpExpireReservation, vpReserve } from '../../src/chain/operator.js';
import { nfValue } from '../../src/chain/nft.js';
import { CU_KINDS, CU_LIMITS, ixLike, namedCuLimit, PDA_TRY_CU, txKind, withCuLimit } from '../../src/chain/cuLimits.js';
import { STAGE_WRITE_BYTES } from '../../src/chain/flow.js';
import { BUFFER_BYTES, CHUNKS, PAYLOAD_BYTES } from '../../src/constants.js';
import { u64le, utf8 } from '../../src/felt.js';
import { PER_FLOW_BUFFER_RENT } from '../../src/relayer/service.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { E, ERA, startWorld, type World } from './world.js';

let W: World;
const N = Number(process.env.P01_CU_N ?? 48);
const MEASURE = process.env.P01_CU_MEASURE === '1';
interface Row { kind: string; cu: number; tries: number; base: number; variant: string }
const rows: Row[] = [];

const tries = (seeds: Uint8Array[], program: PublicKey) => 255 - PublicKey.findProgramAddressSync(seeds, program)[1];
const receiptTries = (buf: PublicKey, nonce?: bigint) => {
  let s = 0;
  for (let f = 0; f < RECEIPTS; f++) s += tries(nonce === undefined ? [utf8('p01v2-rcpt'), buf.toBytes(), Uint8Array.of(f)] : [utf8('p01v2-lrcpt'), buf.toBytes(), u64le(nonce), Uint8Array.of(f)], VERIFIER_V2);
  return s;
};
// a fresh reservation searches its bump twice (create_pda, then pda(&seeds).1, value_pool/reserve.rs)
const reserveTries = (nf1: Uint8Array, nf2: Uint8Array) => 2 * (tries([utf8('p01v2-nfres'), u64le(ERA), nfValue(nf1)], ZK_SHIELDED) + tries([utf8('p01v2-nfres'), u64le(ERA), nfValue(nf2)], ZK_SHIELDED));
const stageTries = (k: PublicKey) => tries([utf8('p01v2-stage'), k.toBytes()], ZK_SHIELDED);
/** the kinds whose handler searches the config PDA of ERA once (reserve.rs: chk_cfg in reserve, cfg_era in expire) */
const CONFIG_KINDS = new Set(['vp_reserve', 'vp_expire_reservation', 'system.0+init_buffer+vp_reserve', 'lease+vp_reserve']);
const configTries = () => tries([utf8('p01v2-config'), u64le(ERA)], ZK_SHIELDED);
/** D79 (2026-12-03): the fee reserve kinds, measured in feeReserveCap.test.ts */
const D79_KINDS = new Set(['vp_refill_relayer', 'vp_set_refill_period', 'vp_sweep_fee_reserve']);
const nf = () => randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b));
const payload = () => randomBytes(platformCsprng, PAYLOAD_BYTES);

/** the transaction as the relayer sends it (withCuLimit), on the real programs: it must land; one row */
async function run(kind: string, ixs: TransactionInstruction[], payer: Keypair, perFlow: number, variant = ''): Promise<void> {
  const t = perFlow + (CONFIG_KINDS.has(kind) ? configTries() : 0);
  const limited = withCuLimit(ixs);
  const all = MEASURE && namedCuLimit(limited.map(ixLike)) === null ? [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ...limited] : limited;
  expect(txKind(all.map(ixLike))).toBe(kind);
  if (!MEASURE) expect(namedCuLimit(all.map(ixLike))).toBe(CU_LIMITS[kind]);
  const r = await W.must(all, `${kind} ${variant}`, payer);
  rows.push({ kind, cu: r.cu, tries: t, base: r.cu - PDA_TRY_CU * t, variant });
}

async function funded(lamports = 2_000_000_000): Promise<Keypair> {
  const k = Keypair.generate();
  await W.bridge.call('airdrop', { to: k.publicKey.toBase58(), lamports });
  return k;
}

beforeAll(async () => {
  W = await startWorld({ operatorBuffers: 1 });
  // the rent of N per-flow buffers and the bonds of N reservations and leases
  await W.bridge.call('airdrop', { to: W.relayerKey.publicKey.toBase58(), lamports: N * 3_000_000_000 });
}, 300_000);
afterAll(async () => { await W?.close(); });

describe('privacy-2026-11 fix 8: the relayer non-pool transactions under their limits (litesvm)', () => {
  it(`per-flow tx A (with and without vp_reserve), its ${CHUNKS} chunks and close_per_flow`, async () => {
    const R = W.relayerKey;
    const bufs: PublicKey[] = [];
    for (let i = 0; i < N; i++) {
      const b = Keypair.generate().publicKey;
      const ixs = initPerFlowBuffer(R.publicKey, b, PER_FLOW_BUFFER_RENT);
      if (i % 2) {
        const [a, c] = [nf(), nf()];
        await run('system.0+init_buffer+vp_reserve', [...ixs, vpReserve(R.publicKey, ERA, a, c)], R, receiptTries(b) + reserveTries(a, c), 'fresh');
      } else {
        await run('system.0+init_buffer', ixs, R, receiptTries(b));
      }
      bufs.push(b);
    }
    for (const b of bufs.slice(0, 2)) {
      const p = payload();
      for (let c = 0; c < CHUNKS; c++) await run('write_chunk', [writeChunk(R.publicKey, b, c, chunkBytes(p, c))], R, 0, c === CHUNKS - 1 ? 'last' : 'per-flow');
    }
    for (const b of bufs) await run('close_per_flow', [closePerFlow(R.publicKey, b)], R, 0);
  }, 900_000);

  it('vp_reserve: fresh, taken over by another payer, taken back by its own payer; vp_expire_reservation', async () => {
    const R = W.relayerKey;
    const other = await funded();
    const pairs: [Uint8Array, Uint8Array][] = [];
    for (let i = 0; i < N; i++) {
      const [a, c] = [nf(), nf()];
      await run('vp_reserve', [vpReserve(R.publicKey, ERA, a, c)], R, reserveTries(a, c), 'fresh');
      pairs.push([a, c]);
    }
    // past the window W = 3E: every reservation above is expired
    await W.warp(3 * E + 1);
    for (const [i, [a, c]] of pairs.entries()) {
      if (i % 3 === 0) await run('vp_reserve', [vpReserve(other.publicKey, ERA, a, c, [R.publicKey, R.publicKey])], other, 0, 'taken over');
      else if (i % 3 === 1) await run('vp_reserve', [vpReserve(R.publicKey, ERA, a, c)], R, 0, 'own again');
    }
    await W.warp(3 * E + 1 + 16 * 3 * E); // P-2 (audit 2026-12-04): the close waits for the sixteen quiet windows (W = 3E) after the expiry
    for (const [i, [a, c]] of pairs.entries()) {
      const payer = i % 3 === 0 ? other.publicKey : R.publicKey;
      for (const x of [a, c]) await run('vp_expire_reservation', [vpExpireReservation(R.publicKey, ERA, reservationPda(ERA, x), payer)], R, 0);
    }
  }, 900_000);

  it(`operator buffer: lease (with and without vp_reserve), ${CHUNKS} chunks, release_lease`, async () => {
    const R = W.relayerKey;
    const buf = W.operatorBuffers[0];
    for (let i = 0; i < N; i++) {
      const n = decodeLease((await W.bridge.get(pdas.lease(buf)))!.data)!.nonce + 1n;
      const lease = leaseBuffer(R.publicKey, buf, n, OPERATOR_LEASE_MAX_SLOTS);
      if (i % 2) {
        const [a, c] = [nf(), nf()];
        await run('lease+vp_reserve', [lease, vpReserve(R.publicKey, ERA, a, c)], R, receiptTries(buf, n) + reserveTries(a, c), 'fresh');
      } else {
        await run('lease', [lease], R, receiptTries(buf, n));
      }
      if (i === 0) {
        const p = payload();
        for (let c = 0; c < CHUNKS; c++) await run('write_chunk', [writeChunk(R.publicKey, buf, c, chunkBytes(p, c))], R, 0, 'operator');
      }
      await run('release_lease', [releaseLease(R.publicKey, buf, n)], R, 0);
    }
  }, 900_000);

  it('a public pool buffer leased by a one-time key: its chunks name the lease record', async () => {
    const bk = Keypair.generate();
    const buf = bk.publicKey;
    const rent = (await W.bridge.call<{ lamports: number }>('rent', { len: BUFFER_BYTES })).lamports;
    const init = new TransactionInstruction({
      programId: VERIFIER_V2,
      keys: [
        { pubkey: W.operator.publicKey, isSigner: true, isWritable: true }, { pubkey: buf, isSigner: true, isWritable: true },
        { pubkey: pdas.lease(buf), isSigner: false, isWritable: true }, { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: Buffer.from(disc('init_pool_buffer')),
    });
    await W.must([SystemProgram.createAccount({ fromPubkey: W.operator.publicKey, newAccountPubkey: buf, lamports: rent, space: BUFFER_BYTES, programId: VERIFIER_V2 }), init], 'init_pool_buffer');
    const kp = await funded();
    const n = decodeLease((await W.bridge.get(pdas.lease(buf)))!.data)!.nonce + 1n;
    await run('lease', [leaseBuffer(kp.publicKey, buf, n, 150n)], kp, receiptTries(buf, n), 'public');
    const p = payload();
    for (let c = 0; c < CHUNKS; c++) await run('write_chunk', [writeChunk(kp.publicKey, buf, c, chunkBytes(p, c), pdas.lease(buf))], kp, 0, 'leased');
  }, 900_000);

  it('vp_stage_write: the first write of a key creates its stage PDA, the next ones write into it', async () => {
    for (let i = 0; i < N; i++) {
      const k = await funded(100_000_000);
      const bytes = randomBytes(platformCsprng, STAGE_WRITE_BYTES);
      await run('vp_stage_write', [vpStageWrite(k.publicKey, 0, bytes)], k, stageTries(k.publicKey), 'create');
      await run('vp_stage_write', [vpStageWrite(k.publicKey, STAGE_WRITE_BYTES, bytes)], k, 0, 'write');
    }
  }, 900_000);

  it('every kind measured stays within the base its limit was derived from', () => {
    const summary: Record<string, { n: number; cuMax: number; baseMin: number; baseMax: number; triesMax: number; statedBase: number; tries: number; limit: number; variants: Record<string, { n: number; baseMin: number; baseMax: number }> }> = {};
    for (const r of rows) {
      const s = (summary[r.kind] ??= { n: 0, cuMax: 0, baseMin: Infinity, baseMax: 0, triesMax: 0, statedBase: CU_KINDS[r.kind].base, tries: CU_KINDS[r.kind].tries, limit: CU_LIMITS[r.kind], variants: {} });
      s.n++; s.cuMax = Math.max(s.cuMax, r.cu); s.baseMin = Math.min(s.baseMin, r.base); s.baseMax = Math.max(s.baseMax, r.base); s.triesMax = Math.max(s.triesMax, r.tries);
      const v = (s.variants[r.variant] ??= { n: 0, baseMin: Infinity, baseMax: 0 });
      v.n++; v.baseMin = Math.min(v.baseMin, r.base); v.baseMax = Math.max(v.baseMax, r.base);
    }
    if (process.env.P01_CU_LIMITS_OUT) writeFileSync(process.env.P01_CU_LIMITS_OUT, JSON.stringify(summary, null, 1));
    for (const [k, s] of Object.entries(summary)) console.log(`FIX8-CU ${k}: n ${s.n}, cu max ${s.cuMax}, base ${s.baseMin} to ${s.baseMax} (stated ${s.statedBase}), tries max ${s.triesMax} (bound ${s.tries}), limit ${s.limit}`);
    console.log(`FIX8-CU config PDA of era ${ERA} on ${ZK_SHIELDED.toBase58()}: ${configTries()} failed tries, counted in ${[...CONFIG_KINDS].join(', ')}`);
    if (MEASURE) return;
    // every kind of the table was measured here but the verify transactions, which need a real proof: their bases
    // come from every flow of the full litesvm suite (cu-*.jsonl of the privacy-2026-11 logs), where each one ran
    // with its limit (the suite's flows land)
    // (the aggregation, D12, too: it reads 20 verified receipts, so its base also comes from the suite's flows)
    // (the D79 fee reserve kinds are measured against their bases, tries and limits in feeReserveCap.test.ts, on the
    // reserve states they need: an empty or funded relayer, a capped period, a migration, a sweep that moves or not)
    expect(Object.keys(summary).sort()).toEqual(Object.keys(CU_KINDS).filter((k) => !k.startsWith('verify_') && k !== 'aggregate_receipts' && !D79_KINDS.has(k)).sort());
    for (const [k, s] of Object.entries(summary)) {
      expect(s.baseMax, k).toBeLessThanOrEqual(CU_KINDS[k].base);
      expect(s.triesMax, k).toBeLessThanOrEqual(CU_KINDS[k].tries);
      expect(s.cuMax, k).toBeLessThanOrEqual(CU_LIMITS[k]);
    }
    // the config search costs what the model says: the expire's compute less its counted tries is the same on every
    // row (no per-flow search), within 200 CU
    const expire = rows.filter((r) => r.kind === 'vp_expire_reservation').map((r) => r.base);
    expect(Math.max(...expire) - Math.min(...expire)).toBeLessThanOrEqual(200);
  });
});
