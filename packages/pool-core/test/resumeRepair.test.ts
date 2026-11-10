/**
 * run2 lane relayer, the repair after the review of 2026-11-09 (unit level; the same cases on the real programs are in
 * test/litesvm/resumeRepair.test.ts). Each block names the finding it closes:
 *  (a) a persisted job stays in the store while a restarted worker waits on the journal of its earlier run;
 *  (b) the lease kept for a job is held as long as the job may come, not for 60 s;
 *  (c) under load the job a lease is kept for runs first;
 *  (d) a resumed flow trusts a fragment receipt only when its transcript state is the one of a part this key verified;
 *  (e) a killed worker's aggregation landing under the resumed flow, and a buffer that cools after a restart;
 *  (f) a ceiling on the priority fee of the pool transaction;
 *  (g) the journal wait fails closed.
 */
import { describe, expect, it } from 'vitest';
import { Keypair, PublicKey, type TransactionInstruction } from '@solana/web3.js';
import { createRelayer, encodeSubmission, jobIdOf, type RelayerPoolView, type Submission } from '../src/relayer/index.js';
import { DEFAULT_ABUSE, FLOW_COST_LAMPORTS, MAX_POOL_PRIORITY_FEE_LAMPORTS, type AbuseConfig } from '../src/relayer/guards.js';
import { createOperatorPool } from '../src/relayer/operatorPool.js';
import { createChainRunner, JOURNAL_EXPIRY_MARGIN_BLOCKS, JOURNAL_WAIT_MS, UNSETTLED, type RpcLike } from '../src/relayer/runner.js';
import { BUF_CHUNK_BITMAP, BUF_PROOF, CHUNKS_FULL, isWritten, RCPT_STATE, RCPT_TRANSCRIPT_STATE, RESUME_HOLD_MS, trustedReceipts } from '../src/relayer/resume.js';
import { isPerFlowBuffer, leaseJob, liveLeaseWorth } from '../src/relayer/service.js';
import { NfModel } from '../src/chain/nft.js';
import { aggregateOf, chunkBytes, disc, pdas, receiptsOf, vjsPriorityFee, VERIFIER_V2, ZK_SHIELDED } from '../src/chain/ix.js';
import { LEASE_BOND, RES_BOND, RES_RENT, reservationPda } from '../src/chain/operator.js';
import { bufferPayload, computeExt, decodeStatement, encodeStatement, type Statement } from '../src/vjs.js';
import { BUFFER_BYTES, CHUNK_BYTES, CHUNKS, F, FRAGMENTS, KAPPA, PROOF_BYTES_V61, RECORD_BYTES } from '../src/constants.js';
import { platformCsprng, randomBytes, randomCanonicalLimbs } from '../src/rng.js';
import { MemoryStore } from '../src/vault.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const settle = async (n = 80) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
const rb = (n: number) => randomBytes(platformCsprng, n);

/* ---------------------------------------------------------------- (d) which receipts a resumed flow may skip */

describe('(d) trustedReceipts: the state byte alone is not trusted', () => {
  const rcpt = (state: number, ts: Uint8Array, part = false) => { const x = new Uint8Array(part ? 112 : 80); x[RCPT_STATE] = state; x.set(ts, RCPT_TRANSCRIPT_STATE); return x; };
  const mine = rb(32);
  const other = rb(32);
  const set = (frag: (f: number) => Uint8Array | null, part: (p: number) => Uint8Array | null) => [...Array.from({ length: FRAGMENTS }, (_, f) => frag(f)), ...Array.from({ length: 4 }, (_, p) => part(p))];

  it('the layout is the envelope\'s: the transcript state at 48, 32 bytes, in an 80-byte receipt', () => {
    expect([RCPT_STATE, RCPT_TRANSCRIPT_STATE, RCPT_TRANSCRIPT_STATE + 32]).toEqual([41, 48, 80]);
  });

  it('every fragment set to verified by a third party over the previous lease\'s bytes, no part verified: nothing is trusted', () => {
    expect(trustedReceipts(set(() => rcpt(1, other), () => rcpt(0, new Uint8Array(32), true)), FRAGMENTS)).toEqual(Array.from({ length: 20 }, () => false));
  });

  it('with a part this key verified, a fragment counts only when its transcript state is the part\'s', () => {
    const got = trustedReceipts(set((f) => rcpt(1, f === 3 || f === 9 ? other : mine), (p) => (p < 2 ? rcpt(1, mine, true) : rcpt(0, new Uint8Array(32), true))), FRAGMENTS);
    expect(got).toEqual([...Array.from({ length: FRAGMENTS }, (_, f) => f !== 3 && f !== 9), true, true, false, false]);
  });

  it('a state byte that is not 1, a missing or a short receipt never counts; parts that disagree trust nothing', () => {
    const base = set((f) => (f === 0 ? null : f === 1 ? rcpt(0, mine) : f === 2 ? rcpt(2, mine) : f === 4 ? new Uint8Array(60) : rcpt(1, mine)), () => rcpt(1, mine, true));
    const got = trustedReceipts(base, FRAGMENTS);
    expect(got.slice(0, 5)).toEqual([false, false, false, true, false]);
    expect(got.slice(5).every(Boolean)).toBe(true);
    const split = set(() => rcpt(1, mine), (p) => rcpt(1, p === 0 ? other : mine, true));
    expect(trustedReceipts(split, FRAGMENTS).some(Boolean)).toBe(false);
  });
});

/* ---------------------------------------------------------------- (b), (e) the operator pool */

