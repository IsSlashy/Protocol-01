/**
 * S3 (v1 lane program, 2026-11-30): pins of today's behaviour, no program change. They record what the envelope
 * program does now, so a later change to any of it shows up here as a red test, not as a surprise.
 *
 * 1. vp_transfer_config_authority takes effect at once: P_DELAY (14 days at launch) delays a parameter change, never a
 *    handover. A handover is refused only while a change is pending, and the new authority's own change still waits
 *    P_DELAY.
 * 2. The fee reserve's relayer key is fixed for the era: vp_init_fee_reserve is one-time, takes effect at once (no
 *    P_DELAY either), and neither the authority that installed it nor the next one can redirect it. Only a new era
 *    has a new reserve.
 * 3. vp_refill_relayer is permissionless: any signer triggers it, it pays only the stored relayer, up to its target,
 *    and leaves the reserve its rent. D79 (lane program v1, 2026-12-03): and at most one target per period (one day
 *    unless the authority sets another): a refill past that waits for the next period (test/litesvm/feeReserveCap).
 */
import { Keypair, type PublicKey } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { readConfigParams, vpConfigApply, vpConfigPropose, vpTransferConfigAuthority } from '../../src/chain/admin.js';
import { decodeFeeReserve, FEE_RESERVE_BYTES, vpInitFeeReserve, vpRefillRelayer } from '../../src/chain/feeReserve.js';
import { pdas } from '../../src/chain/ix.js';
import { readU64le } from '../../src/felt.js';
import { ERA, startWorld, type World } from './world.js';

const SOL = 1_000_000_000n;
const C_AUTH = 16;
const C_PEND_AT = 560;
const P_DELAY = 16;
// the shim reports a refusal as InstructionError(i, Custom(code)) (test/litesvm/shim.ts)
const CONFIG = /Custom\(9102\)/; // ConfigInvariant
const AUTHORITY = /Custom\(9139\)/;
const DELAY = /Custom\(9137\)/; // ConfigDelay
const ACCOUNT = /Custom\(9100\)/;

const cfgData = async (w: World) => Uint8Array.from((await w.bridge.get(pdas.config(ERA)))!.data);
const authorityOf = async (w: World) => Buffer.from((await cfgData(w)).subarray(C_AUTH, C_AUTH + 32)).toString('hex');
const hexOf = (k: PublicKey) => Buffer.from(k.toBytes()).toString('hex');
const fund = (w: World, k: Keypair) => w.bridge.call('airdrop', { to: k.publicKey.toBase58(), lamports: 10_000_000_000 });
const balance = async (w: World, k: PublicKey) => BigInt((await w.bridge.get(k))?.lamports ?? 0);
const rent = async (w: World, len: number) => BigInt((await w.bridge.call<{ lamports: number }>('rent', { len })).lamports);

