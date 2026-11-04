/**
 * ops-2026-11-04: the client side of vp_brake (feat/spend-brake, unix seconds since D5). The encoding against an
 * independent SHA-256 and the program's argument layout, the state machine against the vectors of the program's
 * unit test brake_state_machine (mod.rs), the pause-chain step of pause.mts, the status of a config account and
 * the send plan. Nothing here reaches a network.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Keypair, PublicKey } from '@solana/web3.js';
import {
  BRAKE_SECS, brakeActive, brakeEnd, brakeNext, brakeNow, brakeStatus, brakeUnitsOf, C_PAUSE_HEAD, C_PAUSED,
  C_PEND_SLOT, chainNext, chainValid, clockOf, linkOpens, planBrake, stepToHead, vpBrake, type PauseChain,
} from '../src/chain/brake.js';
import { pdas, ZK_SHIELDED } from '../src/chain/ix.js';
import { u64le } from '../src/felt.js';

const h = (b: Uint8Array) => Uint8Array.from(createHash('sha256').update(b).digest());
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
/** links[i + 1] = sha256(links[i]); 13 links like the litesvm suite's pause chain (head = sha^12(seed)) */
function chainOf(seed: Uint8Array, n = 13): Uint8Array[] {
  const l = [seed];
  while (l.length < n) l.push(h(l[l.length - 1]));
  return l;
}
function config(word: bigint, head: Uint8Array, pendAt = 0n): Uint8Array {
  const c = new Uint8Array(920);
  c.set(u64le(word), C_PAUSED);
  c.set(head, C_PAUSE_HEAD);
  c.set(u64le(pendAt), C_PEND_SLOT);
  return c;
}

describe('the vp_brake instruction', () => {
  const signer = Keypair.generate().publicKey;
  const pre = Uint8Array.from({ length: 32 }, (_, i) => i + 1);

  it('is sha256("global:vp_brake")[..8], the 32-byte preimage, then the borsh bool', () => {
    const d = Uint8Array.from(createHash('sha256').update('global:vp_brake').digest().subarray(0, 8));
    expect(hex(d)).toBe('614113a367dcc8db');
    for (const engage of [true, false]) {
      const ix = vpBrake(signer, 0n, pre, engage);
      expect(ix.data.length).toBe(41);
      expect(hex(ix.data)).toBe(hex(d) + hex(pre) + (engage ? '01' : '00'));
    }
  });

  it('takes the signer (signer, writable) then the era config (writable), on zk_shielded', () => {
    const ix = vpBrake(signer, 0n, pre, true);
    expect(ix.programId.equals(ZK_SHIELDED)).toBe(true);
    expect(ix.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable])).toEqual([
      [signer.toBase58(), true, true], [pdas.config(0n).toBase58(), false, true],
    ]);
    expect(vpBrake(signer, 1n, pre, true).keys[1].pubkey.equals(pdas.config(1n))).toBe(true);
    expect(() => vpBrake(signer, 0n, pre.slice(1), true)).toThrow();
  });
});

