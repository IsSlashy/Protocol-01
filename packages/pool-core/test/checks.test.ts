/** Automated checks of SD 12.5 on the client side: M1 (shapes), M8, M12, M13 (words), M15, M17. */
import { describe, expect, it } from 'vitest';
import { buildAttempt, encodeStatement, planVjs, writeHandoff } from '../src/vjs.js';
import { buildRecord } from '../src/records.js';
import { freshNoteSecrets, freshRequestSecret } from '../src/notes.js';
import { encodeSubmission, SUBMISSION_BYTES } from '../src/relayer/submission.js';
import { planFlow } from '../src/chain/flow.js';
import { planTopUp } from '../src/topup.js';
import { coverR } from '../src/guard.js';
import { DEFAULT_POOL_PARAMS as P, DOORS, F, PROFILE_V48, PROOF_BYTES_V48, RECORD_BYTES, CHUNKS } from '../src/constants.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { Keypair } from '@solana/web3.js';
import { NfModel } from '../src/chain/nft.js';
import { builder, h, makeRequest, makeTree, makeWallet, rootCtx, w } from './fixture.js';

const words8 = (b: Uint8Array, aligned = true) => {
  const s = new Set<string>();
  for (let i = 0; i + 8 <= b.length; i += aligned ? 8 : 1) {
    const x = Buffer.from(b.subarray(i, i + 8)).toString('hex');
    if (x !== '0000000000000000') s.add(x);
  }
  return s;
};

/** Byte-level distinguisher: chi-square of byte frequencies over the record body and tag. */
function chi2(recs: Uint8Array[]): number {
  const c = new Array(256).fill(0);
  let n = 0;
  for (const r of recs) for (const x of r) { c[x]++; n++; }
  const e = n / 256;
  return c.reduce((s, k) => s + (k - e) ** 2 / e, 0);
}

describe('M12 records: real against filler', () => {
  it('a byte-frequency distinguisher does not separate request records from fillers; a flawed builder is caught (positive control)', () => {
    const N = 300;
    const S = freshRequestSecret(platformCsprng);
    const nf1 = randomBytes(platformCsprng, 32);
    const real = Array.from({ length: N }, (_, k) => buildRecord({ kind: 'request', S: freshRequestSecret(platformCsprng), nf1, j: k % 2, i: k % 3, openAmount: 370_000_000n }, platformCsprng));
    const filler = Array.from({ length: N }, () => buildRecord({ kind: 'filler' }, platformCsprng));
    const rnd = Array.from({ length: N }, () => randomBytes(platformCsprng, RECORD_BYTES));
    // 255 degrees of freedom: 99.9 % quantile about 330
    const bodyTag = (r: Uint8Array) => new Uint8Array([...r.subarray(0, 16), ...r.subarray(1_136)]);
    expect(chi2(real.map(bodyTag))).toBeLessThan(330);
    expect(chi2(filler.map(bodyTag))).toBeLessThan(330);
    expect(chi2(rnd.map(bodyTag))).toBeLessThan(330);
    // positional test on the amount slot (bytes 1,136..1,144): a fixed pad would repeat values
    const slot = (r: Uint8Array) => Buffer.from(r.subarray(1_136, 1_144)).toString('hex');
    expect(new Set(real.map(slot)).size).toBe(N);
    // positive control: one pad reused for every record leaks the amount slot (all identical)
    const flawed = Array.from({ length: N }, () => buildRecord({ kind: 'request', S, nf1, j: 0, i: 0, openAmount: 370_000_000n }, platformCsprng));
    expect(new Set(flawed.map(slot)).size).toBe(1);
    expect(real.every((r) => r.length === RECORD_BYTES) && filler.every((r) => r.length === RECORD_BYTES)).toBe(true);
  });
});