describe('(b) a kept lease is held for its job, not for a clock; (e) a buffer cools after a restart', () => {
  const [b0, b1] = [Keypair.generate().publicKey, Keypair.generate().publicKey];

  it('the backstop is the lease\'s longest life, 2,250 slots at 400 ms: 900 s, above the journal wait and the budget wait', () => {
    expect(RESUME_HOLD_MS).toBe(2_250 * 400);
    expect(RESUME_HOLD_MS).toBeGreaterThan(120_000 + 600_000);
  });

  it('drop: the job ended without its buffer: the release runs once, then the buffer serves the queue', async () => {
    const pool = createOperatorPool([b0]);
    const order: string[] = [];
    expect(pool.hold(b0, 'J', 60_000, async () => { order.push('released'); })).toBe(true);
    const x = pool.acquire('X').then((l) => { order.push(`X ${l.buffer.equals(b0)}`); });
    await settle(5);
    expect(order).toEqual([]);
    expect(await pool.drop('J')).toBe(true);
    await x;
    expect(order).toEqual(['released', 'X true']);
    expect(await pool.drop('J')).toBe(false);
    expect(pool.held()).toBe(0);
  });

  it('a hold taken by its job runs onTaken, never the release; a later drop does nothing', async () => {
    const pool = createOperatorPool([b0]);
    const ev: string[] = [];
    pool.hold(b0, 'J', 60_000, async () => { ev.push('released'); }, () => ev.push('taken'));
    const l = await pool.acquire('J');
    expect(ev).toEqual(['taken']);
    expect(await pool.drop('J')).toBe(false);
    l.release();
    expect(ev).toEqual(['taken']);
  });

  it('a cooling buffer goes to no job but the one it is held for, until its wait resolves', async () => {
    const pool = createOperatorPool([b0, b1]);
    let warm!: () => void;
    pool.cool(b0, new Promise<void>((r) => { warm = r; }));
    expect(pool.cooling()).toBe(1);
    expect(pool.hold(b0, 'J', 60_000, async () => {})).toBe(true); // held although it cools: its own job's writes
    const x = await pool.acquire('X');
    expect(x.buffer.equals(b1)).toBe(true);
    const j = await pool.acquire('J');
    expect(j.buffer.equals(b0)).toBe(true);
    let y: PublicKey | null = null;
    void pool.acquire('Y').then((l) => { y = l.buffer; });
    j.release(); // J is done: b0 still cools, Y must not get it
    await settle(5);
    expect(y).toBeNull();
    warm();
    await settle(5);
    expect(y && (y as PublicKey).equals(b0)).toBe(true);
    expect(pool.cooling()).toBe(0);
  });

  it('a cooling free buffer is not lent; a wait that rejects never lends it early', async () => {
    const pool = createOperatorPool([b0]);
    pool.cool(b0, Promise.reject(new Error('rpc down')));
    let got = false;
    void pool.acquire('X').then(() => { got = true; });
    await settle(10);
    expect(got).toBe(false);
  });
});

/* ---------------------------------------------------------------- the critical finding: what the worth counts */

describe('the stop-loss worth counts per-flow buffers only', () => {
  it('an operator buffer (flags 0x07) is not a per-flow buffer; a per-flow buffer (0x01) is; a leased pool buffer (0x03) is not', () => {
    expect([0x01, 0x03, 0x07].map(isPerFlowBuffer)).toEqual([true, false, false]);
  });
});

/* ---------------------------------------------------------------- relayer level */

const POOL = new Uint8Array(32).fill(7);
const BOUNDS = { cNote: 10_000_000_000n, vMin: 2_250_000n, vExit: 1_600_000n, windowSlots: 1_500n };
function makeSub(over: Partial<Statement> = {}): Submission {
  const records: [Uint8Array, Uint8Array] = [rb(RECORD_BYTES), rb(RECORD_BYTES)];
  const recipient = new Uint8Array(32);
  const st: Statement = {
    root: rb(32), nf1: rb(32), nf2: rb(32), cm1: rb(32), cm2: rb(32),
    a: 0n, vOut: 0n, fee: F, cNote: BOUNDS.cNote, bDep: 10n, bExit: 10n, tLo: 1_000n, tHi: 2_500n,
    pk: new Uint8Array(40), ext: new Uint8Array(32), vMin: BOUNDS.vMin, g: 0n, era: 0n, ...over,
  };
  st.ext = computeExt(POOL, recipient, records[0], records[1], st.era, st.g);
  return { mode: 'immediate', kind: 'real', statement: encodeStatement(st), proof: rb(PROOF_BYTES_V61), records, recipient };
}
function view(over: Partial<RelayerPoolView> = {}): RelayerPoolView {
  return {
    era: 0n, nullifiers: new Set(), epoch: { payouts: 0n, fees: 0n, L_out: 100_000_000_000n, L_fee: 1_000_000_000n },
    inFlight: [], queueFree: 4_096, currentTreeRoom: 100_000, nextTreeOpen: false, canOpenNextTree: true,
    slot: 1_100n, stageSlots: 10n, marginSlots: 20n, pool: POOL, ...over,
  };
}
const hexBody = (s: Submission) => new TextEncoder().encode(Buffer.from(encodeSubmission(s)).toString('hex'));
function relayerOn(store: MemoryStore, transport: Parameters<typeof createRelayer>[0]['transport'], o: { abuse?: Partial<AbuseConfig>; view?: () => RelayerPoolView } = {}) {
  const logs: string[] = [];
  const relayer = createRelayer({
    endpoints: ['https://a.example'], transport, view: async () => (o.view ?? view)(), verifyProof: () => true, rng: platformCsprng, epochSlots: 750n,
    store, sleep: async () => {}, ratePerWindow: 1_000_000, ohttpPerWindow: 1_000_000, log: (l) => logs.push(l), bounds: BOUNDS, abuse: { ...DEFAULT_ABUSE, ...o.abuse },
  });
  return { relayer, logs };
}

