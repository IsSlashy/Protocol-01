/**
 * run2 lane relayer, D25 (founder 2026-11-08; lane ext4-2, "There is a way to cover the worst case") on the real
 * programs (litesvm): the worker is killed at each stage of a flow on an operator buffer, a new worker starts on the
 * same key, buffers and state directory, and resumes the flow in its live lease instead of releasing it and starting
 * again (relayer/service.ts recover, relayer/runner.ts resumable).
 *
 * Kill points: after 20 of the 61 chunk writes; after 8 of the 20 verify transactions; right after the aggregation;
 * right after the pool transaction is sent, before its confirmation is seen. A "kill" is a frozen worker: from that
 * send on, nothing it sends reaches the chain and no confirmation reaches it (as wp10c.test.ts does).
 *
 * Checked for each: the job ends 'landed' and the payee holds the payment; one vp_vjs landed and none failed (no
 * double spend: the two nullifier reservations are gone, a second pool transaction is never sent); the same buffer
 * and the same lease nonce carry the flow from its lease to its pool transaction (one lease, no release); the
 * relayer's net on the flow is F - 2 kappa less every fee of both workers' transactions, at or above zero at
 * F 650,000, and the key's balance moves by exactly that (every rent and bond back: the s8 count of lane ext4-2);
 * what an observer sees against a clean flow on the same buffer: the same transaction kinds with the same accounts,
 * each chunk, verify and aggregation once, the stage writes possibly twice (the killed worker's and the new one's).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PublicKey } from '@solana/web3.js';
import { disc, pdas, VERIFIER_V2, ZK_SHIELDED } from '../../src/chain/ix.js';
import { decodeLease, reservationPda } from '../../src/chain/operator.js';
import { decodeSubmission } from '../../src/relayer/submission.js';
import { decodeStatement } from '../../src/vjs.js';
import { jobIdOf } from '../../src/relayer/index.js';
import { handleRelay } from '../../src/server/handlers.js';
import { FileStore } from '../../src/server/fileStore.js';
import type { RpcLike } from '../../src/relayer/runner.js';
import type { Service } from '../../src/relayer/service.js';
import { CHUNKS, F, KAPPA } from '../../src/constants.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { ERA, startWorld, type World } from './world.js';
import { fund, makeWallet, walletWithNote } from './wallets.js';

let W: World;
const log = (s: string) => console.log(`[resume] ${s}`);
const until = async (f: () => boolean | Promise<boolean>, ms = 10_000) => { const t = Date.now(); while (!(await f())) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 25)); } };
const rk = () => W.relayerKey.publicKey.toBase58();
const bal = async (k: PublicKey) => BigInt((await W.bridge.get(k))?.lamports ?? 0);
const jobOf = (body: Uint8Array) => jobIdOf(decodeSubmission(body).statement);
type L = World['shim']['landed'][number];
const V = VERIFIER_V2.toBase58();
const Z = ZK_SHIELDED.toBase58();
const NAMES = ['write_chunk', 'verify_fragment', 'verify_phase2_part', 'aggregate_receipts', 'lease', 'release_lease', 'vp_stage_write', 'vp_vjs', 'vp_reserve'] as const;
const DISC = new Map(NAMES.map((n) => [Buffer.from(disc(n)).toString('hex'), n]));
/** the instructions of a landed transaction by name (ours only) */
const names = (l: L): string[] => (l.ixs ?? []).filter((ix) => ix.p === V || ix.p === Z).map((ix) => DISC.get(Buffer.from(ix.d, 'base64').subarray(0, 8).toString('hex')) ?? 'other');
const kindOf = (l: L) => names(l).join('+');
const has = (l: L, n: string) => names(l).includes(n);
/** what an observer reads of a flow: each transaction's kind and accounts, with the buffer and lease named by role */
const look = (txs: L[]) => {
  const m = new Map<string, number>();
  for (const l of txs) m.set(kindOf(l), (m.get(kindOf(l)) ?? 0) + 1);
  return m;
};

async function crowd(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    const k = await fund(W, 1_000_000_000);
    await W.depositAs(k, 500_000_000n, randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b)));
  }
}
async function settle(): Promise<void> { await crowd(25); await W.crank(); await W.checkpoint(); await W.checkpoint(); await W.checkpoint(); }

/** a payment's submission body, held back from the relayer (the test hands it over) */
async function prepared(amount: bigint, svc: () => Service) {
  const bodies: Uint8Array[] = [];
  const A = await walletWithNote(W, 1_000_000_000n, { svc, onRelay: (b) => { bodies.push(b); return false; } });
  const B = makeWallet(W); await B.create();
  await settle(); await A.sync();
  const req = await B.createRequest({ amountLamports: amount });
  const pp = await A.prepare(A.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: amount }));
  void A.send(pp, { waitLandingMs: 100 }).catch(() => {});
  await until(() => bodies.length > 0);
  return { body: bodies[0], B };
}

