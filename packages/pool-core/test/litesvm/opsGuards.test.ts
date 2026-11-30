/**
 * ops-3 (2026-11-04): the client side of D7 (chain/brake.ts) against the real zk_shielded build of feat/spend-brake
 * on litesvm (tools/litesvm-bridge): the era is opened with pauseCommit of two chains made here, every vp_pause,
 * vp_brake and vp_pause_convert is encoded by brake.ts, and the TS port of the state machine (brakeStep) must predict
 * the program's C_PAUSED word, to the bit, at every time tried, including the exact boundaries and seeded random
 * states. P01_LITESVM_BRIDGE and P01_ZK_SO (a D7 build) are required: the suite never skips.
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Keypair, type TransactionInstruction } from '@solana/web3.js';
import { Bridge, setUpgradeAuthority, type ExecResult } from './shim.js';
import { createOwned, cptableBytes, launchParams, QUEUE_BYTES, vpInitEra } from '../../src/chain/admin.js';
import { pdas, ZK_SHIELDED } from '../../src/chain/ix.js';
import { u64le } from '../../src/felt.js';
import {
  BRAKE_SECS, brakeBuildOf, brakeStep, C_PAUSE_HEAD, C_PAUSED, guardStatus, headsAfter, heads, nextLinkIn, opens, pauseCommit,
  planBrake, planPause, vpBrake, vpPause, vpPauseConvert,
} from '../../src/chain/brake.js';

const need = (n: string) => { const v = process.env[n]; if (!v) throw new Error(`${n} is required (the litesvm suite never skips)`); return v; };
const sha = (b: Uint8Array) => Uint8Array.from(createHash('sha256').update(b).digest());
const chainOf = (n: number) => { const l = [Uint8Array.from(randomBytes(32))]; while (l.length < n) l.push(sha(l[l.length - 1])); return l; };
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
/** a 2026 clock: the unix_timestamp devnet checkpoint row 8,715 recorded (read 2026-11-03) */
const T2026 = 1_793_746_844;
const B = Number(BRAKE_SECS);

let bridge: Bridge;
const op = Keypair.generate();
const cfg = pdas.config(0n);
const pause = chainOf(400);
const brake = chainOf(400);
// the heads now: indices into the chains (head = the last link)
let pi = pause.length - 1;
let bi = brake.length - 1;

const exec = (ixs: TransactionInstruction[]): Promise<ExecResult> => bridge.call<ExecResult>('exec', {
  payer: op.publicKey.toBase58(),
  ixs: ixs.map((ix) => ({ p: ix.programId.toBase58(), a: ix.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]), d: Buffer.from(ix.data).toString('base64') })),
});
const must = async (ixs: TransactionInstruction[], what: string) => {
  const r = await exec(ixs);
  if (!r.ok) throw new Error(`${what}: ${r.err}\n${r.logs.slice(-6).join('\n')}`);
  return r;
};
const config = async () => (await bridge.get(cfg))!.data;
let slotN = 20_000;
/** the clock where a case needs it; the slot only moves forward (the brake reads the unix time, never the slot) */
const setClock = (unix: number) => bridge.call('clock_set', { slot: (slotN += 10), unix });
const setWord = async (word: bigint) => {
  const a = (await bridge.get(cfg))!;
  const d = Uint8Array.from(a.data);
  d.set(u64le(word), C_PAUSED);
  await bridge.call('set_account', { key: cfg.toBase58(), lamports: a.lamports, owner: a.owner, data: Buffer.from(d).toString('base64') });
};
const customCode = (r: ExecResult) => Number(/Custom\((\d+)\)/.exec(r.err ?? '')?.[1] ?? -1);