describe('(a) a restarted worker keeps the job in its store until it is answered or run again', () => {
  it('killed a second time while it waits on the journal: the job is still there, and the third worker lands it', async () => {
    const store = new MemoryStore();
    const sub = makeSub();
    const id = jobIdOf(sub.statement);
    await store.put(`job:${id}`, hexBody(sub));
    await store.put(`pool:${id}`, new TextEncoder().encode(JSON.stringify({ sigs: ['old'], lvbh: 500 })));
    // the second worker: its journal wait never ends (the earlier pool transaction is still unknown), then it is killed
    const A = relayerOn(store, { runFlow: async () => { throw new Error('must not run'); }, landedBefore: () => new Promise<string | null>(() => {}) });
    expect(await A.relayer.resume()).toBe(1);
    await settle();
    expect((await store.keys()).sort()).toEqual([`job:${id}`, `pool:${id}`].sort());
    // while it waits the job is this relayer's: 'running', never 'unknown'
    expect(A.relayer.status(id).state).toBe('running');
    // the sender's copy of its body is the job already held; another body for the same statement is refused and
    // touches neither the status nor the persisted copy
    await A.relayer.submit('x', encodeSubmission(sub));
    await settle();
    expect(A.logs.some((l) => /duplicate: the job is already held/.test(l))).toBe(true);
    await A.relayer.submit('x', encodeSubmission({ ...sub, proof: rb(PROOF_BYTES_V61) }));
    await settle();
    expect(A.logs.some((l) => /refused: nullifier/.test(l))).toBe(true);
    expect(A.relayer.status(id).state).toBe('running');
    expect(await store.get(`job:${id}`)).toBeDefined();
    // a wallet that proves the same notes again (another statement) is not admitted as a second flow
    const again = makeSub({ nf1: decodeStatement(sub.statement).nf1, nf2: decodeStatement(sub.statement).nf2 });
    await A.relayer.submit('x', encodeSubmission(again));
    await settle();
    expect(A.relayer.status(jobIdOf(again.statement))).toMatchObject({ state: 'refused', reason: 'nullifier' });

    // the third worker on the same store: the earlier transaction is settled as not landed, the job runs and lands
    const ran: string[] = [];
    const B = relayerOn(store, { runFlow: async (_s, opts) => { ran.push(opts.jobId ?? ''); return 'sig-new'; }, landedBefore: async () => null });
    expect(await B.relayer.resume()).toBe(1);
    await B.relayer.idle();
    expect(ran).toEqual([id]);
    expect(B.relayer.status(id)).toMatchObject({ state: 'landed', signature: 'sig-new' });
    expect((await store.keys()).filter((k) => k.startsWith('job:'))).toEqual([]);
  });

  it('the earlier pool transaction landed: answered with its signature, the copy removed only then, the lease hold told', async () => {
    const store = new MemoryStore();
    const sub = makeSub();
    const id = jobIdOf(sub.statement);
    await store.put(`job:${id}`, hexBody(sub));
    let answer!: (s: string | null) => void;
    const ended: string[] = [];
    const A = relayerOn(store, { runFlow: async () => { throw new Error('must not run'); }, landedBefore: () => new Promise<string | null>((r) => { answer = r; }), ended: (j) => ended.push(j) });
    await A.relayer.resume();
    await settle();
    expect(await store.get(`job:${id}`)).toBeDefined();
    answer('sig-old');
    await A.relayer.idle();
    expect(A.relayer.status(id)).toMatchObject({ state: 'landed', signature: 'sig-old' });
    expect(await store.keys()).toEqual([]);
    expect(ended).toEqual([id]);
    // its nullifiers are known spent now: the same notes are refused
    const again = makeSub({ nf1: decodeStatement(sub.statement).nf1, nf2: decodeStatement(sub.statement).nf2 });
    await A.relayer.submit('x', encodeSubmission(again));
    await settle();
    expect(A.relayer.status(jobIdOf(again.statement))).toMatchObject({ state: 'refused', reason: 'nullifier' });
  });

  it('a stored job that is refused on its way back (stale) leaves the store, frees its nullifiers and gives its lease back', async () => {
    const store = new MemoryStore();
    const sub = makeSub();
    const id = jobIdOf(sub.statement);
    await store.put(`job:${id}`, hexBody(sub));
    const ended: string[] = [];
    const A = relayerOn(store, { runFlow: async () => 'sig', landedBefore: async () => null, ended: (j) => ended.push(j) }, { view: () => view({ slot: 5_000n }) });
    await A.relayer.resume();
    await A.relayer.idle();
    expect(A.relayer.status(id)).toMatchObject({ state: 'refused', reason: 'stale' });
    expect(await store.keys()).toEqual([]);
    expect(ended).toEqual([id]);
  });

  it('a journal that does not settle within its wait: the job is run, fails closed as "unsettled" after one more try, and nothing else', async () => {
    const store = new MemoryStore();
    const sub = makeSub();
    const id = jobIdOf(sub.statement);
    await store.put(`job:${id}`, hexBody(sub));
    let runs = 0;
    const A = relayerOn(store, { runFlow: async () => { runs++; throw new Error(UNSETTLED); }, landedBefore: async () => { throw new Error(UNSETTLED); } });
    await A.relayer.resume();
    await A.relayer.idle();
    expect(runs).toBe(2);
    expect(A.relayer.status(id)).toMatchObject({ state: 'failed', reason: 'unsettled' });
  });
});

describe('(b) the relayer tells the transport when a job ends, whatever the way out', () => {
  it('a job taken back and refused inside its run (the priority fee is above the ceiling): ended once, so the lease kept for it is released', async () => {
    const store = new MemoryStore();
    const sub = makeSub();
    const id = jobIdOf(sub.statement);
    await store.put(`job:${id}`, hexBody(sub));
    const ended: string[] = [];
    let runs = 0;
    const A = relayerOn(store, { runFlow: async () => { runs++; return 'sig'; }, landedBefore: async () => null, ended: (j) => ended.push(j) },
      { view: () => view({ poolPriorityFeeLamports: MAX_POOL_PRIORITY_FEE_LAMPORTS + 1n }) });
    await A.relayer.resume([id]);
    await A.relayer.idle();
    expect(runs).toBe(0);
    expect(A.relayer.status(id)).toMatchObject({ state: 'refused', reason: 'priority-fee' });
    expect(ended).toEqual([id]);
    expect(await store.keys()).toEqual([]);
  });

  it('a job that ran and landed, and one that ran and failed: ended once each', async () => {
    for (const fails of [false, true]) {
      const store = new MemoryStore();
      const sub = makeSub();
      const id = jobIdOf(sub.statement);
      const ended: string[] = [];
      const A = relayerOn(store, { runFlow: async () => { if (fails) throw new Error('{"InstructionError":[1,{"Custom":6000}]}'); return 'sig'; }, ended: (j) => ended.push(j) });
      await A.relayer.submit('x', encodeSubmission(sub));
      await A.relayer.idle();
      expect(A.relayer.status(id).state).toBe(fails ? 'failed' : 'landed');
      expect(ended).toEqual([id]);
    }
  });

  it('a flow cut because no fresh blockhash came for a transaction already sent (a stalled cluster) runs once more, as any transient failure', async () => {
    const store = new MemoryStore();
    const sub = makeSub();
    let runs = 0;
    const A = relayerOn(store, { runFlow: async () => { if (++runs === 1) throw new Error('no fresh blockhash for a transaction already sent'); return 'sig-2'; } });
    await A.relayer.submit('x', encodeSubmission(sub));
    await A.relayer.idle();
    expect(runs).toBe(2);
    expect(A.relayer.status(jobIdOf(sub.statement))).toMatchObject({ state: 'landed', signature: 'sig-2' });
  });
});