describe('S3 pins: authority handover, fee reserve relayer, refill', () => {
  it('hands the config authority over at once, with no P_DELAY, and never while a change is pending', async () => {
    const w = await startWorld({ fixedEnvelopes: true, claims: true, operatorBuffers: 0 });
    try {
      const a = w.operator; const b = Keypair.generate(); const c = Keypair.generate();
      await fund(w, b);
      const cur = readConfigParams(await cfgData(w));
      const delay = cur.params[P_DELAY];
      expect(delay).toBe(1_209_600n);
      const propose = (k: Keypair) => vpConfigPropose(k.publicKey, ERA, cur.params, cur.treasuryShare, cur.depositFeeBps);

      // a pending change blocks the handover
      await w.sendWire([propose(a)], [a]);
      expect(readU64le(await cfgData(w), C_PEND_AT)).toBe(BigInt(w.unix) + delay);
      await expect(w.sendWire([vpTransferConfigAuthority(a.publicKey, b.publicKey, ERA)], [a, b])).rejects.toThrow(CONFIG);
      expect(await authorityOf(w)).toBe(hexOf(a.publicKey));

      // once applied (after P_DELAY) the slot is clear, and the handover lands in the same clock, no wait
      await w.warp(Number((delay * 1000n) / 400n));
      await w.sendWire([vpConfigApply(a.publicKey, ERA)], [a]);
      expect(readU64le(await cfgData(w), C_PEND_AT)).toBe(0n);
      const at = w.unix;
      await w.sendWire([vpTransferConfigAuthority(a.publicKey, b.publicKey, ERA)], [a, b]);
      expect(await authorityOf(w)).toBe(hexOf(b.publicKey));
      expect(w.unix).toBe(at);

      // the old authority is out at once; the new one proposes at once, and its change waits P_DELAY
      await expect(w.sendWire([propose(a)], [a])).rejects.toThrow(AUTHORITY);
      await w.sendWire([propose(b)], [b]);
      expect(readU64le(await cfgData(w), C_PEND_AT)).toBe(BigInt(w.unix) + delay);
      await expect(w.sendWire([vpConfigApply(b.publicKey, ERA)], [b])).rejects.toThrow(DELAY);
      // and while its change is pending, the new authority cannot hand over either
      await expect(w.sendWire([vpTransferConfigAuthority(b.publicKey, c.publicKey, ERA)], [b, c])).rejects.toThrow(CONFIG);
      expect(await authorityOf(w)).toBe(hexOf(b.publicKey));
    } finally {
      await w.close();
    }
  });

  it('fixes the reserve relayer for the era: installed at once, never redirected, not by the next authority either', async () => {
    const w = await startWorld({ fixedEnvelopes: true, claims: true, depositFeeBps: 100n, operatorBuffers: 0 });
    try {
      const a = w.operator; const b = Keypair.generate();
      await fund(w, b);
      const r1 = Keypair.generate().publicKey; const r2 = Keypair.generate().publicKey;
      const target = 5_000_000n;
      // a handover before any reserve: the new authority installs it at once, no P_DELAY
      await w.sendWire([vpTransferConfigAuthority(a.publicKey, b.publicKey, ERA)], [a, b]);
      await expect(w.sendWire([vpInitFeeReserve(a.publicKey, ERA, r1, target)], [a])).rejects.toThrow(AUTHORITY);
      const at = w.unix;
      await w.sendWire([vpInitFeeReserve(b.publicKey, ERA, r1, target)], [b]);
      expect(w.unix).toBe(at);
      const installed = decodeFeeReserve((await w.bridge.get(pdas.feeReserve(ERA)))!.data);
      expect(installed.relayer.equals(r1)).toBe(true);
      // one-time: the same authority cannot redirect it, nor can the next one after a handover back
      await expect(w.sendWire([vpInitFeeReserve(b.publicKey, ERA, r2, target)], [b])).rejects.toThrow(CONFIG);
      await w.sendWire([vpTransferConfigAuthority(b.publicKey, a.publicKey, ERA)], [b, a]);
      await expect(w.sendWire([vpInitFeeReserve(a.publicKey, ERA, r2, target)], [a])).rejects.toThrow(CONFIG);
      expect(decodeFeeReserve((await w.bridge.get(pdas.feeReserve(ERA)))!.data)).toEqual(installed);
      // a refill naming another relayer is refused
      await expect(w.sendWire([vpRefillRelayer(a.publicKey, ERA, r2)], [a])).rejects.toThrow(ACCOUNT);
    } finally {
      await w.close();
    }
  });

  it('refill: any signer, only the stored relayer, up to its target, never below the reserve rent, one target a period', async () => {
    const w = await startWorld({ fixedEnvelopes: true, claims: true, depositFeeBps: 100n, operatorBuffers: 0 });
    try {
      const a = w.operator; const stranger = Keypair.generate();
      await fund(w, stranger);
      const relayer = Keypair.generate().publicKey;
      const reserveKey = pdas.feeReserve(ERA);
      const floor = await rent(w, FEE_RESERVE_BYTES);
      await w.sendWire([vpInitFeeReserve(a.publicKey, ERA, relayer, 4_000_000n)], [a]);
      await w.depositAs(a, SOL, new Uint8Array(32).fill(7), 10_000_000n);
      expect(await balance(w, reserveKey)).toBe(floor + 10_000_000n);
      // a signer with no role triggers it; the stored relayer gets its target, the reserve keeps the rest
      await w.sendWire([vpRefillRelayer(stranger.publicKey, ERA, relayer)], [stranger]);
      expect(await balance(w, relayer)).toBe(4_000_000n);
      expect(await balance(w, reserveKey)).toBe(floor + 6_000_000n);
      // at its target: nothing moves
      await w.sendWire([vpRefillRelayer(stranger.publicKey, ERA, relayer)], [stranger]);
      expect(await balance(w, relayer)).toBe(4_000_000n);
      // the relayer spends below its target: D79, the period that opened at the first refill gave its one target, so
      // the refill waits for the next period (one day)
      await w.bridge.call('set_account', { key: relayer.toBase58(), lamports: 1_000_000, owner: '11111111111111111111111111111111', data: '' });
      await w.sendWire([vpRefillRelayer(stranger.publicKey, ERA, relayer)], [stranger]);
      expect(await balance(w, relayer)).toBe(1_000_000n);
      expect(await balance(w, reserveKey)).toBe(floor + 6_000_000n);
      await w.warp(216_000); // 86,400 s
      // the next period tops it up from what the reserve holds, never its rent
      await w.sendWire([vpRefillRelayer(stranger.publicKey, ERA, relayer)], [stranger]);
      expect(await balance(w, relayer)).toBe(4_000_000n);
      expect(await balance(w, reserveKey)).toBe(floor + 3_000_000n);
      await w.bridge.call('set_account', { key: relayer.toBase58(), lamports: 900_000, owner: '11111111111111111111111111111111', data: '' });
      await w.sendWire([vpRefillRelayer(stranger.publicKey, ERA, relayer)], [stranger]);
      expect(await balance(w, relayer)).toBe(1_900_000n); // 1,000,000: what this period had left of its target
      expect(await balance(w, reserveKey)).toBe(floor + 2_000_000n);
      await w.warp(216_000);
      await w.sendWire([vpRefillRelayer(stranger.publicKey, ERA, relayer)], [stranger]);
      expect(await balance(w, relayer)).toBe(3_900_000n);
      expect(await balance(w, reserveKey)).toBe(floor);
    } finally {
      await w.close();
    }
  });
});
