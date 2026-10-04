/**
 * M8 (SD 12.5): the proving time does not depend on the amounts. Timing only
 * means something with nothing else on the cores, so this file runs alone
 * (vitest.timing.config.ts: one worker, no file parallelism) after the main
 * suite, with the three amounts interleaved over several rounds.
 */
import { describe, expect, it } from 'vitest';
import { buildAttempt, encodeStatement, planVjs } from '../src/vjs.js';
import { DEFAULT_POOL_PARAMS as P, PROFILE_V48, PROOF_BYTES_V48 } from '../src/constants.js';
import { builder, makeRequest, makeTree, makeWallet, rootCtx, w } from '../test/fixture.js';

/** Hand the event loop back between proofs: vitest's worker RPC (onTaskUpdate) times out
 *  when one test blocks the loop for the whole run (gate r1: 52 to 118 s). */
const yieldLoop = () => new Promise<void>((r) => setTimeout(r, 0));

describe('M8 proving time by amount (real proofs, alone on the machine)', () => {
  it('the medians of an exit at V_exit, an exit of 0.9 SOL and a request of 0.37 SOL stay within 1.3x', async () => {
    const wal = makeWallet();
    const { tree, notes } = makeTree(wal, [1_000_000_000n, 2_000_000_000n]);
    const ctx = builder(wal);
    const { code } = makeRequest(370_000_000n);
    const plans = {
      small: planVjs(notes, { kind: 'exit', recipient: new Uint8Array(32).fill(3), amount: P.V_exit }, P, 'small'),
      large: planVjs(notes, { kind: 'exit', recipient: new Uint8Array(32).fill(3), amount: 900_000_000n }, P, 'large'),
      request: planVjs(notes, { kind: 'request', request: code, requestId: 'r1', amount: 370_000_000n }, P, 'request'),
    };
    const ROUNDS = 5;
    const times: Record<string, number[]> = { small: [], large: [], request: [] };
    // one warm-up proof, not counted
    { const at = await buildAttempt(ctx, plans.small, rootCtx(tree)); w.vjs_prove(at.witness, encodeStatement(at.statement), ctx.deployment, ctx.submitter, PROFILE_V48); }
    await yieldLoop();
    for (let rep = 0; rep < ROUNDS; rep++) {
      const order = rep % 2 === 0 ? Object.keys(plans) : Object.keys(plans).reverse();
      for (const k of order) {
        await yieldLoop();
        const at = await buildAttempt(ctx, plans[k as keyof typeof plans], rootCtx(tree));
        const pub = encodeStatement(at.statement);
        const t0 = performance.now();
        const proof = w.vjs_prove(at.witness, pub, ctx.deployment, ctx.submitter, PROFILE_V48);
        times[k].push(performance.now() - t0);
        expect(proof.length).toBe(PROOF_BYTES_V48);
      }
    }
    const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    const m = Object.fromEntries(Object.entries(times).map(([k, v]) => [k, med(v)]));
    const vals = Object.values(m);
    console.log(`M8 proving ms (median of ${ROUNDS}, interleaved): exit V_exit ${m.small.toFixed(0)}, exit 0.9 SOL ${m.large.toFixed(0)}, request 0.37 SOL ${m.request.toFixed(0)}; max/min ${(Math.max(...vals) / Math.min(...vals)).toFixed(3)}`);
    expect(Math.max(...vals) / Math.min(...vals)).toBeLessThan(1.3);
  }, 900_000);
});
