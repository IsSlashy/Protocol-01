/**
 * run2 lane relayer, the repair after the review of 2026-11-09, on the real programs (litesvm). D25 (a restarted
 * worker resumes a flow in its live lease) in the cases the first suite (resume.test.ts) did not reach:
 *
 * 1. the pool transaction was signed and journalled and never reached the chain, and the cluster is slow: its
 *    signature stays unknown for more than 60 s before its blockhash expires. The lease kept for the job must still be
 *    there (it was released after a 60 s clock, and the flow ran again in full, at a loss);
 * 2. the restarted worker is killed again while it waits on that journal: the job must still be in the store (it was
 *    deleted before the wait, and the payment was lost);
 * 3. a third party sets every fragment receipt of the new lease to "verified" over the PREVIOUS flow's bytes, between
 *    the lease and the first chunk write, and the worker is killed after its last chunk: the resumed flow must not
 *    trust those receipts (it did, and its aggregation was refused);
 * 4. after a restart with a live lease, that buffer goes to no other job until a blockhash life has passed (a killed
 *    worker's late chunk write names no lease nonce and would overwrite the next job's chunk).
 *
 * The shim's block height is moved by the test here (Shim.blockHeight): a blockhash read at height h is valid
 * through h + 150, as on a cluster. A "kill" is a frozen worker: nothing it sends reaches the chain any more.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PublicKey } from '@solana/web3.js';
import { disc, pdas, receiptsOf, verifyFragment, VERIFIER_V2, ZK_SHIELDED } from '../../src/chain/ix.js';
import { decodeLease, reservationPda } from '../../src/chain/operator.js';
import { decodeSubmission } from '../../src/relayer/submission.js';
import { decodeStatement } from '../../src/vjs.js';
import { jobIdOf } from '../../src/relayer/index.js';
import { handleRelay } from '../../src/server/handlers.js';
import { FileStore } from '../../src/server/fileStore.js';
import { BLOCKHASH_LIFE_BLOCKS, JOURNAL_EXPIRY_MARGIN_BLOCKS, type RpcLike } from '../../src/relayer/runner.js';
import { RCPT_STATE } from '../../src/relayer/resume.js';
import { perFlowLamports, PER_FLOW_BUFFER_RENT, type Service } from '../../src/relayer/service.js';
import { DEFAULT_ABUSE } from '../../src/relayer/guards.js';
import { AGGREGATE_RENT } from '../../src/chain/ix.js';
import { LEASE_BOND, RES_BOND, RES_RENT } from '../../src/chain/operator.js';
import { CHUNKS, F, FRAGMENTS, KAPPA } from '../../src/constants.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { ERA, startWorld, type World } from './world.js';
import { fund, makeWallet, walletWithNote } from './wallets.js';

let W: World;
const log = (s: string) => console.log(`[resumeRepair] ${s}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (f: () => boolean | Promise<boolean>, ms = 10_000) => { const t = Date.now(); while (!(await f())) { if (Date.now() - t > ms) throw new Error('timeout'); await sleep(25); } };
const rk = () => W.relayerKey.publicKey.toBase58();
const bal = async (k: PublicKey) => BigInt((await W.bridge.get(k))?.lamports ?? 0);
const jobOf = (body: Uint8Array) => jobIdOf(decodeSubmission(body).statement);
type L = World['shim']['landed'][number];
const V = VERIFIER_V2.toBase58();
const Z = ZK_SHIELDED.toBase58();
const NAMES = ['write_chunk', 'verify_fragment', 'verify_phase2_part', 'aggregate_receipts', 'lease', 'release_lease', 'vp_stage_write', 'vp_vjs', 'vp_reserve'] as const;
const DISC = new Map(NAMES.map((n) => [Buffer.from(disc(n)).toString('hex'), n]));
const names = (l: L): string[] => (l.ixs ?? []).filter((ix) => ix.p === V || ix.p === Z).map((ix) => DISC.get(Buffer.from(ix.d, 'base64').subarray(0, 8).toString('hex')) ?? 'other');
const has = (l: L, n: string) => names(l).includes(n);
const count = (txs: L[], n: string) => txs.filter((l) => has(l, n)).length;
/** the buffer a landed verifier instruction names (its second account) */
const bufferOf = (l: L, n: string) => new PublicKey(l.ixs!.find((ix) => ix.p === V && DISC.get(Buffer.from(ix.d, 'base64').subarray(0, 8).toString('hex')) === n)!.a[1][0]);
const mine = (from: number) => W.shim.landed.slice(from).filter((l) => l.keys[0] === rk());
/** the test's block height (the shim serves it): a blockhash read at h expires past h + 150 */
const H = { h: 1_000 };
// (?? 0: the red run of this file on the sources before the repair, which have no margin: logs/run2/relayer/r02-red-litesvm.log)
const expire = () => { H.h += BLOCKHASH_LIFE_BLOCKS + (JOURNAL_EXPIRY_MARGIN_BLOCKS ?? 0) + 1; };