describe('(c) under load the job a lease is kept for runs first', () => {
  it('1 buffer, 1 kept lease, 5 other persisted jobs, 4 running slots: the kept job takes its buffer at once, no release', async () => {
    const store = new MemoryStore();
    const others = Array.from({ length: 5 }, () => makeSub());
    const kept = makeSub();
    // the store lists the other jobs first
    for (const s of others) await store.put(`job:${jobIdOf(s.statement)}`, hexBody(s));
    await store.put(`job:${jobIdOf(kept.statement)}`, hexBody(kept));
    const b = Keypair.generate().publicKey;
    const pool = createOperatorPool([b]);
    const ev: string[] = [];
    const keptId = jobIdOf(kept.statement);
    // a short backstop: a kept job stuck behind the others shows as a release
    expect(pool.hold(b, keptId, 400, async () => { ev.push('released'); })).toBe(true);
    const order: string[] = [];
    const R = relayerOn(store, {
      runFlow: async (_s, opts) => {
        const loan = await pool.acquire(opts.jobId!);
        order.push(opts.jobId!);
        await sleep(5);
        loan.release();
        return `sig-${order.length}`;
      },
      landedBefore: async (id) => { if (id === keptId) await sleep(60); return null; }, // its journal takes a while to settle
      ended: (id) => { void pool.drop(id); },
    });
    expect(await R.relayer.resume([keptId])).toBe(6);
    await R.relayer.idle();
    expect(ev).toEqual([]);
    expect(order[0]).toBe(keptId);
    expect(order.length).toBe(6);
    expect(R.relayer.counters().flows.landed).toBe(6);
  });
});

describe('(f) the priority fee of the pool transaction has a ceiling', () => {
  it('the ceiling is what a landed flow earns less the fees the guards count: 649,062 - 430,000 = 219,062', () => {
    expect(F - 2n * KAPPA).toBe(649_062n);
    expect(FLOW_COST_LAMPORTS).toBe(430_000n);
    expect(MAX_POOL_PRIORITY_FEE_LAMPORTS).toBe(219_062n);
    expect(DEFAULT_ABUSE.maxPriorityFeeLamports).toBe(MAX_POOL_PRIORITY_FEE_LAMPORTS);
    expect(DEFAULT_ABUSE.flowCostLamports).toBe(FLOW_COST_LAMPORTS);
  });

  it('vjsPriorityFee is ceil(limit x price / 1,000,000): 0 at the launch config, 219,062 is passed at 156,473 micro-lamports', () => {
    expect(vjsPriorityFee({ cuLimit: 1_400_000, cuPrice: 0n })).toBe(0n);
    expect(vjsPriorityFee({ cuLimit: 1_400_000, cuPrice: 1n })).toBe(2n);
    expect(vjsPriorityFee({ cuLimit: 600_000, cuPrice: 2n })).toBe(2n);
    expect(vjsPriorityFee({ cuLimit: 1, cuPrice: 1n })).toBe(1n);
    expect(vjsPriorityFee({ cuLimit: 1_400_000, cuPrice: 156_472n })).toBeLessThanOrEqual(MAX_POOL_PRIORITY_FEE_LAMPORTS);
    expect(vjsPriorityFee({ cuLimit: 1_400_000, cuPrice: 156_473n })).toBeGreaterThan(MAX_POOL_PRIORITY_FEE_LAMPORTS);
    // 1 lamport per CU: 1,400,000 lamports (0.0014 SOL) per pool transaction, six times the ceiling
    expect(vjsPriorityFee({ cuLimit: 1_400_000, cuPrice: 1_000_000n })).toBe(1_400_000n);
  });

  it('a config whose pool transaction would cost more than the ceiling: the flow is refused before any transaction', async () => {
    let runs = 0;
    const R = relayerOn(new MemoryStore(), { runFlow: async () => { runs++; return 'sig'; } }, { view: () => view({ poolPriorityFeeLamports: MAX_POOL_PRIORITY_FEE_LAMPORTS + 1n }) });
    const sub = makeSub();
    await R.relayer.submit('x', encodeSubmission(sub));
    await R.relayer.idle();
    expect(runs).toBe(0);
    expect(R.relayer.status(jobIdOf(sub.statement))).toMatchObject({ state: 'refused', reason: 'priority-fee' });
    expect(R.relayer.counters().flows.started).toBe(0);
    expect(R.relayer.counters().floatCommitted).toBe(0n);
  });

  it('at the ceiling it runs, and the fee is counted with the flow\'s fees in the hourly float and the day\'s loss', async () => {
    let runs = 0;
    const fee = MAX_POOL_PRIORITY_FEE_LAMPORTS;
    const R = relayerOn(new MemoryStore(), { runFlow: async () => { runs++; return 'sig'; } }, { view: () => view({ poolPriorityFeeLamports: fee }) });
    await R.relayer.submit('x', encodeSubmission(makeSub()));
    await R.relayer.idle();
    expect(runs).toBe(1);
    expect(R.relayer.counters().floatCommitted).toBe(FLOW_COST_LAMPORTS + fee);
    // landed: the day's loss moves by cost - earned = 430,000 + 219,062 - 649,062 = 0
    expect(R.relayer.counters().lossToday).toBe(0n);
    // without a price the count is as before
    const P = relayerOn(new MemoryStore(), { runFlow: async () => 'sig' });
    await P.relayer.submit('x', encodeSubmission(makeSub()));
    await P.relayer.idle();
    expect(P.relayer.counters().floatCommitted).toBe(FLOW_COST_LAMPORTS);
  });
});

/* ---------------------------------------------------------------- runner level */

/** a submission with random bytes (internal payment, not a claim) */
function rawSub(): Submission {
  const statement = randomCanonicalLimbs(platformCsprng, 40);
  statement.fill(0, 21 * 8, 22 * 8);
  statement.fill(0, 28 * 8, 33 * 8);
  return { mode: 'immediate', kind: 'real', statement, proof: rb(PROOF_BYTES_V61), records: [new Uint8Array(RECORD_BYTES), new Uint8Array(RECORD_BYTES)], recipient: new Uint8Array(32) };
}
const NAMES = ['write_chunk', 'verify_fragment', 'verify_phase2_part', 'aggregate_receipts', 'lease', 'release_lease', 'vp_stage_write', 'vp_vjs', 'vp_reserve'] as const;
const DISC = new Map(NAMES.map((n) => [Buffer.from(disc(n)).toString('hex'), n as string]));
const kindOf = (ixs: TransactionInstruction[]): string => ixs.filter((ix) => ix.programId.equals(VERIFIER_V2) || ix.programId.equals(ZK_SHIELDED)).map((ix) => DISC.get(Buffer.from(ix.data.subarray(0, 8)).toString('hex')) ?? 'other').join('+');
const PA = async () => ({ era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 });

