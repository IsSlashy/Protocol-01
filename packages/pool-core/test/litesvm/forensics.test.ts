/**
 * Local data for the linkability harness (verify/receiver-forensics.mjs): several people, each with a public wallet,
 * deposit varied amounts and pay each other through the real programs on litesvm (request, static address, claim
 * link, payment to an address, exits to fresh wallets). With P01_FORENSICS_OUT set it writes every landed
 * transaction (records.json) and a scenario (scenario.json): what each viewpoint holds per payment and, apart, the
 * ground truth (who paid whom, who owns which address). Without it the flows still run and must land.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Keypair, SystemProgram } from '@solana/web3.js';
import { createPrivateKey, sign as edSign } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createStyxWallet, type PayTo } from '../../src/wallet.js';
import { createProverClient, inlineBackend } from '../../src/prover/client.js';
import { handleMirror, handleRelay } from '../../src/server/handlers.js';
import { httpMirror, httpRelayer, type FetchLike } from '../../src/transport/http.js';
import { MemoryMedium, MemoryStore } from '../../src/vault.js';
import { pdas, VERIFIER_V2, ZK_SHIELDED } from '../../src/chain/ix.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { w } from '../fixture.js';
import { startWorld, type World } from './world.js';

let W: World;
const SOL = 1_000_000_000n;
const OUT = process.env.P01_FORENSICS_OUT;
const log = (s: string) => console.log(`[forensics] ${s}`);
const ser = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x instanceof Uint8Array ? Buffer.from(x).toString('hex') : x)));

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
    prover: createProverClient(inlineBackend(w)), chain: W.chain(), pool: { config: pdas.config(ERA0).toBytes(), deployment: ZK_SHIELDED.toBytes() }, now: () => W.unix,
  });
}
const ERA0 = 0n;
type Wal = ReturnType<typeof wallet>;
const blind = () => randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b));
const keyOf = (k: Keypair) => createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(k.secretKey.subarray(0, 32))]), format: 'der', type: 'pkcs8' });
const signerOf = (k: Keypair) => ({ publicKey: k.publicKey.toBase58(), signMessage: async (m: Uint8Array) => new Uint8Array(edSign(null, m, keyOf(k))) });

beforeAll(async () => { W = await startWorld({ alt: true, claims: true }); }, 300_000);
afterAll(async () => { await W?.close(); });

describe('linkability scenario on the real programs (litesvm)', () => {
  it('six people deposit, pay by request, static address, claim link and address, exit to fresh wallets; records and ground truth written apart', async () => {
    const owners: Record<string, string> = {};
    const own = (who: string, k: Keypair) => { owners[k.publicKey.toBase58()] = who; return k; };
    // a public exchange funds every wallet (a hub, as on a real chain)
    const exchange = Keypair.generate();
    await W.bridge.call('airdrop', { to: exchange.publicKey.toBase58(), lamports: 400_000_000_000 });
    const fromExchange = async (who: string, lamports: number) => {
      const k = own(who, Keypair.generate());
      await W.sendWire([SystemProgram.transfer({ fromPubkey: exchange.publicKey, toPubkey: k.publicKey, lamports })], [exchange]);
      await W.warp(5);
      return k;
    };
    const people = ['alice', 'bob', 'carol', 'dave', 'erin', 'frank'] as const;
    const wal = {} as Record<(typeof people)[number], Wal>;
    for (const p of people) { wal[p] = wallet(); await wal[p].create(); }
    const pub = { alice: await fromExchange('alice', 3e9), bob: await fromExchange('bob', 3e9), carol: await fromExchange('carol', 4e9), dave: await fromExchange('dave', 2e9) };
    const depositTx: Record<string, string[]> = { alice: [], bob: [], carol: [], dave: [], erin: [], frank: [] };
    // deposits take the 1-2-5 doors (constants DOORS): a varied amount is several doors
    const dep = async (p: keyof typeof pub, ...doors: bigint[]) => {
      const k = pub[p];
      for (const door of doors) {
        depositTx[p].push(await wal[p].deposit(door, { address: k.publicKey.toBase58(), sendDeposit: (d, x) => W.depositAs(k, d, x) }));
        await W.warp(10);
      }
      await wal[p].vault().restoreTest();
    };
    const crowd = async (n: number) => {
      for (let i = 0; i < n; i++) {
        const k = await fromExchange(`crowd${Object.keys(owners).length}`, 2e9);
        await W.depositAs(k, [100_000_000n, 200_000_000n, 500_000_000n, 1_000_000_000n][(i * 3 + n) % 4], blind());
        await W.warp(8);
      }
    };
    const settle = async (n = 3) => { await W.crank(); for (let i = 0; i < n; i++) await W.checkpoint(); for (const p of people) { await wal[p].sync(); await wal[p].vault().restoreTest(); } };

    await crowd(6);
    await dep('alice', 1n * SOL); await dep('bob', 500_000_000n, 200_000_000n, 100_000_000n); await dep('carol', 1n * SOL, 500_000_000n); await dep('dave', 500_000_000n, 100_000_000n);
    await crowd(14);
    await settle();

    const cases: { id: string; receiver?: unknown; sender?: unknown; observer?: unknown }[] = [];
    const truthCases: Record<string, { sender: string | null; receiver: string | null; control?: string; kind: string; amount: string }> = {};
    const pay = async (id: string, from: (typeof people)[number], toWho: string, to: PayTo, amount: bigint, extra: { recvSelf?: string[]; given?: string[]; record?: () => unknown; request?: string } = {}) => {
      // crank, checkpoint and sync first: a nullifier witness from before another payment is refused (9123 LowLeafChanged)
      await settle(1);
      let plan = wal[from].planPayment({ to, amountLamports: amount });
      for (let i = 0; plan.guard.verdict !== 'send' && i < 4; i++) { log(`${id}: guard ${plan.guard.verdict} crowd ${plan.guard.crowd}; more crowd`); await crowd(10); await settle(2); plan = wal[from].planPayment({ to, amountLamports: amount }); }
      expect(plan.guard.verdict).toBe('send');
      const before = W.shim.landed.length;
      const res = await wal[from].send(await wal[from].prepare(plan), { waitLandingMs: 120_000 }).catch((e) => {
        const bad = W.shim.landed.slice(before).filter((l) => !l.ok);
        log(`${id} failed: relayer ${W.relayerLog.slice(-12).join(' | ').slice(0, 2000)} || ${W.shim.landed.length - before} landed, ${bad.length} failed: ${bad.slice(0, 2).map((l) => `${l.err} ${l.logs.slice(-4).join(' / ')}`).join(' || ').slice(0, 1500)}`);
        throw e;
      });
      const flow = W.shim.landed.slice(before);
      expect(flow.every((l) => l.ok)).toBe(true);
      log(`${id}: ${from} -> ${toWho} ${amount} lamports, ${flow.length} transactions, fee ${plan.fee}`);
      await W.warp(20);
      const sigs = flow.map((l) => l.sig);
      const poolSigs = flow.filter((l) => l.keys.includes(ZK_SHIELDED.toBase58())).map((l) => l.sig);
      const senderSelf = [pub[from as keyof typeof pub]?.publicKey.toBase58()].filter(Boolean) as string[];
      // recvHeld null: a person's exit to a fresh wallet of its own, chain data for the other cases (observer view only)
      return { res, plan, sigs, poolSigs, add: (recvHeld: Record<string, unknown> | null) => {
        cases.push({
          id,
          receiver: recvHeld ? { txs: sigs, amount: Number(amount), fee: Number(plan.fee), self: extra.recvSelf ?? [], ...recvHeld } : undefined,
          sender: recvHeld === null ? undefined : { txs: [...depositTx[from], ...sigs], amount: Number(amount), fee: Number(plan.fee), self: senderSelf, given: extra.given ?? [], notes: ser(wal[from].vault().all()), request: extra.request ?? null, link: res.claimLink ?? null },
          observer: { txs: poolSigs },
        });
        truthCases[id] = { sender: from, receiver: toWho, kind: to.kind, amount: amount.toString() };
      } };
    };

    // P1 alice -> dave by request; P2 bob -> erin by request
    const r1 = await wal.dave.createRequest({ amountLamports: 370_000_000n });
    const p1 = await pay('P1', 'alice', 'dave', { kind: 'request', text: r1.text }, 370_000_000n, { request: r1.text, recvSelf: [pub.dave.publicKey.toBase58()] });
    const r2 = await wal.erin.createRequest({ amountLamports: 210_000_000n });
    const p2 = await pay('P2', 'bob', 'erin', { kind: 'request', text: r2.text }, 210_000_000n, { request: r2.text });
    // P3 carol -> frank by a claim link bound to frank's key; frank claims it
    const frankKey = own('frank', Keypair.generate());
    const p3 = await pay('P3', 'carol', 'frank', { kind: 'claim', pkB: frankKey.publicKey.toBase58() }, 250_000_000n, { given: [frankKey.publicKey.toBase58()] });
    await settle(2);
    const before = W.shim.landed.length;
    await wal.frank.claim(p3.res.claimLink!, signerOf(frankKey), { waitLandingMs: 120_000 });
    const claimSigs = W.shim.landed.slice(before).map((l) => l.sig);
    // P4 erin -> dave by dave's static address (erin spends what bob paid her: she holds no deposit of her own)
    await settle(2);
    const st = await wal.dave.staticAddress();
    const p4 = await pay('P4', 'erin', 'dave', { kind: 'static', text: st.text }, 120_000_000n, { request: st.text, recvSelf: [pub.dave.publicKey.toBase58()] });
    await settle(2);
    // X3 carol pays gina's public address (an exit to a merchant)
    const gina = own('gina', Keypair.generate());
    const x3 = await pay('X3', 'carol', 'gina', { kind: 'address', address: gina.publicKey.toBase58() }, 200_000_000n, { given: [gina.publicKey.toBase58(), frankKey.publicKey.toBase58()] });
    await settle(2);
    // exits of the receivers to fresh wallets of their own
    const exitTo = async (id: string, who: (typeof people)[number], amount: bigint) => {
      const k = own(who, Keypair.generate());
      const x = await pay(id, who, who, { kind: 'address', address: k.publicKey.toBase58() }, amount);
      expect((await W.bridge.get(k.publicKey))?.lamports).toBe(Number(amount));
      await settle(1);
      return x;
    };
    const x1 = await exitTo('X1', 'dave', 300_000_000n);
    const x2 = await exitTo('X2', 'erin', 50_000_000n);
    const x4 = await exitTo('X4', 'frank', 150_000_000n);

    // receiver-held data: the payment's transactions and the receiver's whole vault (its note record and request)
    p1.add({ record: ser(wal.dave.vault().all()), request: r1.text });
    p2.add({ record: ser(wal.erin.vault().all()), request: r2.text });
    p3.add({ txs: [...p3.sigs, ...claimSigs], record: ser(wal.frank.vault().all()), link: p3.res.claimLink, self: [frankKey.publicKey.toBase58()] });
    p4.add({ record: ser(wal.dave.vault().all()), request: st.text });
    x3.add({ self: [gina.publicKey.toBase58()] });
    x1.add(null); x2.add(null); x4.add(null);

    // positive controls (a recipient of their own, hank, so they never touch the protocol cases): a plain transfer
    // from alice's wallet to hank; carol funds a one-time key that pays hank
    const hank = own('hank', Keypair.generate());
    const t1 = await W.sendWire([SystemProgram.transfer({ fromPubkey: pub.alice.publicKey, toPubkey: hank.publicKey, lamports: 77_000_000 })], [pub.alice]);
    await W.warp(30);
    const eph = Keypair.generate(); owners[eph.publicKey.toBase58()] = 'carol';
    await W.sendWire([SystemProgram.transfer({ fromPubkey: pub.carol.publicKey, toPubkey: eph.publicKey, lamports: 90_000_000 })], [pub.carol]);
    await W.warp(3);
    const t2 = await W.sendWire([SystemProgram.transfer({ fromPubkey: eph.publicKey, toPubkey: hank.publicKey, lamports: 80_000_000 })], [eph]);
    for (const [id, sig, sender, ctl] of [['C1', t1, 'alice', 'direct transfer'], ['C2', t2, 'carol', 'funded one-time key']] as const) {
      cases.push({ id, receiver: { txs: [sig], amount: null, self: [hank.publicKey.toBase58()] } });
      truthCases[id] = { sender, receiver: 'hank', control: ctl, kind: 'control', amount: '0' };
    }
    expect(Object.keys(truthCases).length).toBe(10);

    if (OUT) {
      mkdirSync(OUT, { recursive: true });
      // the public account state at the end (owner, data size), as getAccountInfo would serve it
      const named = [...new Set(W.shim.landed.flatMap((l) => [...l.keys, ...l.ixs.flatMap((ix) => ix.a.map((x) => x[0]))]))];
      const accounts: Record<string, { owner: string; space: number } | null> = {};
      for (const a of named) { const g = await W.bridge.get(a); accounts[a] = g ? { owner: g.owner, space: g.data.length } : null; }
      writeFileSync(join(OUT, 'records.json'), JSON.stringify({ landed: W.shim.landed.map((l) => ({ ...l, legacy: undefined })), accounts }));
      const cfg = {
        programs: [ZK_SHIELDED.toBase58(), VERIFIER_V2.toBase58()], depositIx: ['vp_deposit'], infra: [W.relayerKey.publicKey.toBase58(), W.operator.publicKey.toBase58()],
        maturityS: 0, windowS: 30 * 86_400, timingWindowS: 30 * 86_400, hubMin: 3,
      };
      writeFileSync(join(OUT, 'scenario.json'), JSON.stringify({ chain: 'records.json', public: { cfg }, cases, truth: { owners, cases: truthCases } }, null, 1));
      log(`wrote ${W.shim.landed.length} records and ${cases.length} cases to ${OUT}`);
    }
  }, 3_600_000);
});
