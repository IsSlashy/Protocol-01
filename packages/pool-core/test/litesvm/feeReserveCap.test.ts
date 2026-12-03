/**
 * D79 (founder 2026-12-01, "cap + sweep"; lane program v1, 2026-12-03) on the real program:
 *
 * (a) vp_refill_relayer moves at most one target per period (86,400 s unless the authority sets another one): the drain
 *     loop of a leaked relayer key (empty the key, refill, again) stops at one target, and a new period opens one more.
 * (b) vp_sweep_fee_reserve: the config authority only, to the build's treasury (TREASURY_AUTHORITY), leaving the
 *     reserve its rent plus one target.
 * (c) a reserve installed before D79 (56 bytes) keeps taking deposit fees and may be swept; its refill is refused
 *     (ReserveLayout, 9153) until vp_set_refill_period migrates it (the authority pays the 24 new bytes).
 * The compute of the four D79 paths is measured here against the limits of chain/cuLimits.ts.
 */
import { Keypair, PublicKey, TransactionInstruction } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { CU_KINDS, CU_LIMITS, ixLike, namedCuLimit, PDA_TRY_CU, txKind, withCuLimit } from '../../src/chain/cuLimits.js';
import {
  decodeFeeReserve, FEE_RESERVE_BYTES, FEE_RESERVE_V1_BYTES, REFILL_PERIOD_DEFAULT_SECS, refillPreview, vpInitFeeReserve, vpRefillRelayer,
  vpSetRefillPeriod, vpSweepFeeReserve,
} from '../../src/chain/feeReserve.js';
import { vpTransferConfigAuthority } from '../../src/chain/admin.js';
import { pdas, TREASURY_AUTHORITY, ZK_SHIELDED } from '../../src/chain/ix.js';
import { u64le, utf8 } from '../../src/felt.js';
import { ERA, startWorld, type World } from './world.js';

const SOL = 1_000_000_000n;
const FEE_10 = 100_000_000n; // 1 % of a 10 SOL door
const SYSTEM = '11111111111111111111111111111111';
const ACCOUNT = /Custom\(9100\)/;
const CONFIG = /Custom\(9102\)/;
const AUTHORITY = /Custom\(9139\)/;
const LAYOUT = /Custom\(9153\)/;
const DAY_SLOTS = 216_000; // 86,400 s at the 400 ms the world's warp counts

const balance = async (w: World, k: PublicKey) => BigInt((await w.bridge.get(k))?.lamports ?? 0);
const rent = async (w: World, len: number) => BigInt((await w.bridge.call<{ lamports: number }>('rent', { len })).lamports);
const fund = (w: World, k: PublicKey, lamports = 10_000_000_000) => w.bridge.call('airdrop', { to: k.toBase58(), lamports });
const setLamports = (w: World, k: PublicKey, lamports: bigint) => w.bridge.call('set_account', { key: k.toBase58(), lamports: Number(lamports), owner: SYSTEM, data: '' });
const reserveOf = async (w: World) => decodeFeeReserve((await w.bridge.get(pdas.feeReserve(ERA)))!.data);
const tries = (seeds: Uint8Array[]) => 255 - PublicKey.findProgramAddressSync(seeds, ZK_SHIELDED)[1];
/** the two fixed searches of a D79 path: the config PDA of the era (cfg_era) and the reserve PDA (fee_reserve::check) */
const fixedTries = () => tries([utf8('p01v2-config'), u64le(ERA)]) + tries([utf8('p01v2-fee-reserve'), u64le(ERA)]);
let x = 0x10;
const nextX = () => new Uint8Array(32).fill(x++);

async function world(target: bigint, relayer: PublicKey, deposits10: number) {
  const w = await startWorld({ claims: true, fixedEnvelopes: true, depositFeeBps: 100n, operatorBuffers: 0 });
  await w.sendWire([vpInitFeeReserve(w.operator.publicKey, ERA, relayer, target)], [w.operator]);
  for (let i = 0; i < deposits10; i++) await w.depositAs(w.operator, 10n * SOL, nextX(), FEE_10);
  return w;
}

