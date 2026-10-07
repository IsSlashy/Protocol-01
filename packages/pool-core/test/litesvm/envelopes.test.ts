/**
 * Monthly envelopes on the real programs (founder decisions 88 to 94, 2026-10-07): the real zk_shielded and verifier
 * v2 .so files on litesvm, the real v2 wasm prover, our relayer and mirror behind their handlers, the claims switch
 * on. A subscriber creates envelopes; takes one back before its due slot (rb 0); a third wallet (our relayer's) draws
 * one from its due slot to the merchant's static address with the merchant key's signature (rb 1, PK = that key);
 * the subscriber takes back from t_due + G one nobody drew (rb 2). A draw signed by another key and a draw of an
 * envelope already taken back never land. Prints the CU of every transaction kind of these flows.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Keypair, PublicKey } from '@solana/web3.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { createStyxWallet } from '../../src/wallet.js';
import { createProverClient, inlineBackend } from '../../src/prover/client.js';
import { handleMirror, handleRelay } from '../../src/server/handlers.js';
import { httpMirror, httpRelayer, type FetchLike } from '../../src/transport/http.js';
import { MemoryMedium, MemoryStore } from '../../src/vault.js';
import { pdas, VERIFIER_V2, ZK_SHIELDED } from '../../src/chain/ix.js';
import { platformCsprng } from '../../src/rng.js';
import { freshNoteSecrets, type OwnNote } from '../../src/notes.js';
import { ENVELOPE_GRACE_SLOTS } from '../../src/constants.js';
import { NoteHashes } from '../../src/hashes.js';
import { pkLimbs } from '../../src/vjs.js';
import { w } from '../fixture.js';
import { ERA, startWorld, type World } from './world.js';

let W: World;
const h = new NoteHashes(w);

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

/** the top-level CU of each transaction landed since `from`: verifier transactions and the pool transaction */
function cuSince(from: number): { verifier: number; pool: number; failed: number } {
  let verifier = 0; let pool = 0; let failed = 0;
  for (const l of W.shim.landed.slice(from)) {
    if (!l.ok) { failed++; continue; }
    const top = l.logs.filter((x) => /^Program \w+ consumed \d+ of/.test(x)).map((x) => ({ id: x.split(' ')[1], cu: Number(/consumed (\d+) of/.exec(x)![1]) }));
    for (const t of top) {
      if (t.id === VERIFIER_V2.toBase58()) verifier = Math.max(verifier, t.cu);
      if (t.id === ZK_SHIELDED.toBase58() && l.logs.some((x) => x.includes('Program data:'))) pool = Math.max(pool, t.cu);
    }
  }
  return { verifier, pool, failed };
}

// the era starts past G, so an envelope already past its grace fits (a warp would leave thousands of empty epochs)
beforeAll(async () => { W = await startWorld({ alt: true, claims: true, slot0: Number(ENVELOPE_GRACE_SLOTS) + 200_000 }); }, 120_000);
afterAll(async () => { await W?.close(); });