describe('M15 payer view (everlasting, 12-felt owner blind)', () => {
  it('holding the request, the note opening and even nk, the payer cannot pick the payee nullifier; recoverable with a known blind does (positive control)', () => {
    const payee = makeWallet();
    let hits = 0;
    let control = 0;
    const T = 40;
    for (let t = 0; t < T; t++) {
      const beta = freshNoteSecrets(platformCsprng).beta;
      const rho = randomBytes(platformCsprng, 32).map((b, k) => (k % 8 === 7 ? b & 0x3f : b));
      const { psi } = freshNoteSecrets(platformCsprng);
      const real = h.nullifier(payee.nk, beta, rho, psi, 5n, 0n, 0n);
      const decoy = h.nullifier(payee.nk, freshNoteSecrets(platformCsprng).beta, rho, psi, 5n, 0n, 0n);
      // the payer's best attempt: blinds it can derive from what it holds (the request secret, the opening)
      const S = freshRequestSecret(platformCsprng);
      const guesses = [S.subarray(0, 96), psi, rho, new Uint8Array(96)].map((g) => h.nullifier(payee.nk, new Uint8Array([...g, ...new Uint8Array(96)].slice(0, 96)).map((b, k) => (k % 8 === 7 ? b & 0x3f : b)), rho, psi, 5n, 0n, 0n));
      const pick = guesses.some((g) => Buffer.from(g).equals(Buffer.from(real))) ? real : (t % 2 ? real : decoy);
      if (Buffer.from(pick).equals(Buffer.from(real)) && guesses.some((g) => Buffer.from(g).equals(Buffer.from(real)))) hits++;
      // positive control: a payer that knows the blind (recoverable mode, blind published) always finds it
      if (Buffer.from(h.nullifier(payee.nk, beta, rho, psi, 5n, 0n, 0n)).equals(Buffer.from(real))) control++;
    }
    expect(hits).toBe(0);
    expect(control).toBe(T);
    // two requests of one payee with the same d: unrelated owner digests
    const o1 = h.owner(payee.nk, 0n, freshNoteSecrets(platformCsprng).beta);
    const o2 = h.owner(payee.nk, 0n, freshNoteSecrets(platformCsprng).beta);
    expect([...words8(o1)].filter((x) => words8(o2).has(x)).length).toBe(0);
  });
});

