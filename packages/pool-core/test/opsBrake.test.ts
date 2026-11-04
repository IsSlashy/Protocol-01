/**
 * ops-2026-11-04, then ops-3 (decision D7): the client side of vp_pause, vp_brake and vp_pause_convert
 * (feat/spend-brake: unix seconds, two hash chains committed in C_PAUSE_HEAD, vp_brake without a flag). The encoding
 * against an independent SHA-256 and the program's argument layout, the commitment against a known answer computed
 * outside this code, the state machine against the vectors of the program's unit test brake_state_machine (mod.rs),
 * the chain searches, the status of a config account and the send plans. Nothing here reaches a network; the same
 * code against the real program is test/litesvm/opsGuards.test.ts.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import {
  BRAKE_SECS, brakeActive, brakeBuildOf, brakeEnd, brakeNow, brakeStep, C_P, C_PAUSE_HEAD, C_PAUSED, C_PEND_AT, chainNext,
  chainValid, clockOf, commitWith, guardStatus, hasConvert, headsAfter, heads, headsInFiles, linkOpens, nextLinkIn, opens,
  P_DELAY, P_DELAY_MAX, PAUSE_TAG, pauseCommit, PEND_AT_MIN, planBrake, planConvert, planPause, stepTo, stepToHead,
  usedAfter, vpBrake, vpPause, vpPauseConvert, type ChainFile,
} from '../src/chain/brake.js';
import { launchParams } from '../src/chain/admin.js';
import { pdas, ZK_SHIELDED } from '../src/chain/ix.js';
import { u64le } from '../src/felt.js';

const h = (b: Uint8Array) => Uint8Array.from(createHash('sha256').update(b).digest());
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const discOf = (n: string) => Uint8Array.from(createHash('sha256').update(`global:${n}`).digest().subarray(0, 8));
/** links[i + 1] = sha256(links[i]); 13 links like the litesvm suite's chains (head = sha^12(seed)) */
function chainOf(seed: number, n = 13): Uint8Array[] {
  const l = [Uint8Array.from({ length: 32 }, () => seed)];
  while (l.length < n) l.push(h(l[l.length - 1]));
  return l;
}
function config(word: bigint, commitment: Uint8Array, pendAt = 0n, delay = 1_209_600n): Uint8Array {
  const c = new Uint8Array(920);
  c.set(u64le(word), C_PAUSED);
  c.set(commitment, C_PAUSE_HEAD);
  c.set(u64le(pendAt), C_PEND_AT);
  c.set(u64le(delay), C_P + 8 * P_DELAY);
  return c;
}
const b = BRAKE_SECS;
const T = 1_793_746_844n; // devnet row 8,715 (m01, 2026-11-03)

describe('the commitment', () => {
  it('is SHA-256 of the 18-byte tag and the two heads, pause first: a known answer computed outside this code', () => {
    expect(new TextDecoder().decode(PAUSE_TAG)).toBe('p01v2-pause-commit');
    expect(PAUSE_TAG.length).toBe(18);
    const c = pauseCommit(new Uint8Array(32).fill(0x11), new Uint8Array(32).fill(0x22));
    // Python hashlib, 2026-11-04; the same vector pins mod.rs (pause_commitment_binds_both_chains)
    expect(hex(c)).toBe('4986b93fa9ee94d7d452b13394ada01b128a3c75e52619385079fcf151382487');
    const m = new Uint8Array(82);
    m.set(PAUSE_TAG, 0); m.fill(0x11, 18, 50); m.fill(0x22, 50, 82);
    expect(hex(c)).toBe(hex(h(m)));
    expect(() => pauseCommit(new Uint8Array(31), new Uint8Array(32))).toThrow();
  });

  it('opens with a link of the right chain and the other head, never crossed', () => {
    const p = chainOf(0x5a);
    const k = chainOf(0xb7);
    const c = pauseCommit(p[12], k[12]);
    expect(opens('pause', p[11], k[12], c)).toBe(true);
    expect(opens('brake', k[11], p[12], c)).toBe(true);
    expect(opens('pause', k[11], k[12], c)).toBe(false);
    expect(opens('brake', p[11], p[12], c)).toBe(false);
    expect(opens('pause', p[11], k[11], c)).toBe(false);
    expect(opens('pause', p[10], k[12], c)).toBe(false);
    expect(heads('pause', p[12], k[12], c)).toBe(true);
    expect(heads('brake', k[12], p[12], c)).toBe(true);
    expect(hex(commitWith('brake', k[11], p[12]))).toBe(hex(pauseCommit(p[12], k[11])));
    // a plain head check never opens a commitment (the legacy check of vp_pause_convert)
    for (const x of [p[11], p[12], k[11], k[12]]) expect(linkOpens(x, c)).toBe(false);
  });
});