describe('the state machine, the vectors of brake_state_machine (mod.rs)', () => {
  const b = BRAKE_SECS;
  it('is 48 h of unix seconds', () => expect(b).toBe(48n * 3_600n));

  it('never engaged, the deposit bit, the exact boundaries', () => {
    expect(brakeActive(0n, 0n)).toBe(false);
    expect(brakeActive(1n, (1n << 63n) - 1n)).toBe(false);
    expect(brakeNext(0n, 100n, false)).toBe(null);
    expect(brakeNext(0n, 100n, true)).toBe((100n + b) << 1n);
    expect(brakeNext(1n, 100n, true)).toBe(((100n + b) << 1n) | 1n);
    const w1 = brakeNext(1n, 100n, true)!;
    expect(brakeNext(w1, 150n, false)).toBe((150n << 1n) | 1n);
    const w = brakeNext(0n, 100n, true)!;
    expect(brakeEnd(w)).toBe(100n + b);
    expect(brakeActive(w, 100n)).toBe(true);
    expect(brakeActive(w, 100n + b - 1n)).toBe(true);
    expect(brakeActive(w, 100n + b)).toBe(false);
    expect(brakeNext(w, 100n, true)).toBe(null);
    expect(brakeNext(w, 100n + b, true)).toBe(null);
    expect(brakeNext(w, 100n + 2n * b - 1n, true)).toBe(null);
    expect(brakeNext(w, 100n + 2n * b, true)).toBe((100n + 3n * b) << 1n);
    expect(brakeNext(w, 100n + b, false)).toBe(null);
    const r = brakeNext(w, 200n, false)!;
    expect(r).toBe(200n << 1n);
    expect(brakeActive(r, 200n)).toBe(false);
    expect(brakeNext(r, 200n + b - 1n, true)).toBe(null);
    expect(brakeNext(r, 200n + b, true)).toBe((200n + 2n * b) << 1n);
    const r0 = brakeNext(w, 100n, false)!;
    expect(brakeActive(r0, 100n)).toBe(false);
    expect(brakeNext(r0, 100n + b - 1n, true)).toBe(null);
  });

  it('refuses a negative clock in every state, and stays in range at the top', () => {
    const w = brakeNext(0n, 100n, true)!;
    const r = brakeNext(w, 200n, false)!;
    expect(brakeNow(-1n)).toBe(null);
    expect(brakeNow(0n)).toBe(0n);
    for (const word of [0n, 1n, w, r, w | 1n]) {
      for (const t of [-1n, -(1n << 63n)]) {
        expect(brakeActive(word, t)).toBe(null);
        expect(brakeNext(word, t, true)).toBe(null);
        expect(brakeNext(word, t, false)).toBe(null);
      }
    }
    expect(() => brakeNow(1n << 63n)).toThrow();
    const now = 1_793_746_844n; // devnet row 8,715 (m01, 2026-11-03)
    const w26 = brakeNext(0n, now, true)!;
    expect(brakeEnd(w26)).toBe(now + 172_800n);
    expect(brakeActive(w26, now + 172_799n)).toBe(true);
    expect(brakeActive(w26, now + 172_800n)).toBe(false);
    const max = (1n << 63n) - 1n;
    expect(brakeNext(0n, max, true)).toBe(null);
    expect(brakeNext(0n, (1n << 63n) - b, true)).toBe(null);
    expect(brakeNext(0n, (1n << 63n) - b - 1n, true)).toBe(((1n << 63n) - 1n) << 1n);
    const top = ((1n << 63n) - 1n) << 1n;
    expect(brakeNext(top, max, true)).toBe(null);
    expect(brakeActive(top, max - 1n)).toBe(true);
    expect(brakeActive(top, max)).toBe(false);
  });
});

describe('the pause-chain step', () => {
  const links = chainOf(Uint8Array.from({ length: 32 }, () => 7));
  const head = links[12];

  it('picks links[len - 2 - used] like pause.mts, and every next link opens the head left by the previous one', () => {
    const chain: PauseChain = { links: links.map(hex), used: 0 };
    expect(chainValid(chain)).toBe(true);
    let onChain = head;
    for (let used = 0; used < 12; used++) {
      const { index, preimage } = chainNext({ ...chain, used });
      expect(index).toBe(11 - used);
      expect(linkOpens(preimage, onChain)).toBe(true);
      onChain = preimage;
    }
    expect(() => chainNext({ ...chain, used: 12 })).toThrow('exhausted');
  });

  it('refuses a file with a broken link', () => {
    const bad = links.map(hex);
    bad[5] = hex(h(Uint8Array.of(1)));
    expect(chainValid({ links: bad, used: 0 })).toBe(false);
    expect(() => chainValid({ links: ['zz'], used: 0 })).toThrow();
  });

  it('hashes a delegated deeper link forward to the head, and refuses the head or a foreign link', () => {
    expect(stepToHead(links[11], head)).toEqual({ preimage: links[11], steps: 0 });
    expect(stepToHead(links[3], head)).toEqual({ preimage: links[11], steps: 8 });
    expect(stepToHead(links[0], links[6])).toEqual({ preimage: links[5], steps: 5 });
    expect(stepToHead(head, head)).toBe(null);
    expect(stepToHead(links[12], links[6])).toBe(null);
    expect(stepToHead(h(Uint8Array.of(9)), head, 1_000)).toBe(null);
    expect(stepToHead(links[0], head, 10)).toBe(null);
    expect(stepToHead(links[0], head, 11)).toEqual({ preimage: links[11], steps: 11 });
  });
});