describe('(g) the journal of an earlier run fails closed', () => {
  function runnerWith(o: { status?: (sig: string) => Promise<'ok' | 'err' | null>; height: () => number; journal: MemoryStore; waitMs?: number; sent: string[]; noStatus?: boolean }) {
    let n = 0;
    const rpc: RpcLike = {
      name: 'a',
      latestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: o.height() + 150 }),
      sendRaw: async () => `sig-${n++}`,
      confirmed: async () => {},
      ...(o.noStatus ? {} : { status: o.status ?? (async () => null) }),
    };
    return createChainRunner({
      rpcs: [rpc], signer: Keypair.generate(), bufferRentLamports: 1, digest: () => new Uint8Array(32), rowOf: async () => 3n, nfModel: async () => new NfModel(),
      pa: PA, journal: o.journal, onSend: (_n, ixs) => o.sent.push(kindOf(ixs)), journalWaitMs: o.waitMs ?? 300, journalPollMs: 20,
    });
  }
  const put = (j: MemoryStore, id: string, v: unknown) => j.put(`pool:${id}`, new TextEncoder().encode(typeof v === 'string' ? v : JSON.stringify(v)));

  it('still unknown and not expired when the wait runs out: UNSETTLED, nothing sent, the entry kept', async () => {
    const j = new MemoryStore();
    await put(j, 'J', { sigs: ['old'], lvbh: 500 });
    const sent: string[] = [];
    // the wait is JOURNAL_WAIT_MS 120,000 in the worker; 300 ms here (the same code path, the test hook journalWaitMs)
    expect(JOURNAL_WAIT_MS).toBe(120_000);
    const r = runnerWith({ height: () => 400, journal: j, sent, waitMs: 300 });
    await expect(r.runFlow(rawSub(), { openNextTree: false, endpoints: [], jobId: 'J' })).rejects.toThrow(UNSETTLED);
    expect(sent).toEqual([]);
    expect(await j.keys()).toEqual(['pool:J']);
    await expect(r.landedBefore!('J')).rejects.toThrow(UNSETTLED);
    expect(await j.keys()).toEqual(['pool:J']);
  });

  it('a journal that cannot be read at all (the store fails): UNSETTLED, nothing sent', async () => {
    const j = new MemoryStore();
    j.get = async () => { throw new Error('EIO'); };
    const sent: string[] = [];
    const r = runnerWith({ height: () => 900, journal: j, sent, waitMs: 100 });
    await expect(r.runFlow(rawSub(), { openNextTree: false, endpoints: [], jobId: 'J' })).rejects.toThrow(UNSETTLED);
    await expect(r.landedBefore!('J')).rejects.toThrow(UNSETTLED);
    expect(sent).toEqual([]);
  });

  it('expired only past its last valid block height plus the margin', async () => {
    expect(JOURNAL_EXPIRY_MARGIN_BLOCKS).toBe(10);
    for (const [h, runs] of [[500 + JOURNAL_EXPIRY_MARGIN_BLOCKS, false], [500 + JOURNAL_EXPIRY_MARGIN_BLOCKS + 1, true]] as const) {
      const j = new MemoryStore();
      await put(j, 'J', { sigs: ['old'], lvbh: 500 });
      const sent: string[] = [];
      const r = runnerWith({ height: () => h, journal: j, sent, waitMs: 120 });
      const out = await r.runFlow(rawSub(), { openNextTree: false, endpoints: [], jobId: 'J' }).then(() => 'ran', (e: Error) => e.message);
      expect(out === 'ran').toBe(runs);
      expect(sent.includes('vp_vjs')).toBe(runs);
    }
  });

  it('a status read that fails is never taken as "not landed": past the height the runner still waits for a real answer', async () => {
    const j = new MemoryStore();
    await put(j, 'J', { sigs: ['old'], lvbh: 500 });
    const sent: string[] = [];
    let reads = 0;
    const r = runnerWith({ height: () => 900, journal: j, sent, waitMs: 2_000, status: async () => { if (++reads < 6) throw new Error('fetch failed'); return 'ok'; } });
    expect(await r.runFlow(rawSub(), { openNextTree: false, endpoints: [], jobId: 'J' })).toBe('old');
    expect(sent).toEqual([]);
    expect(await j.keys()).toEqual([]);
  });

  it('an entry that cannot be read, or an endpoint with no status reader: a whole blockhash life from now, then the job runs', async () => {
    for (const noStatus of [false, true]) {
      const j = new MemoryStore();
      await put(j, 'J', noStatus ? { sigs: ['old'], lvbh: 500 } : '{"sigs":["o');
      const sent: string[] = [];
      let h = 10_000; // far past any old height: only the height read here counts
      const r = runnerWith({ height: () => h, journal: j, sent, waitMs: 5_000, noStatus });
      const p = r.runFlow(rawSub(), { openNextTree: false, endpoints: [], jobId: 'J' });
      await sleep(150);
      expect(sent).toEqual([]);
      h = 10_000 + 150 + JOURNAL_EXPIRY_MARGIN_BLOCKS; // not yet past
      await sleep(100);
      expect(sent).toEqual([]);
      h += 1;
      expect(await p).toMatch(/^sig-/);
      expect(sent.includes('vp_vjs')).toBe(true);
    }
  });

  it('an entry with no signature (nothing was signed) and a journal that lists every signature failed: the job runs at once', async () => {
    for (const [v, st] of [[{ sigs: [], lvbh: 0 }, null], [{ sigs: ['a', 'b'], lvbh: 500 }, 'err']] as const) {
      const j = new MemoryStore();
      await put(j, 'J', v);
      const sent: string[] = [];
      const r = runnerWith({ height: () => 400, journal: j, sent, status: async () => st });
      expect(await r.runFlow(rawSub(), { openNextTree: false, endpoints: [], jobId: 'J' })).toMatch(/^sig-/);
    }
  });
});

/**
 * An operator buffer whose lease is live and holds `sub`'s flow, as a restarted worker finds it: every chunk written,
 * the two reservations this key's, the receipts as given. The fake endpoint lands every transaction at once; `fail`
 * names the transactions it refuses with a program error.
 */
