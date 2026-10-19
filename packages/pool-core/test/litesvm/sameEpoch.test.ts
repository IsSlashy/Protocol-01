/**
 * WP10 devnet finding (run-live-2c, 2026-10-04): the third flow failed with 9123 (LowLeafChanged) because our
 * relayer built the nullifier witness from the mirror's completed epochs only, so a VJS landed earlier in the
 * same epoch was missing from its model. Here two payments land back to back in one epoch, no warp between.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import { createStyxWallet } from '../../src/wallet.js';
import { createProverClient, inlineBackend } from '../../src/prover/client.js';
import { handleMirror, handleRelay } from '../../src/server/handlers.js';
import { httpMirror, httpRelayer, type FetchLike } from '../../src/transport/http.js';
import { MemoryMedium, MemoryStore } from '../../src/vault.js';
import { pdas, ZK_SHIELDED } from '../../src/chain/ix.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { w } from '../fixture.js';
import { E, ERA, SLOT0, startWorld, type World } from './world.js';

let W: World;

function wallet() {
  const fetchFn: FetchLike = async (url, init) => {
    const u = new URL(url);
    const r = u.pathname === '/api/v2/relay'
      ? await handleRelay(W.svc.relayer, W.svc.submitter, { method: init?.method ?? 'GET', ip: '203.0.113.9', body: init?.body })
      : await handleMirror(W.svc.mirror, u.searchParams);
    const b = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body;
    return { ok: r.status === 200, status: r.status, arrayBuffer: async () => b.slice().buffer, json: async () => JSON.parse(new TextDecoder().decode(b)) };
  };
  return createStyxWallet({
    w, storage: new MemoryStore(), media: [new MemoryMedium('usb')], mirror: httpMirror('https://styx.test', fetchFn), relayer: httpRelayer('https://styx.test', fetchFn),
    prover: createProverClient(inlineBackend(w)), chain: W.chain(), pool: { config: pdas.config(ERA).toBytes(), deployment: ZK_SHIELDED.toBytes() }, now: () => W.unix,
  });
}

async function fund(lamports: number): Promise<Keypair> {
  const k = Keypair.generate();
  await W.bridge.call('airdrop', { to: k.publicKey.toBase58(), lamports });
  return k;
}

beforeAll(async () => { W = await startWorld(); }, 120_000);
afterAll(async () => { await W?.close(); });

describe('two payments in one epoch (litesvm, real programs)', () => {
  it('the second flow lands at its first attempt: the relayer witness includes the VJS landed earlier in the open epoch', async () => {
    const A = wallet(); const C = wallet(); const B = wallet();
    await A.create(); await C.create(); await B.create();
    for (const x of [A, C]) {
      const k = await fund(2_000_000_000);
      await x.deposit(1_000_000_000n, { address: k.publicKey.toBase58(), sendDeposit: (door, d) => W.depositAs(k, door, d) });
    }
    for (let i = 0; i < 25; i++) {
      const k = await fund(1_000_000_000);
      await W.depositAs(k, 500_000_000n, randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b)));
    }
    await W.crank();
    await W.checkpoint(); await W.checkpoint(); await W.checkpoint();
    await A.sync(); await C.sync();
    const relayerBefore = (await W.bridge.get(W.relayerKey.publicKey))!.lamports;
    const pay = async (x: ReturnType<typeof wallet>) => {
      const req = await B.createRequest({ amountLamports: 200_000_000n });
      const p = x.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 200_000_000n });
      expect(p.guard.verdict).toBe('send');
      return x.send(await x.prepare(p), { waitLandingMs: 60_000 });
    };
    const r1 = await pay(A);
    expect(r1.attempts).toBe(1);
    const before = W.shim.landed.length;
    const r2 = await pay(C).catch((e) => { console.log(`[litesvm] relayer: ${W.relayerLog.slice(-6).join(' | ').slice(0, 800)}`); throw e; });
    const bad = W.shim.landed.slice(before).filter((l) => !l.ok);
    if (bad.length) console.log(`[litesvm] failed: ${bad.map((l) => l.err + ' ' + l.logs.slice(-3).join(' / ')).join(' || ').slice(0, 1200)}`);
    expect(bad.length).toBe(0);
    expect(r2.attempts).toBe(1);
    // no per-flow buffer left behind: the relayer is down far less than one buffer's rent (about 1.23 SOL here)
    const relayerAfter = (await W.bridge.get(W.relayerKey.publicKey))!.lamports;
    console.log(`[litesvm] relayer cost of the two flows: ${relayerBefore - relayerAfter} lamports`);
    expect(relayerBefore - relayerAfter).toBeLessThan(100_000_000);
  }, 900_000);

  it('WP10 devnet finding (run-live-4m): a discreet send is released by the service at its slot and lands', async () => {
    const A = wallet(); const B = wallet();
    await A.create(); await B.create();
    const k = await fund(2_000_000_000);
    await A.deposit(1_000_000_000n, { address: k.publicKey.toBase58(), sendDeposit: (door, d) => W.depositAs(k, door, d) });
    for (let i = 0; i < 25; i++) {
      const c = await fund(1_000_000_000);
      await W.depositAs(c, 500_000_000n, randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b)));
    }
    await W.crank();
    await W.checkpoint(); await W.checkpoint(); await W.checkpoint();
    // the newest checkpoint half way into its epoch, then that epoch completes: the wallet sees it before t_lo + E
    await W.warp(375); await W.checkpoint();
    const tLo = W.slot;
    await W.warp(SLOT0 + (Math.floor((tLo - SLOT0) / E) + 1) * E - W.slot);
    await A.sync();
    const req = await B.createRequest({ amountLamports: 150_000_000n });
    const p = A.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 150_000_000n });
    const sent = A.send(await A.prepare(p), { mode: 'discreet', waitLandingMs: 120_000 });
    // I1 2026-10-19: the relayer counts a stored discreet send, it no longer logs it
    for (let i = 0; i < 200 && W.svc.relayer.counters().discreet.stored < 1; i++) await new Promise((r) => setTimeout(r, 100));
    expect(W.svc.relayer.counters().discreet.stored).toBe(1);
    // the end of the discreet window: every release slot has come. WP10c: the window now ends the precheck headroom
    // (150 slots) before t_hi = t_lo + W (3E = 2,250), so that a release always passes the precheck at its slot
    await W.warp(tLo + 2_250 - 150 - W.slot);
    const r = await sent;
    expect(r.attempts).toBe(1);
  }, 900_000);
});