beforeAll(async () => {
  const build = brakeBuildOf(readFileSync(need('P01_ZK_SO')));
  if (build !== 'd7') throw new Error(`P01_ZK_SO is a "${build}" build: this suite needs the D7 build of feat/spend-brake (28e65822 or later)`);
  bridge = new Bridge(need('P01_LITESVM_BRIDGE'));
  await bridge.call('add_program', { program: ZK_SHIELDED.toBase58(), path: need('P01_ZK_SO') });
  await bridge.call('airdrop', { to: op.publicKey.toBase58(), lamports: 100_000_000_000 });
  await setUpgradeAuthority(bridge, ZK_SHIELDED, op.publicKey); // S1/N1: era 0 opens under the upgrade authority
  await setClock(T2026);
  const q = Keypair.generate();
  const c = Keypair.generate();
  const rent = async (n: number) => (await bridge.call<{ lamports: number }>('rent', { len: n })).lamports;
  await must([createOwned(op.publicKey, q.publicKey, QUEUE_BYTES, await rent(QUEUE_BYTES)), createOwned(op.publicKey, c.publicKey, cptableBytes(64), await rent(cptableBytes(64)))], 'create queue and checkpoint table');
  await must([vpInitEra(op.publicKey, 0n, launchParams({ E: 750n }), pauseCommit(pause[pi], brake[bi]), 64, q.publicKey, c.publicKey)], 'vp_init_era');
}, 120_000);
afterAll(() => bridge?.close());