function opWorld(o: {
  receipts?: (f: number) => { state: number; ts: Uint8Array } | null; aggregated?: boolean; bitmap?: bigint; expiryIn?: bigint; reservedBy?: 'me' | 'other-expired' | 'none';
  fail?: (kind: string, n: number) => boolean | number; budget?: () => { cuLimit: number; cuPrice: bigint }; maxPriorityFeeLamports?: bigint;
  /** runs when a transaction of this kind is about to be sent (before the endpoint sees it) */
  before?: (kind: string, w: { acc: Map<string, Uint8Array> }) => void;
  /** how long the endpoint takes to confirm a transaction it accepted, by its kind (default 0) */
  confirmMs?: (kind: string) => number;
  /** a send that fails on the network (no program error): the runner signs it again when `attempts` allows */
  netFail?: (kind: string, n: number) => boolean; attempts?: number; journal?: MemoryStore; status?: (sig: string) => Promise<'ok' | 'err' | null>;
} = {}) {
  const signer = Keypair.generate();
  const buf = Keypair.generate().publicKey;
  const sub = rawSub();
  const st = decodeStatement(sub.statement);
  const payload = bufferPayload(sub.proof, sub.records);
  const NONCE = 7n;
  const SLOT = 1_000n;
  const acc = new Map<string, Uint8Array>();
  const bitmap = o.bitmap ?? CHUNKS_FULL;
  const data = new Uint8Array(BUFFER_BYTES);
  new DataView(data.buffer).setBigUint64(BUF_CHUNK_BITMAP, bitmap, true);
  for (let c = 0; c < CHUNKS; c++) if (isWritten(bitmap, c)) data.set(chunkBytes(payload, c), BUF_PROOF + CHUNK_BYTES * c);
  acc.set(buf.toBase58(), data);
  const lease = new Uint8Array(104);
  lease.set(new TextEncoder().encode('P1V2LSE'), 0);
  lease.set(signer.publicKey.toBytes(), 40);
  const lv = new DataView(lease.buffer);
  lv.setBigUint64(72, NONCE, true);
  lv.setBigUint64(88, SLOT + (o.expiryIn ?? 2_000n), true);
  lease[96] = 1;
  acc.set(pdas.lease(buf).toBase58(), lease);
  const resKeys = [reservationPda(0n, st.nf1), reservationPda(0n, st.nf2)];
  const reservedBy = o.reservedBy ?? 'me';
  if (reservedBy !== 'none') for (const k of resKeys) {
    const r = new Uint8Array(72);
    r.set(new TextEncoder().encode('P1V2RES'), 0);
    r.set((reservedBy === 'me' ? signer.publicKey : Keypair.generate().publicKey).toBytes(), 16);
    new DataView(r.buffer).setBigUint64(48, reservedBy === 'me' ? 0xffff_ffff_ffff_ffffn : SLOT - 1n, true);
    acc.set(k.toBase58(), r);
  }
  const rcptKeys = receiptsOf(buf, NONCE);
  rcptKeys.forEach((k, f) => {
    const x = new Uint8Array(f < FRAGMENTS ? 80 : 112);
    const r = o.receipts ? o.receipts(f) : { state: 0, ts: new Uint8Array(32) };
    if (r) { x[RCPT_STATE] = r.state; x.set(r.ts, RCPT_TRANSCRIPT_STATE); }
    if (!o.aggregated) acc.set(k.toBase58(), x);
  });
  const aggKey = aggregateOf(buf, NONCE);
  if (o.aggregated) acc.set(aggKey.toBase58(), new Uint8Array(105));
  const sent: string[] = [];
  const counts = new Map<string, number>();
  const logs: string[] = [];
  let failNext: number | null = null;
  let netNext = false;
  let n = 0;
  let lastKind = '';
  const kindOfSig = new Map<string, string>();
  const locked: bigint[] = [];
  // transactions handed to the endpoint and not settled yet, and how many were open when the lease was released
  let open = 0;
  const openAtRelease: number[] = [];
  const rpc: RpcLike = {
    name: 'a',
    latestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1_000 }),
    sendRaw: async () => { if (netNext) { netNext = false; open--; throw new Error('fetch failed'); } if (failNext !== null) { const code = failNext; failNext = null; open--; throw new Error(`{"InstructionError":[1,{"Custom":${code}}]}`); } const sig = `s-${n++}`; kindOfSig.set(sig, lastKind); return sig; },
    confirmed: async (sig) => { const ms = o.confirmMs?.(kindOfSig.get(sig) ?? '') ?? 0; if (ms) await sleep(ms); open--; },
    status: o.status,
  };
  const pool = createOperatorPool([buf]);
  const r = createChainRunner({
    rpcs: [rpc], signer, bufferRentLamports: 1, receiptsRentLamports: 29_844_480, aggregateRentLamports: 1_621_680, digest: () => new Uint8Array(32), rowOf: async () => 3n,
    nfModel: async () => new NfModel(), pa: PA, operatorPool: pool, account: async (k) => acc.get(k.toBase58()) ?? null, slot: async () => SLOT, rebroadcastMs: 0, sendAttempts: o.attempts ?? 1, journal: o.journal,
    log: (l) => logs.push(l), vjsBudget: o.budget ? async () => o.budget!() : undefined, maxPriorityFeeLamports: o.maxPriorityFeeLamports,
    onSend: (_n, ixs) => {
      const kind = kindOf(ixs);
      const c = (counts.get(kind) ?? 0) + 1;
      counts.set(kind, c);
      sent.push(kind);
      lastKind = kind;
      if (kind === 'release_lease') openAtRelease.push(open);
      open++;
      o.before?.(kind, { acc });
      if (o.netFail?.(kind, c)) { netNext = true; return; }
      const bad = o.fail?.(kind, c);
      if (bad) { failNext = bad === true ? 6000 : bad; return; }
      if (kind === 'aggregate_receipts') { acc.set(aggKey.toBase58(), new Uint8Array(105)); for (const k of rcptKeys) acc.delete(k.toBase58()); }
      if (/^lease/.test(kind)) { lv.setBigUint64(72, NONCE + 1n, true); lease[96] = 1; }
      if (kind === 'release_lease') lease[96] = 0;
      if (kind === 'vp_vjs') { locked.push(r.lockedRent!()); for (const k of resKeys) acc.delete(k.toBase58()); lease[96] = 0; }
    },
  });
  const count = (k: string) => sent.filter((x) => x === k).length;
  return { r, sub, sent, count, logs, acc, buf, pool, openAtRelease, aggKey, rcptKeys, locked, run: () => r.runFlow(sub, { openNextTree: false, endpoints: [], jobId: 'JOB' }) };
}
const verifies = (w: { count: (k: string) => number }) => w.count('verify_fragment') + w.count('verify_phase2_part');