async function crowd(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    const k = await fund(W, 1_000_000_000);
    await W.depositAs(k, 500_000_000n, randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b)));
  }
}
async function settle(): Promise<void> { await crowd(25); await W.crank(); await W.checkpoint(); await W.checkpoint(); await W.checkpoint(); }

/** a payment's submission body, held back from the relayer (the test hands it over) */
async function prepared(amount: bigint, svc: () => Service, settled = true) {
  const bodies: Uint8Array[] = [];
  const A = await walletWithNote(W, 1_000_000_000n, { svc, onRelay: (b) => { bodies.push(b); return false; } });
  const B = makeWallet(W); await B.create();
  if (settled) { await settle(); await A.sync(); }
  const make = async () => {
    const req = await B.createRequest({ amountLamports: amount });
    const pp = await A.prepare(A.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: amount }));
    void A.send(pp, { waitLandingMs: 100 }).catch(() => {});
    await until(() => bodies.length > 0);
    return bodies[0];
  };
  return { A, B, make };
}

/**
 * A worker that can be killed. `at`: it freezes when the `after`-th transaction carrying instruction `name` is about
 * to be sent; that transaction is forwarded unless `swallow` (signed, journalled, never on the chain). `gate`: awaited
 * before every transaction carrying `gate.name` is forwarded. `kill()` freezes it at once.
 */
function worker(o: { at?: { name: string; after: number; swallow?: boolean }; gate?: { name: string; run: () => Promise<void> } } = {}) {
  const st = { frozen: false, n: 0 };
  const d = o.at ? Buffer.from(disc(o.at.name)) : null;
  const g = o.gate ? Buffer.from(disc(o.gate.name)) : null;
  const never = <T>() => new Promise<T>(() => {});
  const wrap = (r: RpcLike): RpcLike => ({
    name: r.name,
    sendRaw: async (tx) => {
      if (st.frozen) return never<string>();
      if (g && Buffer.from(tx).indexOf(g) >= 0) await o.gate!.run();
      if (st.frozen) return never<string>();
      if (d && Buffer.from(tx).indexOf(d) >= 0 && ++st.n >= o.at!.after) {
        st.frozen = true;
        if (o.at!.swallow) return never<string>();
      }
      return r.sendRaw(tx);
    },
    confirmed: (sig, level) => (st.frozen ? never<void>() : r.confirmed(sig, level)),
    status: r.status ? (sig) => (st.frozen ? never<null>() : r.status!(sig)) : undefined,
    latestBlockhash: () => (st.frozen ? never() : r.latestBlockhash()),
  });
  return { wrap, st, kill: () => { st.frozen = true; } };
}

const dir = mkdtempSync(join(tmpdir(), 'run2-resume-repair-'));
const storeKeys = async () => (await new FileStore(dir).keys()).filter((k) => /^(job|pool):/.test(k)).sort();
const liveLeases = async () => (await Promise.all(W.operatorBuffers.map(async (b) => ({ b, l: decodeLease((await W.bridge.get(pdas.lease(b)))!.data)! })))).filter((x) => x.l.leased);

beforeAll(async () => {
  W = await startWorld({});
  W.shim.blockHeight = () => H.h;
  await crowd(20);
}, 300_000);
afterAll(async () => { await W?.close(); });