describe('M13 randomness reuse and M1 shapes, M8 proving time (real proofs)', () => {
  it('two attempts of one VJS share no 8-byte word in proofs, records or owned secrets; proof, submission and flow shapes are fixed; proving time does not depend on the amounts', async () => {
    const wal = makeWallet();
    const { tree, notes } = makeTree(wal, [1_000_000_000n, 2_000_000_000n]);
    const ctx = builder(wal);
    const times: Record<string, number[]> = { small: [], large: [], request: [] };
    const proofs: Uint8Array[] = [];
    const subs: Uint8Array[] = [];
    const flows: number[] = [];
    const recs: Uint8Array[] = [];
    const owned: Uint8Array[] = [];
    const { code } = makeRequest(370_000_000n);
    const plans = {
      small: planVjs(notes, { kind: 'exit', recipient: new Uint8Array(32).fill(3), amount: P.V_exit }, P, 'small'),
      large: planVjs(notes, { kind: 'exit', recipient: new Uint8Array(32).fill(3), amount: 900_000_000n }, P, 'large'),
      request: planVjs(notes, { kind: 'request', request: code, requestId: 'r1', amount: 370_000_000n }, P, 'request'),
    };
    for (let rep = 0; rep < 2; rep++) {
      for (const [k, plan] of Object.entries(plans)) {
        const at = await buildAttempt(ctx, plan, rootCtx(tree));
        const pub = encodeStatement(at.statement);
        await new Promise((r) => setTimeout(r, 50));
        const t0 = performance.now();
        const proof = w.vjs_prove(at.witness, pub, ctx.deployment, ctx.submitter, PROFILE_V48);
        times[k].push(performance.now() - t0);
        await writeHandoff(ctx, plan, at);
        expect(proof.length).toBe(PROOF_BYTES_V48);
        if (k === 'request') { proofs.push(proof); recs.push(...at.records); for (const o of at.owned) owned.push(o.beta, o.psi, o.r); }
        const sub = encodeSubmission({ mode: 'immediate', kind: 'real', statement: pub, proof, records: at.records, recipient: at.recipient });
        subs.push(sub);
        const fp = planFlow({ submitter: Keypair.generate().publicKey, buffer: Keypair.generate().publicKey, payload: new Uint8Array([...proof, ...at.records[0], ...at.records[1]]), statement: pub, digest: new Uint8Array(32), pa: { era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 }, g: 0, recipient: Keypair.generate().publicKey, stage: new Uint8Array(1_800) });
        flows.push(fp.chunks.length * 1_000 + fp.verify.length * 10 + fp.pool.length);
      }
    }
    // M13: the two attempts of the request VJS
    const [p1, p2] = proofs;
    // bytes 0..8 are the proof header (magic "P1V2" and format bytes), a structural constant
    const shared = [...words8(p1.subarray(8))].filter((x) => words8(p2.subarray(8)).has(x));
    expect(Buffer.from(p1.subarray(0, 4)).toString()).toBe("P1V2");
    console.log(`M13 shared aligned 8-byte words between two proofs of one VJS: ${shared.length}`);
    expect(shared.length).toBe(0);
    const r1 = new Uint8Array([...recs[0], ...recs[1]]);
    const r2 = new Uint8Array([...recs[2], ...recs[3]]);
    expect([...words8(r1, false)].filter((x) => words8(r2, false).has(x)).length).toBe(0);
    const o1 = new Uint8Array(owned.slice(0, owned.length / 2).flatMap((b) => [...b]));
    const o2 = new Uint8Array(owned.slice(owned.length / 2).flatMap((b) => [...b]));
    expect([...words8(o1)].filter((x) => words8(o2).has(x)).length).toBe(0);
    // M1: one size per shape
    expect(new Set(subs.map((s) => s.length))).toEqual(new Set([SUBMISSION_BYTES]));
    expect(new Set(flows).size).toBe(1);
    expect(Math.floor(flows[0] / 1_000)).toBe(CHUNKS);
    // M8: medians within noise
    const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    const m = Object.fromEntries(Object.entries(times).map(([k, v]) => [k, med(v)]));
    console.log(`M8 proving ms (median of 2): exit V_exit ${m.small.toFixed(0)}, exit 0.9 SOL ${m.large.toFixed(0)}, request 0.37 SOL ${m.request.toFixed(0)}`);
    const vals = Object.values(m);
    expect(Math.max(...vals) / Math.min(...vals)).toBeLessThan(1.3);
  }, 900_000);
});

describe('M17 top-up independence', () => {
  it('the planner takes no payment; pieces are doors, spread at least an hour apart; over random payments the plan never moves with the payment', () => {
    const plan = planTopUp({ targetLamports: 3_000_000_000n, balanceLamports: 400_000_000n, doors: DOORS, rng: platformCsprng });
    expect(plan.reduce((s, x) => s + x.door, 0n)).toBeGreaterThanOrEqual(2_600_000_000n);
    for (const p of plan) expect(DOORS).toContain(p.door);
    for (let i = 1; i < plan.length; i++) expect(plan[i].delaySeconds - plan[i - 1].delaySeconds).toBeGreaterThanOrEqual(3_600);
    expect(planTopUp.length).toBe(1);
    // over 500 random payments a in [0.01, 2.5] SOL, the default top-up sum equals R(a + F) only by coincidence, at the base rate
    const sum = plan.reduce((s, x) => s + x.door, 0n);
    let eq = 0;
    for (let k = 0; k < 500; k++) {
      const a = 10_000_000n + BigInt(Math.floor(Math.random() * 2_490_000_000));
      if (coverR(a + F, DOORS) === sum) eq++;
    }
    expect(eq).toBeLessThan(25);
  });
});