describe('(d) the resumed flow on the runner: which verify transactions it sends', () => {
  it('receipts this key verified (parts and fragments, one transcript state): none is sent again', async () => {
    const ts = rb(32);
    const w = opWorld({ receipts: () => ({ state: 1, ts }) });
    await w.run();
    expect([w.count('lease'), w.count('release_lease'), w.count('write_chunk'), verifies(w), w.count('aggregate_receipts'), w.count('vp_vjs')]).toEqual([0, 0, 0, 0, 1, 1]);
  });

  it('every fragment set to state 1 by a third party (another transcript state), no part verified: all 20 are verified again', async () => {
    const theirs = rb(32);
    const w = opWorld({ receipts: (f) => (f < FRAGMENTS ? { state: 1, ts: theirs } : { state: 0, ts: new Uint8Array(32) }) });
    await w.run();
    expect([w.count('verify_fragment'), w.count('verify_phase2_part'), w.count('aggregate_receipts'), w.count('vp_vjs')]).toEqual([16, 4, 1, 1]);
    expect(w.logs.some((l) => /resumed the lease 7 .*61 chunks written, 0 receipts verified/.test(l))).toBe(true);
  });

  it('two fragments overwritten by a third party beside this key\'s receipts: those two alone are verified again', async () => {
    const ts = rb(32);
    const theirs = rb(32);
    const w = opWorld({ receipts: (f) => ({ state: 1, ts: f === 2 || f === 11 ? theirs : ts }) });
    await w.run();
    expect([w.count('verify_fragment'), w.count('verify_phase2_part'), w.count('aggregate_receipts')]).toEqual([2, 0, 1]);
  });

  it('a chunk still missing: no receipt is skipped whatever its state and transcript state (they were set over other bytes), all 20 after the chunk', async () => {
    const ts = rb(32);
    const w = opWorld({ bitmap: CHUNKS_FULL ^ (1n << 5n), receipts: () => ({ state: 1, ts }) });
    await w.run();
    expect([w.count('write_chunk'), w.count('verify_fragment'), w.count('verify_phase2_part'), w.count('aggregate_receipts'), w.count('vp_vjs')]).toEqual([1, 16, 4, 1, 1]);
    expect(w.sent.indexOf('write_chunk')).toBeLessThan(w.sent.findIndex((k) => /^verify/.test(k)));
  });

  it('an aggregation refused on a resumed flow (a receipt did not hold after all): every receipt once more, then the aggregation again', async () => {
    const ts = rb(32);
    const w = opWorld({ receipts: () => ({ state: 1, ts }), fail: (k, n) => k === 'aggregate_receipts' && n === 1 });
    await w.run();
    expect([verifies(w), w.count('aggregate_receipts'), w.count('vp_vjs')]).toEqual([20, 2, 1]);
    expect(w.logs.some((l) => /every receipt is verified again/.test(l))).toBe(true);
  });

  it('a second refusal is final: the flow is cut and its lease released (no loop)', async () => {
    const ts = rb(32);
    const w = opWorld({ receipts: () => ({ state: 1, ts }), fail: (k) => k === 'aggregate_receipts' });
    await expect(w.run()).rejects.toThrow(/6000/);
    expect([verifies(w), w.count('aggregate_receipts'), w.count('vp_vjs'), w.count('release_lease')]).toEqual([20, 2, 0, 1]);
  });
});

describe('(e) the killed worker\'s aggregation lands under the resumed flow', () => {
  it('it closes the receipts while the verify transactions go out: their refusals count as done, no second aggregation, the flow lands', async () => {
    let landed = false;
    const w = opWorld({
      receipts: () => ({ state: 0, ts: new Uint8Array(32) }),
      // the old aggregation lands as the first verify is sent: the aggregate appears, every receipt closes
      before: (kind, x) => { if (!landed && /^verify/.test(kind)) { landed = true; x.acc.set(w.aggKey.toBase58(), new Uint8Array(105)); for (const k of w.rcptKeys) x.acc.delete(k.toBase58()); } },
      fail: (k) => /^verify/.test(k),
    });
    await w.run();
    expect([verifies(w), w.count('aggregate_receipts'), w.count('vp_vjs'), w.count('release_lease')]).toEqual([20, 0, 1, 0]);
  });

  it('a verify refused with no aggregate there is a real failure: the flow is cut', async () => {
    const w = opWorld({ receipts: () => ({ state: 0, ts: new Uint8Array(32) }), fail: (k, n) => k === 'verify_fragment' && n === 3, confirmMs: (k) => (/^verify/.test(k) ? 200 : 0) });
    await expect(w.run()).rejects.toThrow(/6000/);
    expect(w.count('vp_vjs')).toBe(0);
    // every verify of the stage was sent and settled before the flow gave up (none is left in flight on the buffer)
    expect(verifies(w)).toBe(20);
    expect(w.openAtRelease).toEqual([0]);
  });

  it('a chunk stage that fails waits for every chunk write of it to settle before the lease is released', async () => {
    const w = opWorld({ bitmap: 1n, receipts: () => ({ state: 0, ts: new Uint8Array(32) }), fail: (k, n) => k === 'write_chunk' && n === 2, confirmMs: (k) => (k === 'write_chunk' ? 200 : 0) });
    await expect(w.run()).rejects.toThrow(/6000/);
    expect(w.count('write_chunk')).toBe(60);
    expect(verifies(w)).toBe(0);
    // the 59 other chunk writes were still on their way when the second one was refused (each takes 200 ms to confirm
    // here, the stage write none): the release waited for them
    expect(w.openAtRelease).toEqual([0]);
  });
});