/** the checks every resumed flow of this file ends with: landed, one lease, no release, no double spend, the net and the balance */
async function ended(p: { body: Uint8Array; B: Awaited<ReturnType<typeof prepared>>['B']; amount: bigint }, from: number, b0: bigint, S: Service, buf: PublicKey, nonce: bigint, name: string) {
  expect(S.relayer.status(jobOf(p.body)).state).toBe('landed');
  const after = mine(from);
  expect([count(after, 'lease'), count(after, 'release_lease')]).toEqual([1, 0]);
  expect(decodeLease((await W.bridge.get(pdas.lease(buf)))!.data)!).toMatchObject({ leased: false, nonce });
  const vjs = after.filter((l) => has(l, 'vp_vjs'));
  expect(vjs.map((l) => l.ok)).toEqual([true]);
  expect(after.filter((l) => !l.ok).length).toBe(0);
  const st = decodeStatement(decodeSubmission(p.body).statement);
  for (const nf of [st.nf1, st.nf2]) expect(await W.bridge.get(reservationPda(ERA, nf))).toBeNull();
  expect(new Set(after.map((l) => l.sig)).size).toBe(after.length);
  const fees = after.reduce((s, l) => s + BigInt(l.fee), 0n);
  const net = F - 2n * KAPPA - fees;
  expect(F).toBe(650_000n);
  expect(net).toBeGreaterThanOrEqual(0n);
  expect((await bal(W.relayerKey.publicKey)) - b0).toBe(net);
  expect(await storeKeys()).toEqual([]);
  log(`${name}: ${after.length} relayer transactions over every worker, fees ${fees}, net ${net} at F ${F}`);
  await W.crank(); await W.checkpoint();
  await p.B.sync();
  expect(p.B.balance().v2.lamports).toBe(p.amount);
  return { after, net };
}

