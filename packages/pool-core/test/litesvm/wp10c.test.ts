/**
 * WP10c (founder point 45, item 7) on the real programs (litesvm): abuse and failure cases against our relayer with
 * its operator buffers and the on-chain nullifier reservation, each checked on the chain, then a balance ledger of
 * the relayer key over the whole file: every lamport accounted for, and the net of the completed flows at least zero.
 *
 * - an invalid proof: zero on-chain transactions;
 * - a stale proof (its t_hi closer than the headroom): refused off-chain, zero transactions;
 * - a double-spend race, relayer first: the rival (the sender's own lease path) fails at its first transaction;
 * - the race the other way, then griefing: a rival or a third party holding the reservation makes our relayer send
 *   nothing; after its expiry the owner pays again and the blocker's bond goes to the fee pot;
 * - a client killed right after its submission: the flow completes;
 * - the worker killed after its tx A: the restarted worker releases the empty lease and finishes the persisted job
 *   (a lease holding the job's chunks is resumed instead: run2 relayer D25, resume.test.ts);
 * - D12: the worker killed right after its aggregation, its state lost: the restart releases the lease naming the
 *   aggregate, and the body sent again lands;
 * - a dropped transaction: sent again (same signature), the flow lands with no failed transaction.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair, PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { AGGREGATE_RENT, disc, pdas, receiptsOf, VERIFIER_V2, ZK_SHIELDED } from '../../src/chain/ix.js';
import { leaseBuffer, RES_RENT } from '../../src/chain/operator.js';
import { planFlow } from '../../src/chain/flow.js';
import { stagePayload } from '../../src/chain/nft.js';
import { bufferPayload } from '../../src/vjs.js';
import { PoolReplica } from '../../src/sync.js';
import { NoteHashes } from '../../src/hashes.js';
import { nfModelWithTail } from '../../src/relayer/service.js';
import { rowOfTable } from '../../src/relayer/precheck.js';
import { parseConfig, readPoolAccounts } from '../../src/relayer/chainView.js';
import { BUFFER_BYTES, PROFILE_V61 } from '../../src/constants.js';
import type { Submission } from '../../src/relayer/submission.js';
import { w } from '../fixture.js';
import { decodeLease, decodeReservation, RES_BOND, reservationPda, vpReserve } from '../../src/chain/operator.js';
import { decodeSubmission } from '../../src/relayer/submission.js';
import { decodeStatement } from '../../src/vjs.js';
import { handleRelay } from '../../src/server/handlers.js';
import { jobIdOf } from '../../src/relayer/index.js';
import { FileStore } from '../../src/server/fileStore.js';
import type { RpcLike } from '../../src/relayer/runner.js';
import { F, KAPPA } from '../../src/constants.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { ERA, startWorld, type World } from './world.js';
import { fund, makeWallet, walletWithNote } from './wallets.js';

let W: World;
const W_SLOTS = 2_250; // W = 3E (WP10c, founder point 51)
const log = (s: string) => console.log(`[wp10c] ${s}`);
let start = 0n;
const rk = () => W.relayerKey.publicKey.toBase58();
const bal = async (k: PublicKey) => BigInt((await W.bridge.get(k))?.lamports ?? 0);
const relayerTxs = () => W.shim.landed.filter((l) => l.keys[0] === rk());
/** a landed vp_vjs: its P1V2VJS log ("Program data: " + base64 of "P1V2VJS...") */
const isVjs = (l: { logs: string[] }) => l.logs.some((x) => x.startsWith('Program data: UDFWMlZKUw'));
const statementOf = (body: Uint8Array) => decodeStatement(decodeSubmission(body).statement);
const jobOf = (body: Uint8Array) => jobIdOf(decodeSubmission(body).statement);
const until = async (f: () => boolean | Promise<boolean>, ms = 10_000) => { const t = Date.now(); while (!(await f())) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 25)); } };

async function crowd(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    const k = await fund(W, 1_000_000_000);
    await W.depositAs(k, 500_000_000n, randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b)));
  }
}
/** the crank, a crowd after the sender's deposit (the wallet guard), and three checkpoints */
async function settle(): Promise<void> { await crowd(25); await W.crank(); await W.checkpoint(); await W.checkpoint(); await W.checkpoint(); }