describe('the resumable lease: its boundaries and what the flow holds out', () => {
  it('150 slots before its expiry it is resumed, 149 it is released and leased again', async () => {
    const ts = rb(32);
    const at150 = opWorld({ receipts: () => ({ state: 1, ts }), expiryIn: 150n });
    await at150.run();
    expect([at150.count('release_lease'), at150.count('write_chunk')]).toEqual([0, 0]);
    const at149 = opWorld({ receipts: () => ({ state: 1, ts }), expiryIn: 149n });
    await at149.run();
    expect([at149.count('release_lease'), at149.sent.filter((k) => /^lease/.test(k)).length, at149.count('write_chunk')]).toEqual([1, 1, 61]);
  });

  it('reservations that are no longer this key\'s (expired, another payer): not resumed, released and leased again with new ones', async () => {
    const ts = rb(32);
    const w = opWorld({ receipts: () => ({ state: 1, ts }), reservedBy: 'other-expired' });
    await w.run();
    expect([w.count('release_lease'), w.count('lease+vp_reserve'), w.count('write_chunk')]).toEqual([1, 1, 61]);
  });

  it('a lease already aggregated: nothing but the stage write and the pool transaction; the float out counts the bond, the aggregate and both reservations', async () => {
    const w = opWorld({ aggregated: true });
    await w.run();
    expect([w.count('write_chunk'), verifies(w), w.count('aggregate_receipts'), w.count('vp_vjs')]).toEqual([0, 0, 0, 1]);
    expect(w.locked).toEqual([LEASE_BOND + 1_621_680n + 2n * (RES_RENT + RES_BOND)]);
    expect(w.r.lockedRent!()).toBe(0n);
  });

  it('resumed before its aggregation: the receipts\' rent until it lands, the aggregate\'s after, the reservations throughout', async () => {
    const ts = rb(32);
    const w = opWorld({ receipts: () => ({ state: 1, ts }) });
    await w.run();
    expect(w.locked).toEqual([LEASE_BOND + 1_621_680n + 2n * (RES_RENT + RES_BOND)]);
  });
});

describe('(g) a pool transaction signed again while its first signature lands', () => {
  // the first vp_vjs fails on the network (it reached the chain all the same), the runner signs it again, and the
  // second is refused by the program (the first one spent the nullifiers): the flow landed, with the first signature
  const world = (firstLands: boolean) => {
    const journal = new MemoryStore();
    let second = false;
    // every signature the journal was given, in order (the entry itself is removed once the flow landed)
    const sigs: string[] = [];
    const put = journal.put.bind(journal);
    journal.put = async (k: string, v: Uint8Array) => {
      for (const x of (JSON.parse(new TextDecoder().decode(v)) as { sigs: string[] }).sigs) if (!sigs.includes(x)) sigs.push(x);
      return put(k, v);
    };
    const first = async () => sigs[0];
    const w = opWorld({
      aggregated: true, attempts: 2, journal,
      netFail: (k, n) => k === 'vp_vjs' && n === 1,
      fail: (k, n) => { if (k === 'vp_vjs' && n === 2) { second = true; return 6001; } return false; },
      status: async (sig) => (firstLands && second && sig === (await first()) ? 'ok' : null),
    });
    return { w, journal, sigs };
  };

  it('the program refuses the second one and the first one landed: the flow is done with the first signature, the journal entry removed', async () => {
    const { w, journal, sigs } = world(true);
    const sig = await w.run();
    expect(sigs.length).toBe(2);
    expect(sig).toBe(sigs[0]);
    expect([w.count('vp_vjs'), w.count('release_lease')]).toEqual([2, 0]);
    expect(await journal.keys()).toEqual([]);
  });

  it('the program refuses the second one and the first one never landed: the refusal stands, the flow is cut', async () => {
    const { w } = world(false);
    await expect(w.run()).rejects.toThrow(/6001/);
    expect(w.count('vp_vjs')).toBe(2);
  });
});

describe('recover: what a live lease is worth and whose it is', () => {
  it('liveLeaseWorth: the bond and what the aggregate and the receipts hold as read, at 5,080 and at 6,960 lamports a byte', () => {
    // 16 fragment receipts of 80 bytes and 4 part receipts of 112: (128 + 80) and (128 + 112) bytes of rent each
    const receipts = (rate: number) => [...Array.from({ length: 16 }, () => ({ lamports: 208 * rate })), ...Array.from({ length: 4 }, () => ({ lamports: 240 * rate }))];
    // before the aggregation: no aggregate, the 20 receipts
    expect(liveLeaseWorth([null, ...receipts(5_080)])).toBe(LEASE_BOND + 21_783_040n);
    expect(liveLeaseWorth([null, ...receipts(6_960)])).toBe(LEASE_BOND + 29_844_480n);
    // after it: the aggregate (105 bytes), the receipts closed
    expect(liveLeaseWorth([{ lamports: 233 * 5_080 }, ...receipts(0).map(() => null)])).toBe(LEASE_BOND + 1_183_640n);
    expect(liveLeaseWorth([{ lamports: 233 * 6_960 }, ...receipts(0).map(() => null)])).toBe(LEASE_BOND + 1_621_680n);
    expect(liveLeaseWorth([])).toBe(LEASE_BOND);
  });

  it('leaseJob: one candidate is taken unchecked; of several, the first whose proof verifies; none when no proof does', () => {
    let calls = 0;
    const j = (id: string, ok: boolean) => ({ id, ok: () => { calls++; return ok; } });
    expect(leaseJob([])).toBeUndefined();
    expect(leaseJob([j('a', false)])?.id).toBe('a');
    expect(calls).toBe(0);
    expect(leaseJob([j('copy', false), j('real', true), j('late', true)])?.id).toBe('real');
    expect(calls).toBe(2);
    expect(leaseJob([j('x', false), j('y', false)])).toBeUndefined();
  });
});

describe('(f) the runner holds the same ceiling on the budget it reads', () => {
  it('a config price whose fee passes the ceiling: the pool transaction is not sent, the flow is cut', async () => {
    const w = opWorld({ aggregated: true, budget: () => ({ cuLimit: 1_400_000, cuPrice: 1_000_000n }) });
    await expect(w.run()).rejects.toThrow(/priority fee 1400000 lamports .* above the ceiling 219062/);
    expect(w.count('vp_vjs')).toBe(0);
  });

  it('under the ceiling it is sent with its price; resends after a 9133 add up against the same ceiling', async () => {
    const ok = opWorld({ aggregated: true, budget: () => ({ cuLimit: 1_400_000, cuPrice: 156_472n }) });
    await ok.run();
    expect(ok.count('vp_vjs')).toBe(1);
    // two budgets of 150,000 lamports each: the first is sent and refused (9133, the config changed), the second would
    // bring the flow's priority fees to 300,000: not sent
    let reads = 0;
    const two = opWorld({
      aggregated: true, budget: () => (++reads <= 1 ? { cuLimit: 1_000_000, cuPrice: 150_000n } : { cuLimit: 1_200_000, cuPrice: 125_000n }),
      fail: (k, n) => (k === 'vp_vjs' && n === 1 ? 9133 : false),
    });
    await expect(two.run()).rejects.toThrow(/priority fee 300000 lamports/);
    expect(two.count('vp_vjs')).toBe(1);
  });
});