describe('D25 after the review of 2026-11-09 (litesvm, real programs)', () => {
  it('a clean flow first (the key\'s stage PDA made once, a previous flow\'s bytes in the first buffer)', async () => {
    const S = W.newService({ store: new FileStore(dir), reapEveryMs: 0 });
    expect(await S.recover()).toEqual({ released: 0, resumed: 0, kept: 0 });
    const p = await prepared(100_000_000n, () => S);
    const body = await p.make();
    const from = W.shim.landed.length;
    await handleRelay(S.relayer, S.submitter, { method: 'POST', ip: '203.0.113.61', body });
    await S.relayer.idle();
    expect(S.relayer.status(jobOf(body)).state).toBe('landed');
    expect(count(mine(from), 'write_chunk')).toBe(CHUNKS);
    S.stop();
  }, 900_000);

  it('1. the pool transaction signed and never on the chain, unknown for 65 s on a slow cluster: the lease is still kept, the flow ends in it, net >= 0', async () => {
    const k = worker({ at: { name: 'vp_vjs', after: 1, swallow: true } });
    const S1 = W.newService({ store: new FileStore(dir), wrapRpc: k.wrap, reapEveryMs: 0 });
    expect(await S1.recover()).toEqual({ released: 0, resumed: 0, kept: 0 });
    const amount = 110_000_000n;
    const p = await prepared(amount, () => S1);
    const body = await p.make();
    const id = jobOf(body);
    const b0 = await bal(W.relayerKey.publicKey);
    const from = W.shim.landed.length;
    await handleRelay(S1.relayer, S1.submitter, { method: 'POST', ip: '203.0.113.62', body });
    await until(() => k.st.frozen, 120_000);
    await sleep(300);
    S1.stop();
    const killed = mine(from);
    expect(count(killed, 'vp_vjs')).toBe(0);
    expect(count(killed, 'aggregate_receipts')).toBe(1);
    // the journal names the pool transaction that never left; the job is in the store
    expect(await storeKeys()).toEqual([`job:${id}`, `pool:${id}`]);
    const buf = bufferOf(killed.find((l) => has(l, 'lease'))!, 'lease');
    const nonce = decodeLease((await W.bridge.get(pdas.lease(buf)))!.data)!.nonce;

    const S2 = W.newService({ store: new FileStore(dir), reapEveryMs: 0 });
    expect(await S2.recover()).toEqual({ released: 0, resumed: 1, kept: 1 });
    // the cluster is slow: the signature stays unknown and unexpired past the 60 s the hold used to last
    await sleep(65_000);
    expect(count(mine(from), 'release_lease')).toBe(0);
    expect((await liveLeases()).map((x) => x.b.toBase58())).toEqual([buf.toBase58()]);
    expect(S2.relayer.status(id).state).toBe('running');
    expect(await storeKeys()).toEqual([`job:${id}`, `pool:${id}`]);
    // its blockhash expires: the earlier pool transaction can no longer land, the job runs in its lease
    expire();
    await S2.relayer.idle();
    const { after } = await ended({ body, B: p.B, amount }, from, b0, S2, buf, nonce, 'pool transaction never sent');
    const resumed = after.slice(killed.length);
    // the new worker sent the stage write(s) and the pool transaction, nothing else
    expect(resumed.every((l) => has(l, 'vp_stage_write') || has(l, 'vp_vjs'))).toBe(true);
    expect(count(resumed, 'vp_vjs')).toBe(1);
    expect(W.relayerLog.some((x) => /operator: resumed the lease .*aggregated/.test(x))).toBe(true);
    S2.stop();
  }, 900_000);

  it('2. the restarted worker is killed again while it waits on the journal: the job is still in the store and the third worker lands it', async () => {
    const k = worker({ at: { name: 'vp_vjs', after: 1, swallow: true } });
    const S1 = W.newService({ store: new FileStore(dir), wrapRpc: k.wrap, reapEveryMs: 0 });
    expect(await S1.recover()).toEqual({ released: 0, resumed: 0, kept: 0 });
    const amount = 120_000_000n;
    const p = await prepared(amount, () => S1);
    const body = await p.make();
    const id = jobOf(body);
    const b0 = await bal(W.relayerKey.publicKey);
    const from = W.shim.landed.length;
    await handleRelay(S1.relayer, S1.submitter, { method: 'POST', ip: '203.0.113.63', body });
    await until(() => k.st.frozen, 120_000);
    await sleep(300);
    S1.stop();
    const killed = mine(from);
    const buf = bufferOf(killed.find((l) => has(l, 'lease'))!, 'lease');
    const nonce = decodeLease((await W.bridge.get(pdas.lease(buf)))!.data)!.nonce;

    // the second worker starts, waits on the journal (the signature is unknown, not expired), and is killed there
    const k2 = worker();
    const S2 = W.newService({ store: new FileStore(dir), wrapRpc: k2.wrap, reapEveryMs: 0 });
    expect(await S2.recover()).toEqual({ released: 0, resumed: 1, kept: 1 });
    await sleep(1_500);
    k2.kill();
    S2.stop();
    expect(await storeKeys()).toEqual([`job:${id}`, `pool:${id}`]);
    expect(count(mine(from), 'release_lease')).toBe(0);

    // the third worker finds the job, its journal and its lease
    const S3 = W.newService({ store: new FileStore(dir), reapEveryMs: 0 });
    expect(await S3.recover()).toEqual({ released: 0, resumed: 1, kept: 1 });
    expire();
    await S3.relayer.idle();
    await ended({ body, B: p.B, amount }, from, b0, S3, buf, nonce, 'killed twice, the second time in the journal wait');
    S3.stop();
  }, 900_000);

  it('5. a float near its floor: what the kept lease holds out of the key counts in the budget\'s worth, the resumed job is not shed', async () => {
    const k = worker({ at: { name: 'aggregate_receipts', after: 1 } });
    const S1 = W.newService({ store: new FileStore(dir), wrapRpc: k.wrap, reapEveryMs: 0 });
    expect(await S1.recover()).toEqual({ released: 0, resumed: 0, kept: 0 });
    const amount = 125_000_000n;
    const p = await prepared(amount, () => S1);
    const body = await p.make();
    const b0 = await bal(W.relayerKey.publicKey);
    const from = W.shim.landed.length;
    await handleRelay(S1.relayer, S1.submitter, { method: 'POST', ip: '203.0.113.65', body });
    await until(() => k.st.frozen, 120_000);
    await until(() => count(mine(from), 'aggregate_receipts') >= 1, 30_000);
    await sleep(300);
    S1.stop();
    const killed = mine(from);
    expect(count(killed, 'vp_vjs')).toBe(0);
    const buf = bufferOf(killed.find((l) => has(l, 'lease'))!, 'lease');
    const nonce = decodeLease((await W.bridge.get(pdas.lease(buf)))!.data)!.nonce;
    // the aggregated lease holds the bond, the aggregate's rent and the two reservations out of the key
    const out = LEASE_BOND + BigInt(AGGREGATE_RENT) + 2n * (RES_RENT + RES_BOND);
    expect(out).toBe(16_405_680n);
    const perFlow = perFlowLamports({ operator: true, bufferRentLamports: PER_FLOW_BUFFER_RENT, flowCostLamports: DEFAULT_ABUSE.flowCostLamports });
    expect(perFlow).toBe(46_680_160n);
    // the floor leaves room for exactly one flow when that outlay counts, 1,000,000 lamports to spare; without it the
    // key reads 15,405,680 lamports short and the job is shed as "budget" after the wait (3 s here)
    const balance = await bal(W.relayerKey.publicKey);
    const floor = balance + out - perFlow - 1_000_000n;
    const S2 = W.newService({ store: new FileStore(dir), reapEveryMs: 0, budget: { floorLamports: floor, maxWaitMs: 3_000 } });
    expect(await S2.recover()).toEqual({ released: 0, resumed: 1, kept: 1 });
    await S2.relayer.idle();
    const { after } = await ended({ body, B: p.B, amount }, from, b0, S2, buf, nonce, 'float near its floor');
    const resumed = after.slice(killed.length);
    expect(resumed.every((l) => has(l, 'vp_stage_write') || has(l, 'vp_vjs'))).toBe(true);
    expect(W.relayerLog.slice(-40).some((x) => /shed: budget/.test(x))).toBe(false);
    S2.stop();
  }, 900_000);

  it('3. every fragment receipt of the new lease set to verified by a third party over the previous flow\'s bytes; 4. the buffer cools after the restart', async () => {
    const attacker = await fund(W, 1_000_000_000);
    let attacked: Promise<void> | null = null;
    let target: { buf: PublicKey; nonce: bigint } | null = null;
    let flowFrom = 0;
    /** between the lease and the first chunk write: verify_fragment of every fragment of the NEW nonce with the PREVIOUS flow's digest */
    const attack = async () => {
      const lease = mine(flowFrom).find((l) => has(l, 'lease'))!;
      const buf = bufferOf(lease, 'lease');
      const nonce = decodeLease((await W.bridge.get(pdas.lease(buf)))!.data)!.nonce;
      // the previous flow on this buffer: its digest is in its own verify_fragment transactions, public
      const prev = W.shim.landed.slice(0, flowFrom).filter((l) => has(l, 'verify_fragment') && bufferOf(l, 'verify_fragment').equals(buf)).at(-1);
      expect(prev).toBeDefined();
      const data = Buffer.from(prev!.ixs!.find((ix) => ix.p === V)!.d, 'base64');
      const digest = new Uint8Array(data.subarray(8, 40));
      const rc = receiptsOf(buf, nonce);
      for (let f = 0; f < FRAGMENTS; f++) await W.sendWire(verifyFragment(attacker.publicKey, buf, rc[f], digest, f, pdas.lease(buf)), [attacker]);
      target = { buf, nonce };
      log(`attack: ${FRAGMENTS} verify_fragment of nonce ${nonce} over the previous flow's bytes, by another key, all accepted`);
    };
    const k = worker({ at: { name: 'write_chunk', after: CHUNKS }, gate: { name: 'write_chunk', run: () => (attacked ??= attack()) } });
    const S1 = W.newService({ store: new FileStore(dir), wrapRpc: k.wrap, reapEveryMs: 0 });
    expect(await S1.recover()).toEqual({ released: 0, resumed: 0, kept: 0 });
    const amount = 130_000_000n;
    const p = await prepared(amount, () => S1);
    const body = await p.make();
    const b0 = await bal(W.relayerKey.publicKey);
    const from = W.shim.landed.length;
    flowFrom = from;
    await handleRelay(S1.relayer, S1.submitter, { method: 'POST', ip: '203.0.113.64', body });
    await until(() => k.st.frozen, 120_000);
    // the 61 chunk writes left the worker together when the gate opened: wait until the chain has executed them all
    await until(() => count(mine(from), 'write_chunk') >= CHUNKS, 30_000).catch(() => {
      log(`after the freeze: ${mine(from).map((l) => `${names(l).join('+')}${l.ok ? '' : '!'}`).join(' ')} | n ${k.st.n} | ${W.relayerLog.slice(-12).join(' | ')}`);
    });
    await sleep(500);
    S1.stop();
    const killed = mine(from);
    expect([count(killed, 'write_chunk'), count(killed, 'verify_fragment'), count(killed, 'verify_phase2_part')]).toEqual([CHUNKS, 0, 0]);
    const { buf, nonce } = target!;
    // what the restart finds: every fragment receipt reads "verified", no part does
    const states = await Promise.all(receiptsOf(buf, nonce).map(async (r) => (await W.bridge.get(r))!.data[RCPT_STATE]));
    expect(states).toEqual([...Array.from({ length: FRAGMENTS }, () => 1), 0, 0, 0, 0]);

    const S2 = W.newService({ store: new FileStore(dir), reapEveryMs: 0 });
    expect(await S2.recover()).toEqual({ released: 0, resumed: 1, kept: 1 });
    await S2.relayer.idle();
    const { after } = await ended({ body, B: p.B, amount }, from, b0, S2, buf, nonce, 'fragment receipts set by a third party');
    const resumed = after.slice(killed.length);
    // none of the third party's receipts was trusted: all 20 verified by the relayer, one aggregation, accepted
    expect([count(resumed, 'write_chunk'), count(resumed, 'verify_fragment'), count(resumed, 'verify_phase2_part'), count(resumed, 'aggregate_receipts')]).toEqual([0, FRAGMENTS, 4, 1]);
    expect(W.relayerLog.some((x) => new RegExp(`operator: resumed the lease ${nonce} .*${CHUNKS} chunks written, 0 receipts verified`).test(x))).toBe(true);

    // 4. the buffer's lease was live at the restart: it cools. Two jobs at once both go through the OTHER buffer
    expect(W.relayerLog.some((x) => /recover: the buffer .* cools for a blockhash life/.test(x))).toBe(true);
    const other = W.operatorBuffers.find((b) => !b.equals(buf))!;
    const q = await Promise.all([140_000_000n, 150_000_000n, 160_000_000n, 170_000_000n].map((a) => prepared(a, () => S2, false)));
    await settle();
    const bodies: Uint8Array[] = [];
    for (const x of q) { await x.A.sync(); bodies.push(await x.make()); }
    const run2 = async (bs: Uint8Array[], ips: number) => {
      const at = W.shim.landed.length;
      await Promise.all(bs.map((b, i) => handleRelay(S2.relayer, S2.submitter, { method: 'POST', ip: `203.0.113.${ips + i}`, body: b })));
      await S2.relayer.idle();
      for (const b of bs) expect(S2.relayer.status(jobOf(b)).state).toBe('landed');
      return mine(at).filter((l) => has(l, 'lease')).map((l) => bufferOf(l, 'lease').toBase58());
    };
    const cold = await run2(bodies.slice(0, 2), 70);
    expect(cold).toEqual([other.toBase58(), other.toBase58()]);
    // a blockhash life later the buffer serves again: two jobs at once take one buffer each
    expire();
    await sleep(3_000);
    const warm = await run2(bodies.slice(2, 4), 80);
    expect([...warm].sort()).toEqual([buf.toBase58(), other.toBase58()].sort());
    log(`cooling: 2 jobs at once while ${buf.toBase58().slice(0, 8)} cooled both leased ${other.toBase58().slice(0, 8)}; after a blockhash life 2 jobs at once leased one buffer each`);
    S2.stop();
  }, 900_000);
});
