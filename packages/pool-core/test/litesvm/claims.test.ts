/**
 * Claims on the real programs (founder 2026-10-04 points 1, 23, 24; "le plus important ce sont les claims"): the
 * real zk_shielded and verifier v2 .so files on litesvm, the real v2 wasm prover, our relayer and mirror behind
 * their handlers. A link payment is bound to the payee's Solana key: another key is refused, the bound key claims,
 * the payer takes back an unclaimed one only after its expiry. The adversarial receiver (principal goal (d)) runs
 * on exactly what the payee synced.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Keypair, PublicKey } from '@solana/web3.js';
import { createPrivateKey, sign as edSign } from 'node:crypto';
import { createStyxWallet } from '../../src/wallet.js';
import { createProverClient, inlineBackend } from '../../src/prover/client.js';
import { handleMirror, handleRelay } from '../../src/server/handlers.js';
import { httpMirror, httpRelayer, type FetchLike } from '../../src/transport/http.js';
import { MemoryMedium, MemoryStore } from '../../src/vault.js';
import { pdas, ZK_SHIELDED } from '../../src/chain/ix.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { attackReceiverView } from '../../src/adversary.js';
import { w } from '../fixture.js';
import { ERA, startWorld, type World } from './world.js';

let W: World;
/** relay submissions (POST) every wallet of this file has made */
let relayPosts = 0;
const SOL = 1_000_000_000n;

function wallet() {
  const fetchFn: FetchLike = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === '/api/v2/relay' && init?.method === 'POST') relayPosts++;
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
const blind = () => randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b));
const keyOf = (k: Keypair) => createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(k.secretKey.subarray(0, 32))]), format: 'der', type: 'pkcs8' });
const signerOf = (k: Keypair) => ({ publicKey: k.publicKey.toBase58(), signMessage: async (m: Uint8Array) => new Uint8Array(edSign(null, m, keyOf(k))) });

beforeAll(async () => { W = await startWorld({ alt: true, claims: true }); }, 120_000);
afterAll(async () => { await W?.close(); });

describe('claims on the real programs (litesvm)', () => {
  it('a link bound to the payee key: another key is refused, the bound key claims, the payer list shows it claimed; an unclaimed link is taken back only after its expiry; the receiver finds no link to the payer', async () => {
    const A = wallet(); const B = wallet();
    await A.create(); await B.create();
    const oneTime = await fund(3_000_000_000);
    await A.deposit(2n * SOL, { address: oneTime.publicKey.toBase58(), sendDeposit: (door, x) => W.depositAs(oneTime, door, x) });
    await A.vault().restoreTest();
    // the crowd deposits after A, each a few seconds apart (block times differ on a real chain; equal times would let
    // the recency attacker's arbitrary tie order decide)
    for (let i = 0; i < 25; i++) { await W.warp(8); await W.depositAs(await fund(1_000_000_000), 500_000_000n, blind()); }
    await W.crank();
    await W.checkpoint(); await W.checkpoint(); await W.checkpoint();
    await A.sync(); await B.sync();
    await A.vault().restoreTest();

    // link payment of 0.25 SOL bound to bob's key
    const bob = Keypair.generate();
    const plan = A.planPayment({ to: { kind: 'claim', pkB: bob.publicKey.toBase58() }, amountLamports: 250_000_000n });
    expect(plan.route.route).toBe('v2');
    expect(plan.guard.verdict).toBe('send');
    const before = W.shim.landed.length;
    const res = await A.send(await A.prepare(plan), { waitLandingMs: 120_000 });
    expect(res.claimLink).toMatch(/^styx-claim:/);
    const flow = W.shim.landed.slice(before);
    expect(flow.every((l) => l.ok)).toBe(true);
    // the amount never appears in the pool transaction
    expect(flow.filter((l) => l.keys.includes(ZK_SHIELDED.toBase58())).at(-1)!.logs.join(' ')).not.toContain('250000000');
    await W.crank(); await W.checkpoint(); await W.checkpoint();
    await A.sync(); await B.sync();
    await A.vault().restoreTest();

    await expect(B.claim(res.claimLink!, signerOf(Keypair.generate()))).rejects.toThrow();
    const c = await B.claim(res.claimLink!, signerOf(bob), { waitLandingMs: 60_000 });
    expect(c.attempts).toBe(1);
    await W.crank(); await W.checkpoint();
    await A.sync(); await B.sync();
    expect(B.balance().v2.lamports).toBe(250_000_000n - plan.fee);
    expect(A.claimRefunds()).toEqual([expect.objectContaining({ lamports: 250_000_000n, wallet: bob.publicKey.toBase58(), claimed: true, refunded: false })]);

    // the adversarial receiver on exactly what bob's wallet synced: amount, landing time, every deposit's funder
    const evs = B.replica.events;
    const deps = evs.filter((e) => e.kind === 'deposit').map((e) => (e.kind === 'deposit' ? { address: new PublicKey(e.meta.feePayer).toBase58(), door: e.log.door, time: e.meta.unixTs, g: e.log.tree } : null!));
    const vjs = evs.filter((e) => e.kind === 'vjs');
    const last = vjs[vjs.length - 1];
    if (!last || last.kind !== 'vjs') throw new Error('no payment synced');
    for (const amount of [250_000_000n, 250_000_000n - plan.fee]) {
      const sets = attackReceiverView({ amount, landingTime: last.meta.unixTs, g: 0, kind: 'internal', poolDeposits: deps, params: B.poolParams() });
      expect(sets.length).toBeGreaterThan(0);
      const links = sets.filter((s) => s.addresses.length < 20 && s.addresses.includes(oneTime.publicKey.toBase58()));
      expect(links, JSON.stringify(links.map((l) => l.attacker))).toEqual([]);
    }
    const held = JSON.stringify(B.vault().all(), (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    expect(held.includes(oneTime.publicKey.toBase58())).toBe(false);

    // an unclaimed link with a short expiry: refused before it, taken back after it
    const carol = Keypair.generate();
    const plan2 = A.planPayment({ to: { kind: 'claim', pkB: carol.publicKey.toBase58(), expiresInSlots: 1_500 }, amountLamports: 100_000_000n });
    expect(plan2.guard.verdict).toBe('send');
    await A.send(await A.prepare(plan2), { waitLandingMs: 120_000 });
    await W.crank(); await W.checkpoint();
    await A.sync();
    await A.vault().restoreTest();
    const open = A.claimRefunds().find((r) => r.lamports === 100_000_000n)!;
    expect(open).toMatchObject({ landed: true, claimed: false, refunded: false });
    await expect(A.refundClaim(open.id)).rejects.toThrow(/expiry/);
    const balBefore = A.balance().v2.lamports;
    for (let i = 0; i < 5; i++) await W.checkpoint();
    await A.sync();
    const back = await A.refundClaim(open.id, { waitLandingMs: 120_000 });
    expect(back.attempts).toBe(1);
    await W.crank(); await W.checkpoint();
    await A.sync();
    expect(A.claimRefunds().find((r) => r.id === open.id)).toMatchObject({ refunded: true });
    expect(A.balance().v2.lamports).toBe(balBefore + 100_000_000n - plan2.fee);
    // a second take-back is refused on the device: nothing reaches the relayer (verify:integrate r1, mutant W8)
    const postsBefore = relayPosts;
    expect(postsBefore).toBeGreaterThan(0);
    const again = await A.refundClaim(open.id).catch((e: unknown) => e);
    expect((again as { name?: string }).name).toBe('PlanError');
    expect((again as { code?: string }).code).toBe('refunded');
    expect(relayPosts).toBe(postsBefore);
  }, 1_800_000);
});