describe('the instructions', () => {
  const signer = Keypair.generate().publicKey;
  const link = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
  const other = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);

  it('are sha256("global:<name>")[..8], the 32-byte link, then the other head (72 bytes, no flag)', () => {
    expect(hex(discOf('vp_brake'))).toBe('614113a367dcc8db');
    for (const [name, f] of [['vp_pause', vpPause], ['vp_brake', vpBrake], ['vp_pause_convert', vpPauseConvert]] as const) {
      const ix = f(signer, 0n, link, other);
      expect(ix.data.length).toBe(72);
      expect(hex(ix.data)).toBe(hex(discOf(name)) + hex(link) + hex(other));
      expect(ix.programId.equals(ZK_SHIELDED)).toBe(true);
      expect(ix.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable])).toEqual([
        [signer.toBase58(), true, true], [pdas.config(0n).toBase58(), false, true],
      ]);
      expect(f(signer, 1n, link, other).keys[1].pubkey.equals(pdas.config(1n))).toBe(true);
      expect(() => f(signer, 0n, link.slice(1), other)).toThrow();
      expect(() => f(signer, 0n, link, other.slice(1))).toThrow();
    }
  });

  it('give back the two heads after the call, and nothing for another instruction or a pre-D7 layout', () => {
    const p = headsAfter(vpPause(signer, 0n, link, other).data)!;
    expect([p.kind, hex(p.pauseHead), hex(p.brakeHead)]).toEqual(['vp_pause', hex(link), hex(other)]);
    const k = headsAfter(vpBrake(signer, 0n, link, other).data)!;
    expect([k.kind, hex(k.pauseHead), hex(k.brakeHead)]).toEqual(['vp_brake', hex(other), hex(link)]);
    const c = headsAfter(vpPauseConvert(signer, 0n, link, other).data)!;
    expect([c.kind, hex(c.pauseHead), hex(c.brakeHead)]).toEqual(['vp_pause_convert', hex(link), hex(other)]);
    expect(headsAfter(Uint8Array.from([...discOf('vp_brake'), ...link, 1]))).toBe(null);
    expect(headsAfter(Uint8Array.from([...discOf('vp_pause'), ...link]))).toBe(null);
    expect(headsAfter(Uint8Array.from([...discOf('vp_deposit'), ...link, ...other]))).toBe(null);
  });
});

