/**
 * WP10c (founder point 45, item 7): a flood of 50 valid flows on ONE operator buffer (litesvm, real programs, real
 * prover). Every flow waits in the queue for the buffer, the client sees its position, all 50 land in the order they
 * were accepted with zero failed transactions, and at the end the float is back: the buffer is free with its rent
 * untouched, no reservation is left, and the relayer key moved by exactly what it earned minus what it paid.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PublicKey } from '@solana/web3.js';
import { pdas } from '../../src/chain/ix.js';
import { decodeLease, reservationPda } from '../../src/chain/operator.js';
import { decodeSubmission } from '../../src/relayer/submission.js';
import { decodeStatement } from '../../src/vjs.js';
import { handleRelay } from '../../src/server/handlers.js';
import { jobIdOf, POW_LIMIT_KEY } from '../../src/relayer/index.js';
import { F, KAPPA } from '../../src/constants.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { ERA, startWorld, type World } from './world.js';
import { fund, makeWallet, walletWithNote } from './wallets.js';

const N = 50;
let W: World;
const bal = async (k: PublicKey) => BigInt((await W.bridge.get(k))?.lamports ?? 0);

beforeAll(async () => { W = await startWorld({ operatorBuffers: 1, svc: { abuse: { maxQueued: 64 } } }); }, 300_000);
afterAll(async () => { await W?.close(); });

describe('WP10c flood on one operator buffer (litesvm)', () => {
  it(`${N} valid flows: queued for the one buffer, all land in order, zero failed transactions, the float back at the end`, async () => {
    const bodies: Uint8Array[] = [];
    const senders = [];
    for (let i = 0; i < N; i++) senders.push(await walletWithNote(W, 500_000_000n, { onRelay: (b) => { bodies.push(b); return false; } }));
    for (let i = 0; i < 25; i++) {
      const k = await fund(W, 1_000_000_000);
      await W.depositAs(k, 500_000_000n, randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b)));
    }
    await W.crank(); await W.checkpoint(); await W.checkpoint(); await W.checkpoint();
    const t0 = Date.now();
    for (const A of senders) {
      // one receiver per payment (a receiver past its backup threshold refuses new notes until backed up)
      const B = makeWallet(W); await B.create();
      await A.sync();
      const amt = 100_000_000n;
      const req = await B.createRequest({ amountLamports: amt });
      const pp = await A.prepare(A.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: amt }));
      const n = bodies.length;
      void A.send(pp, { waitLandingMs: 3_600_000 }).catch(() => {}); // held: no wallet retry re-proves meanwhile
      while (bodies.length === n) await new Promise((r) => setTimeout(r, 20));
    }
    console.log(`[flood] ${N} proofs made in ${Date.now() - t0} ms`);
    expect(bodies.length).toBe(N);
    const buf = W.operatorBuffers[0];
    const buf0 = await bal(buf);
    const start = await bal(W.relayerKey.publicKey);
    const landedBefore = W.shim.landed.length;
    const ids = bodies.map((b) => jobIdOf(decodeSubmission(b).statement));
    const sts = bodies.map((b) => decodeStatement(decodeSubmission(b).statement));
    // the flood: every body accepted back to back
    const t1 = Date.now();
    // as on the worker with the proof of work on: the direct path's one bucket (ipMode 'none'), 600 per window
    for (const b of bodies) await handleRelay(W.svc.relayer, W.svc.submitter, { method: 'POST', ip: POW_LIMIT_KEY, body: b });
    // the accepted job is marked once its cheap checks ran (detached from the ack)
    for (let t = 0; t < 2_400 && W.svc.relayer.status(ids[N - 1]).state === 'unknown'; t++) await new Promise((r) => setTimeout(r, 25));
    const last = W.svc.relayer.status(ids[N - 1]);
    console.log(`[flood] after the flood, the last job: ${JSON.stringify(last)}`);
    expect(last.state === 'queued' ? last.position! : 0).toBeGreaterThan(1);
    // the landing order, read from the status the client sees (one buffer: the flows land seconds apart)
    const landedAt: string[] = [];
    let polling = true;
    const poll = (async () => { while (polling) { for (const id of ids) if (!landedAt.includes(id) && W.svc.relayer.status(id).state === 'landed') landedAt.push(id); await new Promise((r) => setTimeout(r, 10)); } })();
    await W.svc.relayer.idle();
    polling = false; await poll;
    for (const id of ids) if (!landedAt.includes(id) && W.svc.relayer.status(id).state === 'landed') landedAt.push(id);
    console.log(`[flood] ${N} flows landed in ${Date.now() - t1} ms`);
    const bad = ids.map((id, i) => ({ i, s: W.svc.relayer.status(id) })).filter((x) => x.s.state !== 'landed');
    if (bad.length) console.log(`[flood] not landed: ${JSON.stringify(bad)} | relayer: ${W.relayerLog.filter((l) => /fail|refus|shed|error|retry/.test(l)).slice(0, 12).join(' || ')}`);
    for (const id of ids) expect(W.svc.relayer.status(id).state).toBe('landed');
    const mine = W.shim.landed.slice(landedBefore);
    expect(mine.filter((l) => !l.ok).length).toBe(0);
    // the order: the order of acceptance
    expect(landedAt).toEqual(ids);
    // the float back: buffer free with its rent, no reservation left, the key net = earned - fees >= 0
    expect(decodeLease((await W.bridge.get(pdas.lease(buf)))!.data)!.leased).toBe(false);
    expect(await bal(buf)).toBe(buf0);
    for (const st of sts) for (const nf of [st.nf1, st.nf2]) expect(await W.bridge.get(reservationPda(ERA, nf))).toBeNull();
    const rk = W.relayerKey.publicKey.toBase58();
    const fees = mine.filter((l) => l.keys[0] === rk).reduce((s, l) => s + BigInt(l.fee), 0n);
    const earned = BigInt(N) * (F - 2n * KAPPA);
    const end = await bal(W.relayerKey.publicKey);
    console.log(`[flood] relayer: start ${start}, end ${end}, earned ${earned}, fees ${fees} over ${mine.filter((l) => l.keys[0] === rk).length} transactions`);
    // the CU of every instruction of these flows (the largest top-level consumption per instruction name)
    const cu: Record<string, number> = {};
    for (const l of mine) {
      const names = l.logs.filter((x) => x.startsWith('Program log: Instruction: ')).map((x) => x.slice(26));
      const used = Math.max(0, ...l.logs.map((x) => /^Program \w+ consumed (\d+) of/.exec(x)).filter(Boolean).map((m) => Number(m![1])));
      const k = names.join('+') || 'none';
      cu[k] = Math.max(cu[k] ?? 0, used);
    }
    console.log(`[flood] CU max by instruction ${JSON.stringify(cu)}`);
    // the WP6 margin rule on the worst fragment of these 50 flows (400 verify_fragment): x1.46 under 1,399,850 = 958,801
    expect(cu.VerifyFragment).toBeLessThanOrEqual(958_801);
    // the relayer's stage PDA (4,096 bytes), made once by its first vp_stage_write: a fixed account of the key
    const stageRent = BigInt((await W.bridge.get(pdas.stage(W.relayerKey.publicKey)))?.lamports ?? 0);
    console.log(`[flood] stage PDA rent ${stageRent} (made once by the first flow, kept)`);
    expect(end - start).toBe(earned - fees - stageRent);
    expect(earned - fees).toBeGreaterThanOrEqual(0n);
  }, 3_600_000);
});