/** one D79 transaction as withCuLimit sends it: it lands under its limit, and its compute less its fixed tries stays within its base */
async function measured(w: World, kind: string, ix: TransactionInstruction, payer: Keypair, cu: Record<string, number[]>) {
  const all = withCuLimit([ix]);
  expect(txKind(all.map(ixLike))).toBe(kind);
  expect(namedCuLimit(all.map(ixLike))).toBe(CU_LIMITS[kind]);
  const r = await w.must(all, kind, payer);
  const base = r.cu - PDA_TRY_CU * fixedTries();
  (cu[kind] ??= []).push(base);
  expect(base, kind).toBeLessThanOrEqual(CU_KINDS[kind].base);
  return r;
}

describe('D79: refill cap per period, authority sweep, reserves of before D79', () => {
  it('(a) the drain loop of a leaked relayer key stops at one target per period', async () => {
    const leaked = Keypair.generate();
    const target = 15_000_000n;
    const w = await world(target, leaked.publicKey, 3);
    try {
      const stranger = Keypair.generate();
      await fund(w, stranger.publicKey);
      const reserveKey = pdas.feeReserve(ERA);
      const floor = await rent(w, FEE_RESERVE_BYTES);
      expect(await reserveOf(w)).toEqual({
        era: ERA, relayer: leaked.publicKey, targetLamports: target, layout: 2, periodSecs: REFILL_PERIOD_DEFAULT_SECS, periodStart: 0n, refilledLamports: 0n,
      });
      expect(await balance(w, reserveKey)).toBe(floor + 3n * FEE_10);
      // the loop: the key empties itself (here set to 0), anyone calls the refill, again; ten rounds in one period
      let taken = 0n;
      const t0 = BigInt(w.unix);
      const cu: Record<string, number[]> = {};
      for (let round = 0; round < 10; round++) {
        await setLamports(w, leaked.publicKey, 0n);
        await measured(w, 'vp_refill_relayer', vpRefillRelayer(stranger.publicKey, ERA, leaked.publicKey), stranger, cu);
        taken += await balance(w, leaked.publicKey);
        await w.warp(1_000); // 400 s between rounds
      }
      expect(taken).toBe(target);
      expect(await balance(w, reserveKey)).toBe(floor + 3n * FEE_10 - target);
      const r = await reserveOf(w);
      expect([r.periodStart, r.refilledLamports]).toEqual([t0, target]);
      // one second before the period's end: still nothing
      await setLamports(w, leaked.publicKey, 0n);
      await w.bridge.call('clock_set', { slot: w.slot, unix: Number(t0 + REFILL_PERIOD_DEFAULT_SECS) - 1 });
      await w.sendWire([vpRefillRelayer(stranger.publicKey, ERA, leaked.publicKey)], [stranger]);
      expect(await balance(w, leaked.publicKey)).toBe(0n);
      expect(refillPreview(await reserveOf(w), { relayerLamports: 0n, reserveLamports: await balance(w, reserveKey), reserveRent: floor, now: t0 + REFILL_PERIOD_DEFAULT_SECS - 1n })).toBe(0n);
      // at the period's end: a refill with nothing to move opens no period (the relayer at its target)
      w.unix = Number(t0 + REFILL_PERIOD_DEFAULT_SECS);
      await w.bridge.call('clock_set', { slot: w.slot, unix: w.unix });
      await setLamports(w, leaked.publicKey, target);
      await w.sendWire([vpRefillRelayer(stranger.publicKey, ERA, leaked.publicKey)], [stranger]);
      expect(await reserveOf(w)).toMatchObject({ periodStart: t0, refilledLamports: target });
      // the first refill that moves lamports opens the next period: one target again, and not more
      await setLamports(w, leaked.publicKey, 0n);
      await w.warp(10);
      expect(refillPreview(await reserveOf(w), { relayerLamports: 0n, reserveLamports: await balance(w, reserveKey), reserveRent: floor, now: BigInt(w.unix) })).toBe(target);
      await w.sendWire([vpRefillRelayer(stranger.publicKey, ERA, leaked.publicKey)], [stranger]);
      await setLamports(w, leaked.publicKey, 0n);
      await w.sendWire([vpRefillRelayer(stranger.publicKey, ERA, leaked.publicKey)], [stranger]);
      expect(await balance(w, leaked.publicKey)).toBe(0n);
      expect(await balance(w, reserveKey)).toBe(floor + 3n * FEE_10 - 2n * target);
      expect((await reserveOf(w)).periodStart).toBe(BigInt(w.unix));
      // the key itself as caller and payer changes nothing
      await setLamports(w, leaked.publicKey, 5_000_000n);
      await w.must([vpRefillRelayer(leaked.publicKey, ERA, leaked.publicKey)], 'refill by the leaked key', leaked);
      expect(await balance(w, reserveKey)).toBe(floor + 3n * FEE_10 - 2n * target);
      console.log(`D79-CU (base = compute less ${fixedTries()} fixed tries x ${PDA_TRY_CU}): ${JSON.stringify(cu)}`);
    } finally {
      await w.close();
    }
  });

  it('(b) the sweep: the authority only, to the build treasury, the reserve keeps its rent and one target', async () => {
    const relayer = Keypair.generate();
    const target = 25_000_000n;
    const w = await world(target, relayer.publicKey, 2);
    try {
      const a = w.operator;
      const stranger = Keypair.generate();
      await fund(w, stranger.publicKey);
      await fund(w, relayer.publicKey, 1_000_000_000);
      const reserveKey = pdas.feeReserve(ERA);
      const floor = await rent(w, FEE_RESERVE_BYTES);
      const snapshot = async () => ({ reserve: await balance(w, reserveKey), treasury: await balance(w, TREASURY_AUTHORITY), data: (await w.bridge.get(reserveKey))!.data });
      const before = await snapshot();
      expect(before.reserve).toBe(floor + 2n * FEE_10);
      // refused: a stranger, the relayer key, the authority naming another destination
      await expect(w.must([vpSweepFeeReserve(stranger.publicKey, ERA)], 'stranger sweep', stranger)).rejects.toThrow(AUTHORITY);
      await expect(w.must([vpSweepFeeReserve(relayer.publicKey, ERA)], 'relayer sweep', relayer)).rejects.toThrow(AUTHORITY);
      await expect(w.must([vpSetRefillPeriod(relayer.publicKey, ERA, 3_600n)], 'relayer sets the period', relayer)).rejects.toThrow(AUTHORITY);
      await expect(w.must([vpSetRefillPeriod(stranger.publicKey, ERA, 3_600n)], 'stranger sets the period', stranger)).rejects.toThrow(AUTHORITY);
      // the bounds themselves are accepted (one hour, 30 days); the period is back to a day before the sweep
      await w.must([vpSetRefillPeriod(a.publicKey, ERA, 2_592_000n)], 'the longest period');
      expect((await reserveOf(w)).periodSecs).toBe(2_592_000n);
      await w.must([vpSetRefillPeriod(a.publicKey, ERA, 86_400n)], 'back to one day');
      const elsewhere = vpSweepFeeReserve(a.publicKey, ERA);
      elsewhere.keys[3].pubkey = stranger.publicKey;
      await expect(w.must([elsewhere], 'sweep to another account')).rejects.toThrow(ACCOUNT);
      const wrongReserve = vpSweepFeeReserve(a.publicKey, ERA);
      wrongReserve.keys[2].pubkey = pdas.vault(ERA);
      await expect(w.must([wrongReserve], 'sweep of the vault')).rejects.toThrow(ACCOUNT);
      expect(await snapshot()).toEqual(before);
      // the authority: everything above rent + one target goes to the treasury
      const cu: Record<string, number[]> = {};
      await measured(w, 'vp_sweep_fee_reserve', vpSweepFeeReserve(a.publicKey, ERA), a, cu);
      const swept = await snapshot();
      expect(swept.reserve).toBe(floor + target);
      expect(swept.treasury - before.treasury).toBe(2n * FEE_10 - target);
      expect(swept.data).toEqual(before.data);
      // again: nothing above the floor, nothing moves
      await measured(w, 'vp_sweep_fee_reserve', vpSweepFeeReserve(a.publicKey, ERA), a, cu);
      expect(await snapshot()).toEqual(swept);
      // the floor funds one full refill; below the floor a sweep moves nothing
      await setLamports(w, relayer.publicKey, 1_000_000n);
      await measured(w, 'vp_refill_relayer', vpRefillRelayer(stranger.publicKey, ERA, relayer.publicKey), stranger, cu);
      expect(await balance(w, relayer.publicKey)).toBe(target);
      expect(await balance(w, reserveKey)).toBe(floor + 1_000_000n);
      await w.must([vpSweepFeeReserve(a.publicKey, ERA)], 'sweep below the floor');
      expect(await balance(w, reserveKey)).toBe(floor + 1_000_000n);
      // the period's last 1,000,000 (what the reserve holds above its rent, and what the period has left)
      await setLamports(w, relayer.publicKey, 1_000_000n);
      await measured(w, 'vp_refill_relayer', vpRefillRelayer(stranger.publicKey, ERA, relayer.publicKey), stranger, cu);
      expect(await balance(w, relayer.publicKey)).toBe(2_000_000n);
      expect(await balance(w, reserveKey)).toBe(floor);
      expect((await reserveOf(w)).refilledLamports).toBe(target);
      // new fees: a refill capped by the period alone, then one with nothing to do; both fit their limit
      await w.depositAs(a, 10n * SOL, nextX(), FEE_10);
      await measured(w, 'vp_refill_relayer', vpRefillRelayer(stranger.publicKey, ERA, relayer.publicKey), stranger, cu);
      expect(await balance(w, relayer.publicKey)).toBe(2_000_000n);
      expect(await balance(w, reserveKey)).toBe(floor + FEE_10);
      await setLamports(w, relayer.publicKey, target);
      await measured(w, 'vp_refill_relayer', vpRefillRelayer(stranger.publicKey, ERA, relayer.publicKey), stranger, cu);
      // after a handover only the new authority sweeps
      const b = Keypair.generate();
      await fund(w, b.publicKey);
      await w.sendWire([vpTransferConfigAuthority(a.publicKey, b.publicKey, ERA)], [a, b]);
      await expect(w.must([vpSweepFeeReserve(a.publicKey, ERA)], 'former authority')).rejects.toThrow(AUTHORITY);
      const t1 = await balance(w, TREASURY_AUTHORITY);
      await w.must([vpSweepFeeReserve(b.publicKey, ERA)], 'new authority', b);
      expect(await balance(w, reserveKey)).toBe(floor + target);
      expect(await balance(w, TREASURY_AUTHORITY) - t1).toBe(FEE_10 - target);
      console.log(`D79-CU (base = compute less ${fixedTries()} fixed tries x ${PDA_TRY_CU}): ${JSON.stringify(cu)}`);
    } finally {
      await w.close();
    }
  });

  it('(c) a reserve of before D79: fees still flow in, the sweep works, the refill waits for vp_set_refill_period', async () => {
    const relayer = Keypair.generate();
    const target = 30_000_000n;
    const w = await world(target, relayer.publicKey, 1);
    try {
      const a = w.operator;
      const stranger = Keypair.generate();
      await fund(w, stranger.publicKey);
      const reserveKey = pdas.feeReserve(ERA);
      const [r56, r80] = [await rent(w, FEE_RESERVE_V1_BYTES), await rent(w, FEE_RESERVE_BYTES)];
      // the account as the program before D79 left it: the first 56 bytes, its rent and the fees
      const now = (await w.bridge.get(reserveKey))!;
      expect(now.data.length).toBe(FEE_RESERVE_BYTES);
      const old = Buffer.from(now.data).subarray(0, FEE_RESERVE_V1_BYTES);
      await w.bridge.call('set_account', { key: reserveKey.toBase58(), owner: ZK_SHIELDED.toBase58(), lamports: Number(r56 + FEE_10), data: old.toString('base64') });
      expect(await reserveOf(w)).toEqual({ era: ERA, relayer: relayer.publicKey, targetLamports: target, layout: 1, periodSecs: 0n, periodStart: 0n, refilledLamports: 0n });
      // deposits still pay their fee into it
      await w.depositAs(a, 10n * SOL, nextX(), FEE_10);
      expect(await balance(w, reserveKey)).toBe(r56 + 2n * FEE_10);
      // its refill is refused, whoever calls, until the migration
      await expect(w.must([vpRefillRelayer(stranger.publicKey, ERA, relayer.publicKey)], 'refill on the old layout', stranger)).rejects.toThrow(LAYOUT);
      expect(await balance(w, relayer.publicKey)).toBe(0n);
      // the sweep works on it: floor = its own rent + one target
      const t0 = await balance(w, TREASURY_AUTHORITY);
      await w.must([vpSweepFeeReserve(a.publicKey, ERA)], 'sweep of the old layout');
      expect(await balance(w, reserveKey)).toBe(r56 + target);
      expect(await balance(w, TREASURY_AUTHORITY) - t0).toBe(2n * FEE_10 - target);
      expect((await w.bridge.get(reserveKey))!.data.length).toBe(FEE_RESERVE_V1_BYTES);
      // the migration: the authority only, a period within one hour and 30 days
      await expect(w.must([vpSetRefillPeriod(stranger.publicKey, ERA, 3_600n)], 'stranger migration', stranger)).rejects.toThrow(AUTHORITY);
      for (const period of [0n, 3_599n, 2_592_001n, 0xffff_ffff_ffff_ffffn]) {
        const ix = vpSetRefillPeriod(a.publicKey, ERA, 3_600n);
        ix.data = Buffer.concat([ix.data.subarray(0, 8), Buffer.from(u64le(period))]);
        await expect(w.must([ix], `period ${period}`)).rejects.toThrow(CONFIG);
      }
      const noSystem = vpSetRefillPeriod(a.publicKey, ERA, 3_600n);
      noSystem.keys[3].pubkey = stranger.publicKey;
      await expect(w.must([noSystem], 'migration without the system program')).rejects.toThrow(ACCOUNT);
      expect((await w.bridge.get(reserveKey))!.data.length).toBe(FEE_RESERVE_V1_BYTES);
      expect(() => vpSetRefillPeriod(a.publicKey, ERA, 3_599n)).toThrow(RangeError);
      const cu: Record<string, number[]> = {};
      const authBefore = await balance(w, a.publicKey);
      const migrated = await measured(w, 'vp_set_refill_period', vpSetRefillPeriod(a.publicKey, ERA, 3_600n), a, cu);
      expect(migrated.cu).toBeGreaterThan(0);
      expect(await balance(w, reserveKey)).toBe(r80 + target);
      expect(authBefore - await balance(w, a.publicKey)).toBeGreaterThanOrEqual(r80 - r56);
      expect(await reserveOf(w)).toEqual({ era: ERA, relayer: relayer.publicKey, targetLamports: target, layout: 2, periodSecs: 3_600n, periodStart: 0n, refilledLamports: 0n });
      expect(Buffer.from((await w.bridge.get(reserveKey))!.data).subarray(0, FEE_RESERVE_V1_BYTES)).toEqual(old);
      // now the refill runs under the cap of its one-hour period
      await w.must([vpRefillRelayer(stranger.publicKey, ERA, relayer.publicKey)], 'first refill', stranger);
      expect(await balance(w, relayer.publicKey)).toBe(target);
      await setLamports(w, relayer.publicKey, 0n);
      await w.depositAs(a, 10n * SOL, nextX(), FEE_10);
      await w.must([vpRefillRelayer(stranger.publicKey, ERA, relayer.publicKey)], 'capped', stranger);
      expect(await balance(w, relayer.publicKey)).toBe(0n);
      await w.warp(9_000); // 3,600 s
      await w.must([vpRefillRelayer(stranger.publicKey, ERA, relayer.publicKey)], 'next hour', stranger);
      expect(await balance(w, relayer.publicKey)).toBe(target);
      // a later change of the period on the new layout: no rent, the current period's start and count kept
      const kept = await reserveOf(w);
      const reserveBefore = await balance(w, reserveKey);
      await measured(w, 'vp_set_refill_period', vpSetRefillPeriod(a.publicKey, ERA, 86_400n), a, cu);
      expect(await reserveOf(w)).toEqual({ ...kept, periodSecs: 86_400n });
      expect(await balance(w, reserveKey)).toBe(reserveBefore);
      await setLamports(w, relayer.publicKey, 0n);
      await w.warp(9_000);
      await w.must([vpRefillRelayer(stranger.publicKey, ERA, relayer.publicKey)], 'one more hour, now in a day period', stranger);
      expect(await balance(w, relayer.publicKey)).toBe(0n);
      console.log(`D79-CU (base = compute less ${fixedTries()} fixed tries x ${PDA_TRY_CU}): ${JSON.stringify(cu)}`);
    } finally {
      await w.close();
    }
  });
});