describe('the state machine, the vectors of brake_state_machine (mod.rs)', () => {
  it('is 48 h of unix seconds', () => expect(b).toBe(48n * 3_600n));

  it('free engages, engaged releases, the cooldown changes nothing; exact boundaries; the deposit bit', () => {
    expect(brakeActive(0n, 0n)).toBe(false);
    expect(brakeActive(1n, (1n << 63n) - 1n)).toBe(false);
    expect(brakeStep(0n, 0n)).toEqual({ next: b << 1n, step: 'engage' });
    expect(brakeStep(0n, 100n)).toEqual({ next: (100n + b) << 1n, step: 'engage' });
    expect(brakeStep(1n, 100n)).toEqual({ next: ((100n + b) << 1n) | 1n, step: 'engage' });
    const w1 = brakeStep(1n, 100n)!.next;
    expect(brakeStep(w1, 150n)).toEqual({ next: (150n << 1n) | 1n, step: 'release' });
    expect(brakeStep((150n << 1n) | 1n, 151n)).toEqual({ next: (150n << 1n) | 1n, step: 'cooldown' });
    const w = brakeStep(0n, 100n)!.next;
    expect(brakeEnd(w)).toBe(100n + b);
    expect(brakeActive(w, 100n)).toBe(true);
    expect(brakeActive(w, 100n + b - 1n)).toBe(true);
    expect(brakeActive(w, 100n + b)).toBe(false);
    expect(brakeStep(w, 100n)).toEqual({ next: 100n << 1n, step: 'release' });
    expect(brakeStep(w, 100n + b - 1n)).toEqual({ next: (100n + b - 1n) << 1n, step: 'release' });
    expect(brakeStep(w, 100n + b)).toEqual({ next: w, step: 'cooldown' });
    expect(brakeStep(w, 100n + 2n * b - 1n)).toEqual({ next: w, step: 'cooldown' });
    expect(brakeStep(w, 100n + 2n * b)).toEqual({ next: (100n + 3n * b) << 1n, step: 'engage' });
    const r = brakeStep(w, 200n)!.next;
    expect(r).toBe(200n << 1n);
    expect(brakeStep(r, 200n)).toEqual({ next: r, step: 'cooldown' });
    expect(brakeStep(r, 200n + b - 1n)).toEqual({ next: r, step: 'cooldown' });
    expect(brakeStep(r, 200n + b)).toEqual({ next: (200n + 2n * b) << 1n, step: 'engage' });
    // the 1970 corner: a release at unix time 0 writes end 0, read as never engaged
    expect(brakeStep(brakeStep(0n, 0n)!.next, 0n)).toEqual({ next: 0n, step: 'release' });
  });

  it('refuses a clock that is not a time, and stays in range at the top', () => {
    const w = brakeStep(0n, 100n)!.next;
    const r = brakeStep(w, 200n)!.next;
    expect(brakeNow(-1n)).toBe(null);
    expect(brakeNow(0n)).toBe(0n);
    for (const word of [0n, 1n, w, r, w | 1n]) {
      for (const t of [-1n, -(1n << 63n)]) {
        expect(brakeActive(word, t)).toBe(null);
        expect(brakeStep(word, t)).toBe(null);
      }
    }
    expect(() => brakeNow(1n << 63n)).toThrow();
    const w26 = brakeStep(0n, T)!.next;
    expect(brakeEnd(w26)).toBe(T + 172_800n);
    expect(brakeStep(w26, T + 172_800n)!.step).toBe('cooldown');
    expect(brakeStep(w26, T + 2n * 172_800n)!.step).toBe('engage');
    const max = (1n << 63n) - 1n;
    expect(brakeStep(0n, max)).toBe(null);
    expect(brakeStep(0n, (1n << 63n) - b)).toBe(null);
    expect(brakeStep(0n, (1n << 63n) - b - 1n)).toEqual({ next: ((1n << 63n) - 1n) << 1n, step: 'engage' });
    const top = ((1n << 63n) - 1n) << 1n;
    expect(brakeStep(top, max - 1n)).toEqual({ next: ((1n << 63n) - 2n) << 1n, step: 'release' });
    expect(brakeStep(top, max)).toEqual({ next: top, step: 'cooldown' });
  });
});

describe('the chain files and the searches', () => {
  const p = chainOf(7);
  const k = chainOf(9);

  it('checks a file link by link, and keeps the pre-D7 counter', () => {
    const file: ChainFile = { links: p.map(hex), used: 0 };
    expect(chainValid(file)).toBe(true);
    expect(chainNext(file).index).toBe(11);
    expect(usedAfter(file, 11)).toBe(1);
    expect(chainNext({ ...file, used: usedAfter(file, 11) }).index).toBe(10);
    expect(() => chainNext({ ...file, used: 12 })).toThrow('exhausted');
    const bad = p.map(hex);
    bad[5] = hex(h(Uint8Array.of(1)));
    expect(chainValid({ links: bad, used: 0 })).toBe(false);
    expect(() => chainValid({ links: ['zz'], used: 0 })).toThrow();
  });

  it('finds the next link from the commitment, not from the counter', () => {
    const c = pauseCommit(p[8], k[5]);
    expect(nextLinkIn('pause', p, k[5], c)).toEqual({ index: 7, link: p[7] });
    expect(nextLinkIn('brake', k, p[8], c)).toEqual({ index: 4, link: k[4] });
    expect(nextLinkIn('pause', p, k[6], c)).toBe(null);
    expect(nextLinkIn('brake', p, p[8], c)).toBe(null);
    // the first link of a file cannot be revealed by it (no preimage in the file)
    expect(nextLinkIn('pause', p, k[5], pauseCommit(p[0], k[5]))).toBe(null);
    expect(headsInFiles(p, k, c)).toEqual({ pause: 8, brake: 5 });
    expect(headsInFiles(p, k, c, { pause: 8, brake: 5 })).toEqual({ pause: 8, brake: 5 });
    expect(headsInFiles(p, k, pauseCommit(k[5], p[8]))).toBe(null);
  });

  it('hashes a delegated deeper link forward, to a plain head or to a commitment', () => {
    expect(stepToHead(p[11], p[12])).toEqual({ preimage: p[11], steps: 0 });
    expect(stepToHead(p[3], p[12])).toEqual({ preimage: p[11], steps: 8 });
    expect(stepToHead(p[12], p[12])).toBe(null);
    expect(stepToHead(p[12], p[6])).toBe(null);
    expect(stepToHead(p[0], p[12], 10)).toBe(null);
    expect(stepToHead(p[0], p[12], 11)).toEqual({ preimage: p[11], steps: 11 });
    const c = pauseCommit(p[8], k[5]);
    expect(stepTo(k[1], (y) => opens('brake', y, p[8], c))).toEqual({ preimage: k[4], steps: 3 });
    expect(stepTo(k[1], (y) => opens('pause', y, k[5], c), 50)).toBe(null);
  });
});

