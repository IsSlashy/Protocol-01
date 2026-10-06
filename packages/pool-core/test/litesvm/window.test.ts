/**
 * WP10c (founder point 51, WP10 diagnosis F5): a window of three checkpoints (W = 3E). A proof made on the newest
 * checkpoint must still land when the crank misses the next checkpoint and drifts (here 2E + 40 slots later, no new
 * checkpoint): with W = 2E that proof had expired (the edge proof refused on devnet); with W = 3E it lands, and a
 * second submission of the same note is refused before any transaction.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pdas } from '../../src/chain/ix.js';
import { decodeSubmission } from '../../src/relayer/submission.js';
import { decodeStatement } from '../../src/vjs.js';
import { handleRelay } from '../../src/server/handlers.js';
import { jobIdOf } from '../../src/relayer/index.js';
import { readU64le } from '../../src/felt.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { E, ERA, startWorld, type World } from './world.js';
import { fund, makeWallet, walletWithNote } from './wallets.js';

let W: World;
beforeAll(async () => { W = await startWorld(); }, 300_000);
afterAll(async () => { await W?.close(); });

describe('checkpoint window of three checkpoints (litesvm)', () => {
  it('the config holds W = 3E; a proof on the newest checkpoint lands 2E + 40 slots later with no checkpoint in between; the same note again costs our relayer nothing', async () => {
    const cfg = (await W.bridge.get(pdas.config(ERA)))!.data;
    const Wslots = readU64le(cfg, 48 + 8 * 12);
    expect(Wslots).toBe(3n * BigInt(E));
    const bodies: Uint8Array[] = [];
    const A = await walletWithNote(W, 1_000_000_000n, { onRelay: (b) => { bodies.push(b); return false; } });
    const B = makeWallet(W); await B.create();
    for (let i = 0; i < 25; i++) {
      const k = await fund(W, 1_000_000_000);
      await W.depositAs(k, 500_000_000n, randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b)));
    }
    await W.crank(); await W.checkpoint(); await W.checkpoint(); await W.checkpoint();
    await A.sync();
    const req = await B.createRequest({ amountLamports: 140_000_000n });
    const pp = await A.prepare(A.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 140_000_000n }));
    void A.send(pp, { waitLandingMs: 50 }).catch(() => {});
    while (bodies.length === 0) await new Promise((r) => setTimeout(r, 20));
    const st = decodeStatement(decodeSubmission(bodies[0]).statement);
    expect(st.tHi - st.tLo).toBe(Wslots);
    // the crank misses the next checkpoint and drifts: 2E + 40 slots after t_lo, no checkpoint since
    await W.warp(Number(st.tLo) + 2 * E + 40 - W.slot);
    await handleRelay(W.svc.relayer, W.svc.submitter, { method: 'POST', ip: '203.0.113.30', body: bodies[0] });
    await W.svc.relayer.idle();
    expect(W.svc.relayer.status(jobIdOf(decodeSubmission(bodies[0]).statement)).state).toBe('landed');
    // the same note again: our relayer refuses it off-chain with zero transactions (the nullifier is spent); a rival
    // submitting it itself would pay its own failed flow (vp_reserve does not read the nullifier tree; vp_vjs does)
    const before = W.shim.landed.filter((l) => l.keys[0] === W.relayerKey.publicKey.toBase58()).length;
    await handleRelay(W.svc.relayer, W.svc.submitter, { method: 'POST', ip: '203.0.113.31', body: bodies[0] });
    await W.svc.relayer.idle();
    expect(W.shim.landed.filter((l) => l.keys[0] === W.relayerKey.publicKey.toBase58()).length).toBe(before);
    // and a fresh worker that never saw it reads the spend from the chain (the open epoch), sends nothing either
    const S2 = W.newService({ reapEveryMs: 0 });
    await handleRelay(S2.relayer, S2.submitter, { method: 'POST', ip: '203.0.113.32', body: bodies[0] });
    await S2.relayer.idle();
    expect(W.shim.landed.filter((l) => l.keys[0] === W.relayerKey.publicKey.toBase58()).length).toBe(before);
    console.log(`[window] fresh worker: ${JSON.stringify(S2.relayer.status(jobIdOf(decodeSubmission(bodies[0]).statement)))}`);
    S2.stop();
    await W.crank(); await W.checkpoint();
    await B.sync();
    expect(B.balance().v2.lamports).toBe(140_000_000n);
  }, 900_000);
});
