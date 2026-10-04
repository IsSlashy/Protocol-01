/**
 * Proving through the v2 wasm blob (Node loader): a proof verifies against its
 * own statement; M13: the proof of a failed attempt does not verify against the
 * retry's public inputs; proof length is the V48 constant (M1 shape).
 */
import { describe, expect, it } from 'vitest';
import { buildAttempt, encodeStatement, planVjs, writeHandoff } from '../src/vjs.js';
import { DEFAULT_POOL_PARAMS as P, PROFILE_V48, PROOF_BYTES_V48 } from '../src/constants.js';
import { builder, makeTree, makeWallet, rootCtx, w, tick } from './fixture.js';

describe('wasm prover (V48)', () => {
  it('proves, verifies, and a failed attempt\'s proof does not verify against the retry (M13)', async () => {
    const wal = makeWallet();
    const { tree, notes } = makeTree(wal, [1_000_000_000n]);
    const ctx = builder(wal);
    const plan = planVjs(notes, { kind: 'exit', recipient: new Uint8Array(32).fill(3), amount: 100_000_000n }, P, 'p');
    const a1 = await buildAttempt(ctx, plan, rootCtx(tree));
    const pub1 = encodeStatement(a1.statement);
    const t0 = performance.now();
    await tick();
    const proof = w.vjs_prove(a1.witness, pub1, ctx.deployment, ctx.submitter, PROFILE_V48);
    const ms = performance.now() - t0;
    console.log(`PROVE_MS wasm32 single-thread node: ${ms.toFixed(0)} ms, ${proof.length} bytes`);
    expect(proof.length).toBe(PROOF_BYTES_V48);
    expect(w.vjs_verify(proof, pub1, ctx.deployment, ctx.submitter, PROFILE_V48)).toBe(true);
    // another submitter: the digest binds the submitter
    expect(w.vjs_verify(proof, pub1, ctx.deployment, new Uint8Array(32).fill(1), PROFILE_V48)).toBe(false);
    await writeHandoff(ctx, plan, a1);
    const a2 = await buildAttempt(ctx, plan, rootCtx(tree));
    const pub2 = encodeStatement(a2.statement);
    expect(w.vjs_verify(proof, pub2, ctx.deployment, ctx.submitter, PROFILE_V48)).toBe(false);
  }, 600_000);
});