describe('the status and the send plans', () => {
  const p = chainOf(3);
  const k = chainOf(4);
  const c = pauseCommit(p[12], k[12]);

  it('reads C_PAUSED, the commitment, C_PEND_AT and P_DELAY from a config, and the clock from the sysvar', () => {
    const w = brakeStep(1n, T)!.next;
    const st = guardStatus(config(w, c, T + 1_209_600n), T + 10n);
    expect(st).toMatchObject({ word: w, end: T + b, depositsPaused: true, active: true, engageFrom: T + 2n * b, step: 'release', pendingAt: T + 1_209_600n, pendingLegacy: false, pDelay: 1_209_600n });
    expect(hex(st.commitment)).toBe(hex(c));
    expect(guardStatus(config(0n, c), T)).toMatchObject({ end: 0n, active: false, engageFrom: 0n, step: 'engage', pendingAt: 0n, pendingLegacy: false });
    expect(guardStatus(config(0n, c), -5n)).toMatchObject({ active: null, step: null });
    // a pending slot written before D5 (devnet slot 518,393,453, 2026-11-04): never applied, flagged
    expect(guardStatus(config(0n, c, 518_393_453n), T).pendingLegacy).toBe(true);
    expect(guardStatus(config(0n, c, PEND_AT_MIN), T).pendingLegacy).toBe(false);
    const clk = new Uint8Array(40);
    clk.set(u64le(518_374_602n), 0);
    clk.set(u64le(T), 32);
    expect(clockOf(clk)).toEqual({ slot: 518_374_602n, unixTimestamp: T });
    clk.set(u64le((1n << 64n) - 1n), 32);
    expect(clockOf(clk).unixTimestamp).toBe(-1n);
  });

  it('the launch P_DELAY is 14 days in seconds, within the program bound', () => {
    expect(launchParams()[P_DELAY]).toBe(1_209_600n);
    expect(launchParams()[P_DELAY] <= P_DELAY_MAX).toBe(true);
    expect(P_DELAY_MAX).toBe(30n * 86_400n);
    expect(PEND_AT_MIN).toBe(BigInt(Date.UTC(2026, 0, 1) / 1000));
  });

  it('sends a brake call only when the link opens and the state gives the effect asked', () => {
    const idle = guardStatus(config(0n, c), T);
    expect(planBrake(idle, T, 'engage', k[11], p[12])).toMatchObject({ ok: true, reasons: [], next: (T + b) << 1n, step: 'engage' });
    expect(planBrake(idle, T, 'engage', k[10], p[12]).reasons).toEqual(['the link and the pause head do not open the commitment (PausePreimage 9136)']);
    expect(planBrake(idle, T, 'engage', p[11], k[12]).ok).toBe(false);
    expect(planBrake(idle, T, 'engage', k[11], p[11]).ok).toBe(false);
    expect(planBrake(idle, T, 'release', k[11], p[12]).reasons).toEqual(['the brake is not engaged: this call would engage it for 48 h']);
    expect(planBrake(idle, T, 'any', k[11], p[12]).ok).toBe(true);
    const c1 = pauseCommit(p[12], k[11]);
    const on = guardStatus(config((T + b) << 1n, c1), T + 600n);
    expect(planBrake(on, T + 600n, 'engage', k[10], p[12]).reasons).toEqual([`the brake is engaged until unix ${T + b}: this call would release it`]);
    const rel = planBrake(on, T + 600n, 'release', k[10], p[12]);
    expect(rel).toMatchObject({ ok: true, next: (T + 600n) << 1n, step: 'release' });
    expect(rel.notes[0]).toContain(`unix ${T + b}`);
    // the cooldown, exact to the second
    const off = guardStatus(config((T + 600n) << 1n, c1), T + 600n + b - 1n);
    expect(planBrake(off, T + 600n + b - 1n, 'engage', k[10], p[12]).reasons).toEqual([`cooldown until unix ${T + 600n + b}: the call would change nothing and use a link`]);
    expect(planBrake(off, T + 600n + b - 1n, 'any', k[10], p[12])).toMatchObject({ ok: true, step: 'cooldown', next: (T + 600n) << 1n });
    expect(planBrake(off, T + 600n + b, 'engage', k[10], p[12]).ok).toBe(true);
    expect(planBrake(idle, -1n, 'any', k[11], p[12]).reasons).toEqual(['negative clock: BrakeState 9150']);
    // a copy of the call, judged on the same state, gets the same plan: the effect is the state's, not the sender's
    expect(planBrake(idle, T, 'engage', k[11], p[12])).toEqual(planBrake(idle, T, 'engage', k[11], p[12]));
  });

  it('sends a pause call only when the link opens and the toggle goes the way asked', () => {
    const open = guardStatus(config(0n, c), T);
    expect(planPause(open, 'pause', p[11], k[12])).toMatchObject({ ok: true, next: 1n, step: 'pause' });
    expect(planPause(open, 'resume', p[11], k[12]).reasons).toEqual(['deposits are open: this call would pause them']);
    expect(planPause(open, 'pause', k[11], k[12]).reasons).toEqual(['the link and the brake head do not open the commitment (PausePreimage 9136)']);
    const shut = guardStatus(config(1n, c), T);
    expect(planPause(shut, 'pause', p[11], k[12]).reasons).toEqual(['deposits are already paused: this call would resume them']);
    expect(planPause(shut, 'resume', p[11], k[12])).toMatchObject({ ok: true, next: 0n, step: 'resume' });
  });

  it('converts only a plain head, on a devnet build that has the instruction', () => {
    const legacy = guardStatus(config(1n, p[12]), T);
    const dev = { convert: true, mainnet: false };
    expect(planConvert(legacy, p[11], k[12], dev)).toMatchObject({ ok: true, step: 'convert', next: 1n });
    expect(planConvert(legacy, p[11], k[12], { convert: true, mainnet: true }).ok).toBe(false);
    expect(planConvert(legacy, p[11], k[12], { convert: false, mainnet: false }).reasons).toEqual(['the deployed program has no vp_pause_convert']);
    expect(planConvert(legacy, p[10], k[12], dev).reasons).toEqual(['the link does not open a plain head (already converted, or another chain)']);
    expect(planConvert(legacy, p[11], p[12], dev).reasons).toEqual(['the brake head is a link of the pause chain']);
    const done = guardStatus(config(1n, pauseCommit(p[11], k[12])), T);
    expect(planConvert(done, p[10], k[12], dev).ok).toBe(false);
  });

  it('tells the program build by its log strings', () => {
    const enc = (s: string) => new TextEncoder().encode(`\0\0ELF ${s} \0`);
    expect(brakeBuildOf(enc('Instruction: VpPause'))).toBe('none');
    expect(brakeBuildOf(enc('Instruction: VpBrake ... value pool: spends stopped by the emergency brake until its end slot'))).toBe('slots');
    expect(brakeBuildOf(enc('Instruction: VpBrake ... value pool: spends stopped by the emergency brake until its end time'))).toBe('seconds');
    expect(brakeBuildOf(enc('Instruction: VpBrake ... until its end time ... vp_brake: cooldown until '))).toBe('d7');
    expect(hasConvert(enc('Instruction: VpPauseConvert'))).toBe(true);
    expect(hasConvert(enc('Instruction: VpPause'))).toBe(false);
  });
});