describe('monthly envelopes on the real programs (litesvm)', () => {
  it('create, take back before t_due, a relayer draw signed by the merchant, a grace take-back; the refusals never land', async () => {
    const S = wallet(); const R = wallet(); const M = wallet();
    await S.create(); await R.create(); await M.create();
    const oneTime = Keypair.generate();
    await W.bridge.call('airdrop', { to: oneTime.publicKey.toBase58(), lamports: 3_000_000_000 });
    await S.deposit(1_000_000_000n, { address: oneTime.publicKey.toBase58(), sendDeposit: (door, x) => W.depositAs(oneTime, door, x) });
    await W.crank(); await W.checkpoint(); await W.checkpoint();
    await S.sync(); await R.sync(); await M.sync();
    const price = 50_000_000n;
    const F = 650_000n;
    const kM = ed25519.utils.randomSecretKey();
    const pkM = ed25519.getPublicKey(kM);
    const sign = async (d: Uint8Array) => ed25519.sign(d, kM);
    const to = { kind: 'static' as const, text: (await M.staticAddress()).text };
    const cu: Record<string, { verifier: number; pool: number }> = {};
    const terms = (tDue: bigint) => {
      const bS = freshNoteSecrets(platformCsprng).beta;
      const oS = S.ownerDigest(0n, bS);
      const { psi, r } = freshNoteSecrets(platformCsprng);
      return { bS, oS, tDue, psi, r, o: h.envOwner(oS, pkLimbs(pkM), tDue) };
    };
    const created: { t: ReturnType<typeof terms>; c: Awaited<ReturnType<typeof S.sendEnvelopeVjs>> }[] = [];
    for (const tDue of [BigInt(W.slot) + 30_000n, BigInt(W.slot) + 4_000n, BigInt(W.slot) - ENVELOPE_GRACE_SLOTS - 10_000n]) {
      const t = terms(tDue);
      const from = W.shim.landed.length;
      const c = await S.sendEnvelopeVjs({ kind: 'create', o: t.o, psi: t.psi, r: t.r, price }, { waitLandingMs: 180_000 });
      const k = cuSince(from);
      expect(k.failed).toBe(0);
      cu.creation = { verifier: Math.max(cu.creation?.verifier ?? 0, k.verifier), pool: Math.max(cu.creation?.pool ?? 0, k.pool) };
      await W.crank(); await W.checkpoint(); await W.checkpoint();
      await S.sync(); await R.sync();
      created.push({ t, c });
    }
    const [far, near, old] = created;
    const env = (x: typeof far, who: 'sub' | 'other'): OwnNote => ({
      id: `env:${S.landingOf(x.c.cm[0])!.idx}`, v: price, a: 0n, kind: 0, okind: 2, d: 0n, beta: who === 'sub' ? x.t.bS : freshNoteSecrets(platformCsprng).beta,
      rho: x.c.nf1, psi: x.t.psi, r: x.t.r, s: x.t.r, cm: x.c.cm[0], idx: S.landingOf(x.c.cm[0])!.idx, g: x.c.g, era: x.c.era, state: 'ready', env: { oS: x.t.oS, pkM, tDue: x.t.tDue },
    });

    // take-back before t_due (rb 0)
    let from = W.shim.landed.length;
    const s0 = S.balance().v2.lamports;
    await S.sendEnvelopeVjs({ kind: 'spend', envelopes: [env(far, 'sub')] }, { waitLandingMs: 180_000 });
    cu.takeBack = cuSince(from);
    await W.crank(); await W.checkpoint(); await W.checkpoint();
    await S.sync();
    expect(S.balance().v2.lamports).toBe(s0 + price - F);

    // the draw before t_due: refused by the builder, nothing sent
    await expect(R.sendEnvelopeVjs({ kind: 'spend', envelopes: [env(near, 'other')], sign, to })).rejects.toThrow(/relation/);
    while (W.slot < Number(near.t.tDue) + 1_000) await W.checkpoint();
    await W.crank(); await W.checkpoint();
    await R.sync(); await M.sync();
    // a draw signed by another key never lands
    from = W.shim.landed.length;
    const other = ed25519.utils.randomSecretKey();
    await expect(R.sendEnvelopeVjs({ kind: 'spend', envelopes: [env(near, 'other')], sign: async (d) => ed25519.sign(d, other), to }, { waitLandingMs: 20_000 })).rejects.toThrow();
    expect(W.shim.landed.slice(from).some((l) => l.ok && l.logs.some((x) => x.includes('Program data:')))).toBe(false);
    // our relayer's wallet draws (rb 1, PK = the merchant's key, its signature): the merchant's address receives P - F
    from = W.shim.landed.length;
    await R.sendEnvelopeVjs({ kind: 'spend', envelopes: [env(near, 'other')], sign, to }, { waitLandingMs: 180_000 });
    cu.draw = cuSince(from);
    await W.crank(); await W.checkpoint(); await W.checkpoint();
    await M.sync(); await R.sync();
    expect(M.balance().v2.lamports).toBe(price - F);
    expect(R.balance().v2.lamports).toBe(0n);

    // the grace take-back (rb 2) of an envelope nobody drew; a draw of it then never lands
    from = W.shim.landed.length;
    const s1 = S.balance().v2.lamports;
    await S.sendEnvelopeVjs({ kind: 'spend', envelopes: [env(old, 'sub')] }, { waitLandingMs: 180_000 });
    cu.graceTakeBack = cuSince(from);
    await W.crank(); await W.checkpoint(); await W.checkpoint();
    await S.sync(); await R.sync();
    expect(S.balance().v2.lamports).toBe(s1 + price - F);
    from = W.shim.landed.length;
    await expect(R.sendEnvelopeVjs({ kind: 'spend', envelopes: [env(old, 'other')], sign, to }, { waitLandingMs: 20_000 })).rejects.toThrow();
    expect(W.shim.landed.slice(from).some((l) => l.ok && l.logs.some((x) => x.includes('Program data:')))).toBe(false);
    console.log(`[envelopes-cu] ${JSON.stringify(cu)}`);
    for (const k of Object.values(cu)) { expect(k.verifier).toBeLessThan(958_802); expect(k.pool).toBeLessThan(958_802); }
  }, 1_800_000);
});