// one durable store for the relayer key, as on the worker: its records, its accepted jobs, its discreet sends
const dir = mkdtempSync(join(tmpdir(), 'wp10c-worker-'));
beforeAll(async () => {
  W = await startWorld({ svc: { store: new FileStore(dir) } });
  start = await bal(W.relayerKey.publicKey);
  await crowd(20);
}, 300_000);
afterAll(async () => { await W?.close(); });

describe('WP10c adversarial flows (litesvm, real programs)', () => {
  // D14 (lane ext4-2): what each case cost the relayer key, against what it earned. Before the shim refused a
  // processed signature and moved its blockhash (shim.ts, lane ext4-2), the bridge ran every rebroadcast of a landed
  // transaction again and charged it (the dropped-send case: 278 transactions, 85 distinct signatures), which a
  // cluster does not; "distinct" checks that every counted transaction now has its own signature.
  let mark: { bal: bigint; n: number } | null = null;
  afterEach(async (ctx) => {
    if (!mark) mark = { bal: start, n: 0 };
    const b = await bal(W.relayerKey.publicKey);
    const txs = relayerTxs().slice(mark.n);
    const fees = txs.reduce((s, l) => s + BigInt(l.fee), 0n);
    const earned = BigInt(txs.filter((l) => l.ok && isVjs(l)).length) * (F - 2n * KAPPA);
    log(`case cost "${ctx.task.name.slice(0, 60)}": ${txs.length} transactions (${new Set(txs.map((l) => l.sig)).size} distinct signatures), fees ${fees}, earned ${earned}, balance change ${b - mark.bal}`);
    mark = { bal: b, n: relayerTxs().length };
  });
  it('an invalid proof and a stale proof cost nothing: zero transactions, a reason in the status', async () => {
    const bodies: Uint8Array[] = [];
    const A = await walletWithNote(W, 1_000_000_000n, { onRelay: (b) => { bodies.push(b); return false; } });
    const B = makeWallet(W); await B.create();
    await settle(); await A.sync();
    const req = await B.createRequest({ amountLamports: 100_000_000n });
    const pp = await A.prepare(A.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 100_000_000n }));
    void A.send(pp, { waitLandingMs: 100 }).catch(() => {});
    await until(() => bodies.length > 0);
    const body = bodies[0];
    const before = relayerTxs().length;
    // invalid: one proof byte flipped
    const bad = body.slice(); bad[2_000] ^= 1;
    await handleRelay(W.svc.relayer, W.svc.submitter, { method: 'POST', ip: '203.0.113.1', body: bad });
    await W.svc.relayer.idle();
    expect(relayerTxs().length).toBe(before);
    expect(W.svc.relayer.status(jobOf(bad)).state).toBe('refused');
    // stale: the chain is now 100 slots from the statement's t_hi (headroom 150)
    const st = statementOf(body);
    await W.warp(Number(st.tHi) - W.slot - 100);
    await handleRelay(W.svc.relayer, W.svc.submitter, { method: 'POST', ip: '203.0.113.1', body });
    await W.svc.relayer.idle();
    expect(relayerTxs().length).toBe(before);
    expect(W.svc.relayer.status(jobOf(body))).toMatchObject({ state: 'refused', reason: 'headroom' });
    log(`invalid and stale: ${relayerTxs().length - before} relayer transactions`);
    await W.warp(200);
  }, 900_000);

  it('double-spend race, relayer first: the rival fails at its own first transaction and our flow lands', async () => {
    const bodies: Uint8Array[] = [];
    const A = await walletWithNote(W, 1_000_000_000n, { onRelay: (b) => { bodies.push(b); return true; } });
    const B = makeWallet(W); await B.create();
    await settle(); await A.sync();
    const rival = await fund(W, 1_000_000_000);
    const req = await B.createRequest({ amountLamports: 200_000_000n });
    const pp = await A.prepare(A.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 200_000_000n }));
    console.log(`[wp10c] guard ${JSON.stringify(pp.plan.guard, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))} route ${JSON.stringify(pp.plan.route, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)).slice(0, 200)}`);
    const sending = A.send(pp, { waitLandingMs: 120_000 });
    await until(() => bodies.length > 0);
    const st = statementOf(bodies[0]);
    await until(async () => (await W.bridge.get(reservationPda(ERA, st.nf1))) !== null);
    const r0 = await bal(rival.publicKey);
    const e = await W.must([vpReserve(rival.publicKey, ERA, st.nf1, st.nf2)], 'rival tx A', rival).then(() => null, (x: Error) => x);
    expect(e?.message ?? '').toContain('Reserved');
    const rivalCost = r0 - (await bal(rival.publicKey));
    const r = await sending;
    expect(r.attempts).toBe(1);
    log(`relayer first: the rival paid ${rivalCost} lamports for its failed first transaction; our flow landed at slot ${r.slot}`);
  }, 900_000);

  it('the self-submitting lease path (repair R12): a self-submitter leases a PUBLIC pool buffer with vp_reserve in its tx A, writes and verifies, and vp_vjs lands with both reservations closed to it', async () => {
    const A = await walletWithNote(W, 1_000_000_000n);
    const B = makeWallet(W); await B.create();
    await settle(); await A.sync();
    // a public protocol-owned pool buffer (init_pool_buffer: not an operator buffer, anyone may lease it)
    const bk = Keypair.generate();
    const buf = bk.publicKey;
    const rent = (await W.bridge.call<{ lamports: number }>('rent', { len: BUFFER_BYTES })).lamports;
    const init = new TransactionInstruction({
      programId: VERIFIER_V2,
      keys: [
        { pubkey: W.operator.publicKey, isSigner: true, isWritable: true }, { pubkey: buf, isSigner: true, isWritable: true },
        { pubkey: pdas.lease(buf), isSigner: false, isWritable: true }, { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: Buffer.from(disc('init_pool_buffer')),
    });
    await W.must([SystemProgram.createAccount({ fromPubkey: W.operator.publicKey, newAccountPubkey: buf, lamports: rent, space: BUFFER_BYTES, programId: VERIFIER_V2 }), init], 'init_pool_buffer');
    expect(new Uint8Array((await W.bridge.get(buf))!.data)[48] & 6).toBe(2); // protocol-owned, not operator
    const req = await B.createRequest({ amountLamports: 120_000_000n });
    const plan = A.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 120_000_000n });
    let out: { kp: Keypair; nf1: Uint8Array; nf2: Uint8Array; before: bigint; after: bigint; vjsLogs: string[] } | null = null;
    const run = async (sub: Submission, kp: Keypair): Promise<string> => {
      if (out) throw new Error('self flow: one run only');
      const st = decodeStatement(sub.statement);
      const pa = await readPoolAccounts(W.conn, ERA);
      const replica = new PoolReplica(new NoteHashes(w));
      await replica.pull(W.svc.mirror);
      const cfg = parseConfig((await W.bridge.get(pdas.config(ERA)))!.data);
      const row = rowOfTable(replica.checkpoints, (await W.bridge.get(new PublicKey(cfg.cptable)))!.data, st.tLo);
      const reservations = [reservationPda(ERA, st.nf1), reservationPda(ERA, st.nf2)];
      const nonce = decodeLease((await W.bridge.get(pdas.lease(buf)))!.data)!.nonce + 1n;
      // tx A of the lease path: the public lease and the two reservations in one transaction
      await W.must([leaseBuffer(kp.publicKey, buf, nonce, 150n), vpReserve(kp.publicKey, ERA, st.nf1, st.nf2)], 'self tx A: lease + vp_reserve', kp);
      for (const r of reservations) expect(decodeReservation((await W.bridge.get(r))!.data)!.payer.toBase58()).toBe(kp.publicKey.toBase58());
      const fp = planFlow({
        submitter: kp.publicKey, buffer: buf, lease: { record: pdas.lease(buf), nonce }, payload: bufferPayload(sub.proof, sub.records), statement: sub.statement,
        digest: w.vjs_digest(sub.proof, sub.statement, ZK_SHIELDED.toBytes(), kp.publicKey.toBytes(), PROFILE_V61), pa, g: Number(st.g),
        recipient: st.vOut > 0n ? new PublicKey(sub.recipient) : kp.publicKey,
        stage: stagePayload(sub.statement, row, nfModelWithTail(replica, Number(st.g), []), st.nf1, st.nf2), reservations,
      });
      for (const ixs of [...fp.chunks, ...fp.verify, fp.aggregate, ...fp.pool.slice(0, -1)]) await W.must(ixs, 'self flow stage', kp);
      const before = await bal(kp.publicKey);
      const r = await W.must(fp.pool[fp.pool.length - 1], 'self vp_vjs', W.operator);
      out = { kp, nf1: st.nf1, nf2: st.nf2, before, after: await bal(kp.publicKey), vjsLogs: r.logs };
      throw new Error('self flow: done');
    };
    const fundKey = async (key: string, lamports: bigint) => { await W.bridge.call('airdrop', { to: key, lamports: Number(lamports) }); };
    await A.selfSubmit(plan, { costsShown: true, fund: fundKey, run, waitLandingMs: 2_000 }).catch((e: Error) => { if (!/self flow: done/.test(e.message)) throw e; });
    expect(out).not.toBeNull();
    const o = out!;
    expect(isVjs({ logs: o.vjsLogs })).toBe(true);
    // both reservations consumed and closed: their rent and bonds back to the self-submitter (the vp_vjs fee payer is
    // the operator here, so the self key moves only by what the programs pay it)
    for (const nf of [o.nf1, o.nf2]) expect(await W.bridge.get(reservationPda(ERA, nf))).toBeNull();
    expect(o.after - o.before).toBeGreaterThanOrEqual(2n * (RES_RENT + RES_BOND));
    // the public lease is released by the pool transaction, the buffer kept for the next lessee
    expect(decodeLease((await W.bridge.get(pdas.lease(buf)))!.data)!.leased).toBe(false);
    expect(await W.bridge.get(buf)).not.toBeNull();
    log(`self lease path: vp_vjs landed on a public pool buffer; the self key got back ${o.after - o.before} lamports`);
  }, 900_000);

  it('the rival first, then a third party blocks: our relayer sends nothing; after expiry the owner pays and each blocker forfeits its bond', async () => {
    const bodies: Uint8Array[] = [];
    let pass = false;
    const A = await walletWithNote(W, 1_000_000_000n, { onRelay: (b) => { bodies.push(b); return pass; } });
    const B = makeWallet(W); await B.create();
    await settle(); await A.sync();
    const req = await B.createRequest({ amountLamports: 150_000_000n });
    const pp = await A.prepare(A.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 150_000_000n }));
    const first = A.send(pp, { waitLandingMs: 300 }).catch((e: Error) => e);
    await until(() => bodies.length > 0);
    const st = statementOf(bodies[0]);
    // the sender's own lease path reserves first (its tx A), then the same note reaches our relayer
    const rival = await fund(W, 1_000_000_000);
    await W.must([vpReserve(rival.publicKey, ERA, st.nf1, st.nf2)], 'rival tx A', rival);
    const before = relayerTxs().length;
    await handleRelay(W.svc.relayer, W.svc.submitter, { method: 'POST', ip: '203.0.113.2', body: bodies[0] });
    await W.svc.relayer.idle();
    expect(relayerTxs().length).toBe(before);
    expect(W.svc.relayer.status(jobOf(bodies[0]))).toMatchObject({ state: 'refused', reason: 'reserved' });
    await first;
    // the rival never lands; a third party who saw the nullifiers takes them over once expired
    await W.warp(W_SLOTS + 1);
    const griefer = await fund(W, 1_000_000_000);
    const pot0 = await bal(pdas.pot(ERA));
    await W.must([vpReserve(griefer.publicKey, ERA, st.nf1, st.nf2, [rival.publicKey, rival.publicKey])], 'griefer takes over', griefer);
    expect((await bal(pdas.pot(ERA))) - pot0).toBe(2n * RES_BOND);
    await W.warp(W_SLOTS + 1);
    await settle(); await A.sync();
    // the owner pays again (a new proof on a new checkpoint); our relayer takes the expired block over in its tx A
    pass = true;
    const pot1 = await bal(pdas.pot(ERA));
    const req2 = await B.createRequest({ amountLamports: 150_000_000n });
    const pp2 = await A.prepare(A.planPayment({ to: { kind: 'request', text: req2.text }, amountLamports: 150_000_000n }));
    const r2 = await A.send(pp2, { waitLandingMs: 120_000 });
    const st2 = statementOf(bodies[bodies.length - 1]);
    const blocked = [Buffer.from(st.nf1).toString('hex'), Buffer.from(st.nf2).toString('hex')];
    expect(blocked.includes(Buffer.from(st2.nf1).toString('hex')) || blocked.includes(Buffer.from(st2.nf2).toString('hex'))).toBe(true);
    expect((await bal(pdas.pot(ERA))) - pot1).toBeGreaterThanOrEqual(2n * RES_BOND);
    for (const nf of [st2.nf1, st2.nf2]) expect(await W.bridge.get(reservationPda(ERA, nf))).toBeNull();
    log(`owner paid at slot ${r2.slot} after the expired block; the griefer forfeited its bonds to the fee pot`);
  }, 900_000);

  it('a client killed right after its submission: the flow completes', async () => {
    const bodies: Uint8Array[] = [];
    const A = await walletWithNote(W, 1_000_000_000n, { onRelay: (b) => { bodies.push(b); return false; } });
    const B = makeWallet(W); await B.create();
    await settle(); await A.sync();
    const req = await B.createRequest({ amountLamports: 120_000_000n });
    const pp = await A.prepare(A.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 120_000_000n }));
    void A.send(pp, { waitLandingMs: 100 }).catch(() => {});
    await until(() => bodies.length > 0);
    // the browser sends and is closed: nothing of the client is used after this line
    await handleRelay(W.svc.relayer, W.svc.submitter, { method: 'POST', ip: '203.0.113.3', body: bodies[0] });
    await W.svc.relayer.idle();
    expect(W.svc.relayer.status(jobOf(bodies[0])).state).toBe('landed');
    await W.crank(); await W.checkpoint();
    await B.sync();
    expect(B.balance().v2.lamports).toBe(120_000_000n);
  }, 900_000);

  // run2 relayer (D25): a lease that holds a persisted job's chunks is resumed, not released (test/litesvm/resume.test.ts);
  // the clean abort stays for a lease that names no job: here the worker is killed right after its tx A, before any chunk
  it('the worker killed after its tx A, before any chunk: the restarted worker releases the empty lease (bond and receipts back) and finishes the persisted job', async () => {
    let sends = 0; let frozen = false;
    const freeze = (r: RpcLike): RpcLike => ({
      name: r.name,
      sendRaw: (tx) => { if (frozen) return new Promise<string>(() => {}); if (++sends >= 1) frozen = true; return r.sendRaw(tx); },
      confirmed: (sig, level) => (frozen ? new Promise<void>(() => {}) : r.confirmed(sig, level)),
      status: r.status ? (sig) => (frozen ? new Promise<null>(() => {}) : r.status!(sig)) : undefined,
      latestBlockhash: () => r.latestBlockhash(),
    });
    const S1 = W.newService({ store: new FileStore(dir), wrapRpc: freeze, reapEveryMs: 0 });
    expect(await S1.recover()).toEqual({ released: 0, resumed: 0, kept: 0 });
    const bodies: Uint8Array[] = [];
    const A = await walletWithNote(W, 1_000_000_000n, { svc: () => S1, onRelay: (b) => { bodies.push(b); return false; } });
    const B = makeWallet(W); await B.create();
    await settle(); await A.sync();
    const req = await B.createRequest({ amountLamports: 130_000_000n });
    const pp = await A.prepare(A.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 130_000_000n }));
    void A.send(pp, { waitLandingMs: 100 }).catch(() => {});
    await until(() => bodies.length > 0);
    await handleRelay(S1.relayer, S1.submitter, { method: 'POST', ip: '203.0.113.4', body: bodies[0] });
    await until(() => frozen, 60_000);
    await new Promise((r) => setTimeout(r, 300));
    S1.stop();
    const leased = await Promise.all(W.operatorBuffers.map(async (b) => decodeLease((await W.bridge.get(pdas.lease(b)))!.data)!));
    expect(leased.some((l) => l.leased)).toBe(true);
    // the restarted worker: same key, same buffers, same state directory
    const S2 = W.newService({ store: new FileStore(dir), reapEveryMs: 0 });
    const r = await S2.recover();
    expect(r).toEqual({ released: 1, resumed: 1, kept: 0 });
    await S2.relayer.idle();
    expect(S2.relayer.status(jobOf(bodies[0])).state).toBe('landed');
    for (const b of W.operatorBuffers) expect(decodeLease((await W.bridge.get(pdas.lease(b)))!.data)!.leased).toBe(false);
    const st = statementOf(bodies[0]);
    for (const nf of [st.nf1, st.nf2]) expect(await W.bridge.get(reservationPda(ERA, nf))).toBeNull();
    S2.stop();
    log(`worker killed after ${sends} sends: the restart released 1 lease and finished 1 job`);
  }, 900_000);

  // run2 relayer (D25): with the job persisted the restart now resumes this lease (resume.test.ts); the release naming
  // the aggregate stays for a lease no persisted job holds: here the worker's state directory is lost with it
  it('D12: the worker killed right after its aggregation, its state lost: the restart releases the lease naming the aggregate; the body sent again lands', async () => {
    // the aggregation goes through, then nothing more: not its confirmation, not the pool transaction
    const aggDisc = Buffer.from(disc('aggregate_receipts'));
    let frozen = false;
    const freeze = (r: RpcLike): RpcLike => ({
      name: r.name,
      sendRaw: (tx) => { if (frozen) return new Promise<string>(() => {}); if (Buffer.from(tx).indexOf(aggDisc) >= 0) { frozen = true; } return r.sendRaw(tx); },
      confirmed: (sig, level) => (frozen ? new Promise<void>(() => {}) : r.confirmed(sig, level)),
      status: r.status ? (sig) => (frozen ? new Promise<null>(() => {}) : r.status!(sig)) : undefined,
      latestBlockhash: () => r.latestBlockhash(),
    });
    const lost = mkdtempSync(join(tmpdir(), 'wp10c-lost-'));
    const S1 = W.newService({ store: new FileStore(lost), wrapRpc: freeze, reapEveryMs: 0 });
    expect(await S1.recover()).toEqual({ released: 0, resumed: 0, kept: 0 });
    const bodies: Uint8Array[] = [];
    const A = await walletWithNote(W, 1_000_000_000n, { svc: () => S1, onRelay: (b) => { bodies.push(b); return false; } });
    const B = makeWallet(W); await B.create();
    await settle(); await A.sync();
    const req = await B.createRequest({ amountLamports: 125_000_000n });
    const pp = await A.prepare(A.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 125_000_000n }));
    void A.send(pp, { waitLandingMs: 100 }).catch(() => {});
    await until(() => bodies.length > 0);
    await handleRelay(S1.relayer, S1.submitter, { method: 'POST', ip: '203.0.113.6', body: bodies[0] });
    await until(() => frozen, 120_000);
    await new Promise((r) => setTimeout(r, 300));
    S1.stop();
    // on the chain: one live lease whose 20 receipts are closed and whose aggregate exists
    const live: { b: PublicKey; nonce: bigint }[] = [];
    for (const b of W.operatorBuffers) { const l = decodeLease((await W.bridge.get(pdas.lease(b)))!.data)!; if (l.leased) live.push({ b, nonce: l.nonce }); }
    expect(live.length).toBe(1);
    const { b, nonce } = live[0];
    const agg = pdas.leasedAggregate(b, nonce);
    expect(await W.bridge.get(agg)).not.toBeNull();
    for (const k of receiptsOf(b, nonce)) expect(((await W.bridge.get(k))?.lamports ?? 0)).toBe(0);
    const aggRent = await bal(agg);
    expect(aggRent).toBe(BigInt(AGGREGATE_RENT));
    // the restarted worker: same key, same buffers, the file's state directory (the killed worker's is lost with its
    // job); no persisted job holds the lease, so its release names the aggregate. The sender's body comes again.
    const S2 = W.newService({ store: new FileStore(dir), reapEveryMs: 0 });
    const r = await S2.recover();
    expect(r).toEqual({ released: 1, resumed: 0, kept: 0 });
    expect(((await W.bridge.get(agg))?.lamports ?? 0)).toBe(0);
    await handleRelay(S2.relayer, S2.submitter, { method: 'POST', ip: '203.0.113.7', body: bodies[0] });
    await S2.relayer.idle();
    expect(S2.relayer.status(jobOf(bodies[0])).state).toBe('landed');
    for (const ob of W.operatorBuffers) expect(decodeLease((await W.bridge.get(pdas.lease(ob)))!.data)!.leased).toBe(false);
    const st = statementOf(bodies[0]);
    for (const nf of [st.nf1, st.nf2]) expect(await W.bridge.get(reservationPda(ERA, nf))).toBeNull();
    S2.stop();
    log(`worker killed after its aggregation: the restart released the lease with its aggregate (${aggRent} lamports) and finished the job`);
  }, 900_000);

  it('a dropped transaction is sent again (same signature) and the flow lands with no failed transaction', async () => {
    let n = 0; const dropped: number[] = [];
    const drop = (r: RpcLike): RpcLike => ({
      name: r.name,
      sendRaw: async (tx) => { n++; if (n === 3 || n === 40 || n === 60) { dropped.push(n); return ''; } return r.sendRaw(tx); },
      confirmed: (s, l) => r.confirmed(s, l), status: r.status ? (s) => r.status!(s) : undefined, latestBlockhash: () => r.latestBlockhash(),
    });
    const S3 = W.newService({ store: new FileStore(dir), wrapRpc: drop, rebroadcastMs: 300, reapEveryMs: 0 });
    await S3.recover();
    const bodies: Uint8Array[] = [];
    const A = await walletWithNote(W, 1_000_000_000n, { svc: () => S3, mirrorSvc: () => S3, onRelay: (b) => { bodies.push(b); return false; } });
    const B = makeWallet(W); await B.create();
    await settle(); await A.sync();
    const req = await B.createRequest({ amountLamports: 110_000_000n });
    const pp = await A.prepare(A.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 110_000_000n }));
    void A.send(pp, { waitLandingMs: 100 }).catch(() => {});
    await until(() => bodies.length > 0);
    const before = W.shim.landed.length;
    await handleRelay(S3.relayer, S3.submitter, { method: 'POST', ip: '203.0.113.5', body: bodies[0] });
    await S3.relayer.idle();
    expect(dropped.length).toBeGreaterThanOrEqual(2);
    expect(S3.relayer.status(jobOf(bodies[0])).state).toBe('landed');
    expect(W.shim.landed.slice(before).filter((l) => !l.ok).length).toBe(0);
    S3.stop();
    log(`dropped sends ${dropped.join(',')}: landed with 0 failed transactions`);
  }, 900_000);

  it('ledger: every lamport of the relayer key accounted for; the net of the completed flows is at least zero', async () => {
    // a rebroadcast already on its way can land after the flow it belongs to (the bridge runs one transaction at a
    // time): read the ledger once the relayer key's transactions have stopped moving
    for (let n = -1; n !== relayerTxs().length;) { n = relayerTxs().length; await new Promise((r) => setTimeout(r, 2_000)); }
    const txs = relayerTxs();
    const fees = txs.reduce((s, l) => s + BigInt(l.fee), 0n);
    const vjs = txs.filter((l) => l.ok && isVjs(l)).length;
    const earned = BigInt(vjs) * (F - 2n * KAPPA);
    const end = await bal(W.relayerKey.publicKey);
    for (const b of W.operatorBuffers) expect(decodeLease((await W.bridge.get(pdas.lease(b)))!.data)!.leased).toBe(false);
    log(`relayer ledger: start ${start}, end ${end}, earned ${earned} over ${vjs} flows, fees ${fees} over ${txs.length} transactions (${txs.filter((l) => !l.ok).length} failed)`);
    // what the relayer key paid for: the top-level programs each transaction invoked and its account count (lane ext4:
    // the count moved between runs, 630 and 631 in two runs, 696 in a third)
    const names: Record<string, string> = { [VERIFIER_V2.toBase58()]: 'verifier', [ZK_SHIELDED.toBase58()]: 'pool', ComputeBudget111111111111111111111111111111: 'budget', '11111111111111111111111111111111': 'system' };
    const kinds = new Map<string, number>();
    for (const l of txs) {
      const top = l.logs.map((x) => /^Program (\w+) invoke \[1\]/.exec(x)?.[1]).filter((x): x is string => !!x).map((p) => names[p] ?? p.slice(0, 6));
      const k = `${top.join('+') || 'none'}/${l.keys.length}`;
      kinds.set(k, (kinds.get(k) ?? 0) + 1);
    }
    log(`relayer transactions by kind: ${[...kinds].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ')}`);
    // the relayer's stage PDA (4,096 bytes), made once by its first vp_stage_write: a fixed account of the key, like its buffers
    const stageRent = BigInt((await W.bridge.get(pdas.stage(W.relayerKey.publicKey)))?.lamports ?? 0);
    log(`stage PDA rent ${stageRent} (made once, kept)`);
    expect(end - start).toBe(earned - fees - stageRent);
    expect(earned - fees).toBeGreaterThanOrEqual(0n);
  }, 300_000);
});
