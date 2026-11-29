/**
 * run2 lane relayer, task 6 (PLAN.md T7 item, 2026-11-04 21:15) on the real programs (litesvm): the duplicate-chunk
 * edge. A flow on an operator buffer fails for a transient reason after its 61 chunk writes landed; the relayer runs
 * it once more at once (relayer/index.ts run, tries 2), on the same buffer (one operator buffer here), so the clean
 * abort released the lease and the retry leases it again: the bitmap is emptied (verifier lib.rs lease). A chunk
 * write on an operator buffer names no nonce, so within the runner's 20 s blockhash cache the retry builds each one
 * byte-identical to the first run's; a cluster (and the shim since db844f58) drops it as already processed, the
 * signature reports success, the new bitmap misses all 61 and finalize refuses the flow (lib.rs finalize, Chunks).
 * The runner now never sends a transaction it built before (relayer/runner.ts unique): the retry takes a newer
 * blockhash, its 61 writes execute, and the flow lands.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disc, VERIFIER_V2, ZK_SHIELDED } from '../../src/chain/ix.js';
import { decodeLease } from '../../src/chain/operator.js';
import { pdas } from '../../src/chain/ix.js';
import { decodeSubmission } from '../../src/relayer/submission.js';
import { jobIdOf } from '../../src/relayer/index.js';
import { handleRelay } from '../../src/server/handlers.js';
import type { RpcLike } from '../../src/relayer/runner.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { CHUNKS } from '../../src/constants.js';
import { startWorld, type World } from './world.js';
import { fund, makeWallet, walletWithNote } from './wallets.js';

let W: World;
const log = (s: string) => console.log(`[dupChunks] ${s}`);
const until = async (f: () => boolean | Promise<boolean>, ms = 10_000) => { const t = Date.now(); while (!(await f())) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 25)); } };
const rk = () => W.relayerKey.publicKey.toBase58();
const ixName = (ix: { p: string; d: string }, name: string) => Buffer.from(ix.d, 'base64').subarray(0, 8).equals(Buffer.from(disc(name)));
const has = (l: { ixs?: { p: string; d: string }[] }, prog: string, name: string) => (l.ixs ?? []).some((ix) => ix.p === prog && ixName(ix, name));
const V = VERIFIER_V2.toBase58();

async function crowd(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    const k = await fund(W, 1_000_000_000);
    await W.depositAs(k, 500_000_000n, randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b)));
  }
}

beforeAll(async () => {
  W = await startWorld({ operatorBuffers: 1 });
  await crowd(20);
}, 300_000);
afterAll(async () => { await W?.close(); });

describe('task 6: an in-process retry on the same operator buffer (litesvm, real programs)', () => {
  it('the retry re-leases the buffer within the blockhash cache: its chunk writes are not the first run\'s bytes, they execute, and the flow lands', async () => {
    // the first verify_fragment of the first run fails before it reaches the chain, a transient network error, with
    // one attempt per transaction: no re-signed transaction refreshes the blockhash before the relayer's retry
    const verifyDisc = Buffer.from(disc('verify_fragment'));
    let failed = 0;
    const flaky = (r: RpcLike): RpcLike => ({
      name: r.name,
      sendRaw: async (tx) => { if (failed === 0 && Buffer.from(tx).indexOf(verifyDisc) >= 0) { failed++; throw new Error('fetch failed'); } return r.sendRaw(tx); },
      confirmed: (s, l) => r.confirmed(s, l), status: r.status ? (s) => r.status!(s) : undefined, latestBlockhash: () => r.latestBlockhash(),
    });
    const S = W.newService({ wrapRpc: flaky, sendAttempts: 1, reapEveryMs: 0 });
    const bodies: Uint8Array[] = [];
    const A = await walletWithNote(W, 1_000_000_000n, { svc: () => S, onRelay: (b) => { bodies.push(b); return false; } });
    const B = makeWallet(W); await B.create();
    await crowd(25); await W.crank(); await W.checkpoint(); await W.checkpoint(); await W.checkpoint();
    await A.sync();
    const req = await B.createRequest({ amountLamports: 140_000_000n });
    const pp = await A.prepare(A.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 140_000_000n }));
    void A.send(pp, { waitLandingMs: 100 }).catch(() => {});
    await until(() => bodies.length > 0);
    const buf = W.operatorBuffers[0];
    const nonce0 = decodeLease((await W.bridge.get(pdas.lease(buf)))!.data)!.nonce;
    const from = W.shim.landed.length;
    await handleRelay(S.relayer, S.submitter, { method: 'POST', ip: '203.0.113.31', body: bodies[0] });
    await S.relayer.idle();
    const txs = W.shim.landed.slice(from).filter((l) => l.keys[0] === rk());
    const job = jobIdOf(decodeSubmission(bodies[0]).statement);
    log(`relayer log: ${W.relayerLog.filter((x) => /retry|flow failed|sent before|operator/.test(x)).slice(-8).join(' | ')}`);
    expect(failed).toBe(1);
    expect(W.relayerLog.some((x) => /flow failed: fetch failed/.test(x))).toBe(true);
    expect(W.relayerLog.some((x) => /retry: transient/.test(x))).toBe(true);
    expect(S.relayer.status(job).state).toBe('landed');
    // two leases (the first run's, released by its clean abort, and the retry's), one release, on the one buffer
    expect(txs.filter((l) => has(l, V, 'lease')).length).toBe(2);
    expect(txs.filter((l) => has(l, V, 'release_lease')).length).toBe(1);
    expect(decodeLease((await W.bridge.get(pdas.lease(buf)))!.data)!).toMatchObject({ leased: false, nonce: nonce0 + 2n });
    // 61 chunk writes per run, every one executed (a dropped duplicate is not in the shim's record), distinct bytes
    const chunks = txs.filter((l) => has(l, V, 'write_chunk'));
    expect(chunks.length).toBe(2 * CHUNKS);
    expect(chunks.every((l) => l.ok)).toBe(true);
    expect(new Set(chunks.map((l) => l.sig)).size).toBe(2 * CHUNKS);
    const secondLease = txs.findIndex((l, i) => has(l, V, 'lease') && i > txs.findIndex((x) => has(x, V, 'release_lease')));
    expect(txs.slice(secondLease).filter((l) => has(l, V, 'write_chunk')).length).toBe(CHUNKS);
    expect(W.relayerLog.filter((x) => /the same transaction was sent before/.test(x)).length).toBeGreaterThanOrEqual(1);
    // the pool transaction landed once, nothing failed on the chain
    expect(txs.filter((l) => has(l, ZK_SHIELDED.toBase58(), 'vp_vjs')).map((l) => l.ok)).toEqual([true]);
    expect(txs.filter((l) => !l.ok).length).toBe(0);
    await W.crank(); await W.checkpoint();
    await B.sync();
    expect(B.balance().v2.lamports).toBe(140_000_000n);
    log(`retry on the same buffer: ${txs.length} relayer transactions, ${chunks.length} chunk writes, all executed; the payee holds 0.14 SOL`);
    S.stop();
  }, 900_000);
});