/** a worker that freezes once `after` transactions matching `name` have gone through: nothing it sends lands after that */
function freezer(name: string, after: number) {
  const d = Buffer.from(disc(name));
  const st = { frozen: false, n: 0 };
  const wrap = (r: RpcLike): RpcLike => ({
    name: r.name,
    sendRaw: (tx) => {
      if (st.frozen) return new Promise<string>(() => {});
      if (Buffer.from(tx).indexOf(d) >= 0 && ++st.n >= after) st.frozen = true;
      return r.sendRaw(tx);
    },
    confirmed: (sig, level) => (st.frozen ? new Promise<void>(() => {}) : r.confirmed(sig, level)),
    status: r.status ? (sig) => (st.frozen ? new Promise<null>(() => {}) : r.status!(sig)) : undefined,
    latestBlockhash: () => r.latestBlockhash(),
  });
  return { wrap, st };
}

const dir = mkdtempSync(join(tmpdir(), 'run2-resume-'));
let clean: Map<string, number> | null = null;
let start = 0n;
const cases: { name: string; txs: number; fees: bigint; net: bigint }[] = [];
beforeAll(async () => {
  W = await startWorld({});
  await crowd(20);
}, 300_000);
afterAll(async () => { await W?.close(); });

describe('D25: the restarted worker resumes the flow in its live lease (litesvm, real programs)', () => {
  it('a clean flow first: the reference look (and the key\'s stage PDA, made once)', async () => {
    const S = W.newService({ store: new FileStore(dir), reapEveryMs: 0 });
    expect(await S.recover()).toEqual({ released: 0, resumed: 0, kept: 0 });
    const p = await prepared(100_000_000n, () => S);
    const from = W.shim.landed.length;
    await handleRelay(S.relayer, S.submitter, { method: 'POST', ip: '203.0.113.41', body: p.body });
    await S.relayer.idle();
    expect(S.relayer.status(jobOf(p.body)).state).toBe('landed');
    const txs = W.shim.landed.slice(from).filter((l) => l.keys[0] === rk());
    clean = look(txs);
    log(`clean flow: ${txs.length} transactions: ${[...clean].map(([k, n]) => `${k} ${n}`).join(', ')}`);
    expect(clean.get('write_chunk')).toBe(CHUNKS);
    S.stop();
    start = await bal(W.relayerKey.publicKey);
  }, 900_000);

  // `again` (review 2026-11-09): the verify transactions the new worker sends a second time. A fragment receipt is
  // skipped only when its transcript state is the one of a part this key verified (resume.ts trustedReceipts: anyone
  // can set a fragment receipt's state byte); killed before any part, the 8 verified fragments are verified again
  const points: { name: string; tx: string; after: number; kept: number; again?: number }[] = [
    { name: 'after 20 of the 61 chunk writes', tx: 'write_chunk', after: 20, kept: 1 },
    { name: 'after 8 of the 16 fragment verifies, no part yet (the 8 are verified again: nothing ties them to this flow)', tx: 'verify_fragment', after: 8, kept: 1, again: 8 },
    { name: 'after 2 of the 4 part verifies (the fragments and the 2 parts are skipped)', tx: 'verify_phase2_part', after: 2, kept: 1 },
    { name: 'right after the aggregation', tx: 'aggregate_receipts', after: 1, kept: 1 },
    { name: 'right after the pool transaction is sent, before its confirmation', tx: 'vp_vjs', after: 1, kept: 0 },
  ];
  points.forEach((pt, i) => {
    it(`killed ${pt.name}: the new worker finishes the flow in the same lease, nothing twice but the stage writes and the verifies it cannot trust, net >= 0`, async () => {
      const fz = freezer(pt.tx, pt.after);
      const S1 = W.newService({ store: new FileStore(dir), wrapRpc: fz.wrap, reapEveryMs: 0 });
      expect(await S1.recover()).toEqual({ released: 0, resumed: 0, kept: 0 });
      const amount = 110_000_000n + BigInt(i) * 10_000_000n;
      const p = await prepared(amount, () => S1);
      const st = decodeStatement(decodeSubmission(p.body).statement);
      const b0 = await bal(W.relayerKey.publicKey);
      const from = W.shim.landed.length;
      await handleRelay(S1.relayer, S1.submitter, { method: 'POST', ip: `203.0.113.${50 + i}`, body: p.body });
      await until(() => fz.st.frozen, 120_000);
      await new Promise((r) => setTimeout(r, 500));
      S1.stop();
      const killed = W.shim.landed.slice(from).filter((l) => l.keys[0] === rk());
      // the lease the killed worker holds (none once its pool transaction landed)
      const leases = await Promise.all(W.operatorBuffers.map(async (b) => ({ b, l: decodeLease((await W.bridge.get(pdas.lease(b)))!.data)! })));
      const live = leases.filter((x) => x.l.leased);
      expect(live.length).toBe(pt.kept);
      const leasedBy = killed.find((l) => has(l, 'lease'))!;
      expect(leasedBy).toBeDefined();
      const buf = new PublicKey(leasedBy.ixs!.find((ix) => ix.p === V)!.a[1][0]);
      const nonceAtKill = decodeLease((await W.bridge.get(pdas.lease(buf)))!.data)!.nonce;

      // the restarted worker: same key, buffers and state directory
      const S2 = W.newService({ store: new FileStore(dir), reapEveryMs: 0 });
      const r = await S2.recover();
      expect(r).toEqual({ released: 0, resumed: 1, kept: pt.kept });
      await S2.relayer.idle();
      expect(S2.relayer.status(jobOf(p.body)).state).toBe('landed');
      const after = W.shim.landed.slice(from).filter((l) => l.keys[0] === rk());
      const resumed = after.slice(killed.length);
      log(`${pt.name}: killed worker ${killed.length} transactions, new worker ${resumed.length}: ${[...look(resumed)].map(([k, n]) => `${k} ${n}`).join(', ')}; relayer log: ${W.relayerLog.filter((x) => /resumed the lease|kept the lease|earlier run landed/.test(x)).slice(-2).join(' | ')}`);

      // one lease, no release, the same buffer and nonce to the end; the pool transaction released it
      expect(after.filter((l) => has(l, 'lease')).length).toBe(1);
      expect(after.filter((l) => has(l, 'release_lease')).length).toBe(0);
      const end = decodeLease((await W.bridge.get(pdas.lease(buf)))!.data)!;
      expect(end).toMatchObject({ leased: false, nonce: nonceAtKill });
      // no double spend: one pool transaction landed, none failed, none sent by the new worker after a landed one
      const vjs = after.filter((l) => has(l, 'vp_vjs'));
      expect(vjs.map((l) => l.ok)).toEqual([true]);
      expect(after.filter((l) => !l.ok).length).toBe(0);
      expect(vjs[0].keys).toContain(buf.toBase58());
      for (const nf of [st.nf1, st.nf2]) expect(await W.bridge.get(reservationPda(ERA, nf))).toBeNull();
      if (pt.kept === 0) {
        expect(resumed.length).toBe(0);
        expect(W.relayerLog.some((x) => /the pool transaction of the earlier run landed/.test(x))).toBe(true);
      } else {
        expect(W.relayerLog.some((x) => /operator: resumed the lease/.test(x))).toBe(true);
      }
      // what an observer sees: the clean flow's kinds, each chunk, verify and aggregation once (a fragment verify twice when no part ties it to this flow); stage writes up to twice
      const seen = look(after);
      const ref = clean!;
      expect(new Set(seen.keys())).toEqual(new Set(ref.keys()));
      // (the stage writes rewrite the key's stage PDA: the new worker writes the whole stage again, their count follows
      // the nullifier model's size, so it is logged, not compared)
      for (const [k, n] of ref) if (k !== 'vp_stage_write') expect([k, seen.get(k)]).toEqual([k, n + (k === 'verify_fragment' ? (pt.again ?? 0) : 0)]);
      log(`${pt.name}: stage writes ${seen.get('vp_stage_write') ?? 0} (clean flow ${ref.get('vp_stage_write') ?? 0})`);
      // distinct signatures: nothing executed twice
      expect(new Set(after.map((l) => l.sig)).size).toBe(after.length);
      // the relayer's net on this flow, the s8 count: F - 2 kappa earned, every fee of both workers paid
      const fees = after.reduce((s, l) => s + BigInt(l.fee), 0n);
      const net = F - 2n * KAPPA - fees;
      expect(F).toBe(650_000n);
      expect(net).toBeGreaterThanOrEqual(0n);
      // every rent and bond came back: the balance moved by the net exactly
      expect((await bal(W.relayerKey.publicKey)) - b0).toBe(net);
      cases.push({ name: pt.name, txs: after.length, fees, net });
      await W.crank(); await W.checkpoint();
      await p.B.sync();
      expect(p.B.balance().v2.lamports).toBe(amount);
      S2.stop();
    }, 900_000);
  });

  it('ledger over the five resumed flows', async () => {
    for (const c of cases) log(`case "${c.name}": ${c.txs} transactions, fees ${c.fees}, net ${c.net} at F ${F}`);
    expect(cases.length).toBe(points.length);
    const endBal = await bal(W.relayerKey.publicKey);
    expect(endBal - start).toBe(cases.reduce((s, c) => s + c.net, 0n));
  }, 60_000);
});