describe('D7 on the real program', () => {
  it('opens the era with the commitment of two chains made here, and reads it back', async () => {
    const st = guardStatus(await config(), BigInt(T2026));
    expect(hex(st.commitment)).toBe(hex(pauseCommit(pause[pi], brake[bi])));
    expect(st.word).toBe(0n);
    expect(st.pDelay).toBe(1_209_600n);
    expect(st.pendingAt).toBe(0n);
    expect(nextLinkIn('pause', pause, brake[bi], st.commitment)).toEqual({ index: pi - 1, link: pause[pi - 1] });
    expect(nextLinkIn('brake', brake, pause[pi], st.commitment)).toEqual({ index: bi - 1, link: brake[bi - 1] });
  });

  it('vp_pause toggles with the pause link and the brake head; crossed links and stale heads are refused', async () => {
    const st = guardStatus(await config(), BigInt(T2026));
    expect(planPause(st, 'pause', pause[pi - 1], brake[bi]).ok).toBe(true);
    expect(customCode(await exec([vpPause(op.publicKey, 0n, brake[bi - 1], brake[bi])]))).toBe(9136);
    expect(customCode(await exec([vpPause(op.publicKey, 0n, pause[pi - 1], brake[bi - 1])]))).toBe(9136);
    const ix = vpPause(op.publicKey, 0n, pause[pi - 1], brake[bi]);
    const r = await must([ix], 'vp_pause');
    pi -= 1;
    const after = guardStatus(await config(), BigInt(T2026));
    expect(after.depositsPaused).toBe(true);
    const h = headsAfter(ix.data)!;
    expect(hex(pauseCommit(h.pauseHead, h.brakeHead))).toBe(hex(after.commitment));
    expect(heads('pause', pause[pi], brake[bi], after.commitment)).toBe(true);
    console.log(`[cu] vp_pause ${r.cu}`);
    await must([vpPause(op.publicKey, 0n, pause[pi - 1], brake[bi])], 'vp_pause resume');
    pi -= 1;
    expect(guardStatus(await config(), BigInt(T2026)).depositsPaused).toBe(false);
  });

  it('vp_brake: the TS port predicts the program word to the bit, boundaries and seeded random states', async () => {
    const T = BigInt(T2026);
    const b = BRAKE_SECS;
    // (word before, clock): never engaged, engaged, at the end, in the cooldown, at its end, with the deposit bit
    const cases: [bigint, bigint][] = [
      [0n, T], [((T + b) << 1n), T + 10n], [((T + b) << 1n), T + b - 1n], [((T + b) << 1n), T + b],
      [(T << 1n), T + b - 1n], [(T << 1n), T + b], [(T << 1n) | 1n, T + 5n], [((T + b) << 1n) | 1n, T],
      [1n, T], [0n, 1n],
    ];
    let seed = 0x5eed_2026n;
    const rnd = (m: bigint) => { seed = (seed * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n); return seed % m; };
    for (let k = 0; k < 40; k++) {
      const now = T + rnd(10n * b);
      const end = rnd(3n) === 0n ? 0n : now - 3n * b + rnd(5n * b);
      cases.push([(end << 1n) | rnd(2n), now]);
    }
    const seen = new Set<string>();
    for (const [word, now] of cases) {
      await setWord(word);
      await setClock(Number(now));
      const st = guardStatus(await config(), now);
      const want = brakeStep(word, now)!;
      const plan = planBrake(st, now, 'any', brake[bi - 1], pause[pi]);
      expect(plan.ok, plan.reasons.join('; ')).toBe(true);
      const r = await must([vpBrake(op.publicKey, 0n, brake[bi - 1], pause[pi])], `vp_brake at ${now} on ${word}`);
      bi -= 1;
      const got = guardStatus(await config(), now);
      expect(got.word, `word ${word} at ${now}`).toBe(want.next);
      expect(heads('brake', brake[bi], pause[pi], got.commitment)).toBe(true);
      const line = want.step === 'engage' ? `vp_brake: engaged until ${want.next >> 1n}` : want.step === 'release' ? `vp_brake: released at ${now}` : `vp_brake: cooldown until ${(word >> 1n) + b}, no change`;
      expect(r.logs.some((l) => l.includes(line)), `${line}\n${r.logs.join('\n')}`).toBe(true);
      if (!seen.has(want.step)) console.log(`[cu] vp_brake ${want.step} ${r.cu}`);
      seen.add(want.step);
    }
    expect([...seen].sort()).toEqual(['cooldown', 'engage', 'release']);
  });

  it('a copy of a call lands with the effect its holder meant, and the holder\'s own call is then refused', async () => {
    const now = T2026 + 9 * B;
    await setWord(0n);
    await setClock(now);
    const st = guardStatus(await config(), BigInt(now));
    const plan = planBrake(st, BigInt(now), 'engage', brake[bi - 1], pause[pi]);
    expect(plan.ok).toBe(true);
    const thief = Keypair.generate();
    await bridge.call('airdrop', { to: thief.publicKey.toBase58(), lamports: 1_000_000_000 });
    await must([vpBrake(thief.publicKey, 0n, brake[bi - 1], pause[pi])], 'the copy');
    expect(customCode(await exec([vpBrake(op.publicKey, 0n, brake[bi - 1], pause[pi])]))).toBe(9136);
    expect(guardStatus(await config(), BigInt(now)).word).toBe(plan.next);
    bi -= 1;
    // a stale pause head reveals the next link without using it; the plan now says what anyone landing it gets
    const r = await exec([vpBrake(op.publicKey, 0n, brake[bi - 1], pause[pi + 1])]);
    expect(customCode(r)).toBe(9136);
    const st2 = guardStatus(await config(), BigInt(now + 60));
    expect(opens('brake', brake[bi - 1], pause[pi], st2.commitment)).toBe(true);
    expect(planBrake(st2, BigInt(now + 60), 'release', brake[bi - 1], pause[pi]).ok).toBe(true);
    expect(planBrake(st2, BigInt(now + 60), 'engage', brake[bi - 1], pause[pi]).reasons[0]).toContain('would release it');
  });

  it('vp_pause_convert: a plain head moves to the commitment once, signed by the config authority', async () => {
    // a config as the code before D7 wrote it: the plain head of one shared chain
    const old = chainOf(20);
    const a = (await bridge.get(cfg))!;
    const d = Uint8Array.from(a.data);
    d.set(old[19], C_PAUSE_HEAD);
    await bridge.call('set_account', { key: cfg.toBase58(), lamports: a.lamports, owner: a.owner, data: Buffer.from(d).toString('base64') });
    const bh = brake[bi];
    const stranger = Keypair.generate();
    await bridge.call('airdrop', { to: stranger.publicKey.toBase58(), lamports: 1_000_000_000 });
    expect(customCode(await exec([vpPauseConvert(stranger.publicKey, 0n, old[18], bh)]))).toBe(9139);
    const r = await must([vpPauseConvert(op.publicKey, 0n, old[18], bh)], 'vp_pause_convert');
    console.log(`[cu] vp_pause_convert ${r.cu}`);
    const st = guardStatus(await config(), BigInt(T2026));
    expect(hex(st.commitment)).toBe(hex(pauseCommit(old[18], bh)));
    expect(customCode(await exec([vpPauseConvert(op.publicKey, 0n, old[17], bh)]))).toBe(9136);
    expect(nextLinkIn('pause', old, bh, st.commitment)).toEqual({ index: 17, link: old[17] });
    await must([vpPause(op.publicKey, 0n, old[17], bh)], 'vp_pause after the move');
  });
});