describe('the status and the send plan', () => {
  const links = chainOf(Uint8Array.from({ length: 32 }, () => 3));
  const head = links[12];
  const t0 = 1_793_746_844n;

  it('reads C_PAUSED, the head and C_PEND_SLOT from a config, and the clock from the sysvar', () => {
    const w = brakeNext(1n, t0, true)!;
    const st = brakeStatus(config(w, head, 518_374_602n), t0 + 10n);
    expect(st).toMatchObject({ word: w, end: t0 + b(), depositsPaused: true, active: true, engageFrom: t0 + 2n * b(), canEngage: false, canRelease: true, pendingAt: 518_374_602n });
    expect(hex(st.head)).toBe(hex(head));
    const never = brakeStatus(config(0n, head), t0);
    expect(never).toMatchObject({ end: 0n, active: false, engageFrom: 0n, canEngage: true, canRelease: false, pendingAt: 0n });
    expect(brakeStatus(config(0n, head), -5n).active).toBe(null);
    const clk = new Uint8Array(40);
    clk.set(u64le(518_374_602n), 0);
    clk.set(u64le(t0), 32);
    expect(clockOf(clk)).toEqual({ slot: 518_374_602n, unixTimestamp: t0 });
    clk.set(u64le((1n << 64n) - 1n), 32);
    expect(clockOf(clk).unixTimestamp).toBe(-1n);
  });

  it('accepts only a call the program would accept, with the right link', () => {
    const idle = brakeStatus(config(0n, head), t0);
    expect(planBrake(idle, t0, true, links[11])).toEqual({ ok: true, reasons: [], next: (t0 + b()) << 1n });
    expect(planBrake(idle, t0, true, links[10]).reasons).toEqual(['the link does not open the on-chain head (PausePreimage 9136)']);
    expect(planBrake(idle, t0, false, links[11]).reasons).toEqual(['the brake is not engaged: BrakeState 9150']);
    const on = brakeStatus(config((t0 + b()) << 1n, links[11]), t0 + 600n);
    expect(planBrake(on, t0 + 600n, true, links[10]).reasons).toEqual(['the brake is engaged: BrakeState 9150']);
    expect(planBrake(on, t0 + 600n, false, links[10])).toEqual({ ok: true, reasons: [], next: (t0 + 600n) << 1n });
    // a release within the margin of the brake's own end is not sent (it could land after the end)
    expect(planBrake(on, t0 + b() - 60n, false, links[10]).ok).toBe(false);
    expect(planBrake(on, t0 + b() - 61n, false, links[10]).ok).toBe(true);
    // the cooldown, exact to the second
    const off = brakeStatus(config((t0 + 600n) << 1n, links[10]), t0 + 600n + b() - 1n);
    expect(planBrake(off, t0 + 600n + b() - 1n, true, links[9]).reasons).toEqual([`cooldown until unix ${t0 + 600n + b()}: BrakeState 9150`]);
    expect(planBrake(off, t0 + 600n + b(), true, links[9]).ok).toBe(true);
    expect(planBrake(idle, -1n, true, links[11]).reasons).toEqual(['negative clock: BrakeState 9150']);
  });

  it('tells the program build by its log strings', () => {
    const enc = (s: string) => new TextEncoder().encode(`\0\0ELF ${s} \0`);
    expect(brakeUnitsOf(enc('Instruction: VpPause'))).toBe('none');
    expect(brakeUnitsOf(enc('Instruction: VpBrake ... value pool: spends stopped by the emergency brake until its end slot'))).toBe('slots');
    expect(brakeUnitsOf(enc('Instruction: VpBrake ... value pool: spends stopped by the emergency brake until its end time'))).toBe('seconds');
  });
});

function b(): bigint { return BRAKE_SECS; }
void PublicKey;
