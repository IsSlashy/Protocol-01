/**
 * Gate r1 item 4: the client core against the REAL programs (zk_shielded and
 * verifier v2 .so files, built from this tree) on litesvm. pool-core's wallet,
 * prover, relayer (createService: runner, fan-out, chain view) and mirror run
 * unchanged over a local Solana RPC (test/litesvm/shim.ts). Door deposit,
 * immediate-send payment, exact exit, then the payee's receipt.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Keypair, PublicKey, TransactionInstruction } from '@solana/web3.js';
import { createStyxWallet, type StyxEvent } from '../../src/wallet.js';
import { createProverClient, inlineBackend } from '../../src/prover/client.js';
import { handleMigrate, handleMirror, handleRelay, handleSweep } from '../../src/server/handlers.js';
import { httpMirror, httpRelayer, type FetchLike } from '../../src/transport/http.js';
import { MemoryMedium, MemoryStore } from '../../src/vault.js';
import { disc, migrationPda, pdas, vpMigrateV1, vpSweepMigrate, ZK_SHIELDED } from '../../src/chain/ix.js';
import { readPoolAccounts } from '../../src/relayer/chainView.js';
import { concat, u32le, u64le } from '../../src/felt.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { w } from '../fixture.js';
import { createOwned, NFT_BYTES, vpOpenTree } from '../../src/chain/admin.js';
import { NFT_RENT } from '../../src/relayer/service.js';
import type { V1Prover } from '../../src/migrate.js';
import { E, ERA, startWorld, type World } from './world.js';

let W: World;
const log = (s: string) => console.log(`[litesvm] ${s}`);

function wallet(extra: Partial<Parameters<typeof createStyxWallet>[0]> = {}, o: { dropMigrate?: boolean } = {}) {
  const fetchFn: FetchLike = async (url, init) => {
    const u = new URL(url);
    // dropMigrate: a relayer that acknowledges the move and never lands it (shed, refused or down)
    const r = o.dropMigrate && u.pathname === '/api/v2/migrate' ? { status: 200, body: new Uint8Array(64), contentType: 'application/octet-stream' }
      : u.pathname === '/api/v2/sweep' ? await handleSweep(W.svc.relayer, { method: init?.method ?? 'GET', ip: '203.0.113.9', body: init?.body })
      : u.pathname === '/api/v2/relay'
      ? await handleRelay(W.svc.relayer, W.svc.submitter, { method: init?.method ?? 'GET', ip: '203.0.113.9', body: init?.body })
      : u.pathname === '/api/v2/migrate'
        ? await handleMigrate(W.svc.relayer, { method: init?.method ?? 'GET', ip: '203.0.113.9', body: init?.body })
        : await handleMirror(W.svc.mirror, u.searchParams);
    const b = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body;
    return { ok: r.status === 200, status: r.status, arrayBuffer: async () => b.slice().buffer, json: async () => JSON.parse(new TextDecoder().decode(b)) };
  };
  const events: StyxEvent[] = [];
  const wal = createStyxWallet({
    w, storage: new MemoryStore(), media: [new MemoryMedium('usb')], mirror: httpMirror('https://styx.test', fetchFn), relayer: httpRelayer('https://styx.test', fetchFn),
    prover: createProverClient(inlineBackend(w)), chain: W.chain(), pool: { config: pdas.config(ERA).toBytes(), deployment: ZK_SHIELDED.toBytes() }, now: () => W.unix, ...extra,
  });
  wal.on((e) => events.push(e));
  return { wal, events };
}

async function fund(lamports: number): Promise<Keypair> {
  const k = Keypair.generate();
  await W.bridge.call('airdrop', { to: k.publicKey.toBase58(), lamports });
  return k;
}

beforeAll(async () => { W = await startWorld(); }, 120_000);
afterAll(async () => { await W?.close(); });

describe('pool-core against the real programs (litesvm)', () => {
  it('door deposit, crowd, checkpoint; immediate-send payment; exact exit; the payee finds its note', async () => {
    const A = wallet(); const B = wallet();
    await A.wal.create(); await B.wal.create();
    // A's door deposit from a one-time address, a real wire transaction through the RPC
    const oneTime = await fund(2_000_000_000);
    await A.wal.deposit(1_000_000_000n, { address: oneTime.publicKey.toBase58(), sendDeposit: (door, x) => W.depositAs(oneTime, door, x) });
    // a crowd of 25 other depositors
    for (let i = 0; i < 25; i++) {
      const k = await fund(1_000_000_000);
      await W.depositAs(k, 500_000_000n, randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b)));
    }
    const flushes = await W.crank();
    log(`deposits flushed in ${flushes} vp_flush transactions`);
    await W.checkpoint(); await W.checkpoint(); await W.checkpoint();
    await A.wal.sync(); await B.wal.sync();
    expect(A.wal.balance().v2.ready).toBe(1_000_000_000n);

    // immediate-send payment of 0.37 SOL to B's request: proof, relayer flow (60 transactions), landing
    const req = await B.wal.createRequest({ amountLamports: 370_000_000n });
    const plan = A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 370_000_000n });
    expect(plan.route.route).toBe('v2');
    expect(plan.guard.verdict).toBe('send');
    const before = W.shim.landed.length;
    const t0 = performance.now();
    const pp = await A.wal.prepare(plan);
    const res = await A.wal.send(pp, { waitLandingMs: 60_000 }).catch((e) => { log(`relayer: ${W.relayerLog.join(' | ').slice(0, 1500)}`); const bad = W.shim.landed.slice(before).filter((l) => !l.ok); log(`failed txs ${bad.length}: ${bad.slice(0, 2).map((l) => l.err + ' ' + l.logs.slice(-6).join(' / ')).join(' || ').slice(0, 2500)}`); throw e; });
    const flowTxs = W.shim.landed.slice(before);
    log(`payment landed at slot ${res.slot} after ${(performance.now() - t0).toFixed(0)} ms (in-process, no network): ${flowTxs.length} transactions, ${flowTxs.filter((l) => !l.ok).length} failed`);
    expect(res.attempts).toBe(1);
    expect(flowTxs.every((l) => l.ok)).toBe(true);
    // the amount never appears in the pool transaction
    const poolTx = flowTxs.filter((l) => l.keys.includes(ZK_SHIELDED.toBase58())).at(-1)!;
    expect(poolTx.logs.join(' ').includes('370000000')).toBe(false);

    await W.crank(); await W.checkpoint();
    await A.wal.sync(); await B.wal.sync();
    expect(B.wal.balance().v2.lamports).toBe(370_000_000n);
    expect(A.wal.balance().v2.lamports).toBe(1_000_000_000n - 370_000_000n - plan.fee - plan.abandonLamports);

    // exact exit of 0.25 SOL to a fresh address on the 0.0001 SOL grid
    await W.checkpoint();
    await A.wal.sync();
    const to = Keypair.generate().publicKey;
    const exitPlan = A.wal.planPayment({ to: { kind: 'address', address: to.toBase58() }, amountLamports: 250_000_000n });
    expect(exitPlan.guard.verdict).toBe('send');
    const ex = await A.wal.send(await A.wal.prepare(exitPlan, { confirmExactExit: true }), { waitLandingMs: 120_000 });
    expect(ex.attempts).toBe(1);
    expect((await W.bridge.get(to))?.lamports).toBe(250_000_000);
    log(`exit landed at slot ${ex.slot}: recipient balance ${(await W.bridge.get(to))?.lamports} lamports`);
    void E; void PublicKey;
  }, 900_000);

  it('migrate_v1 of held v1 notes of the 0.1, 1 and 10 SOL pools: our relayer submits vp_migrate_v1, each note lands in v2 and matures', async () => {
    const notes = [
      { id: 'v1:a', lamports: 100_000_000n }, { id: 'v1:b', lamports: 1_000_000_000n }, { id: 'v1:c', lamports: 10_000_000_000n },
    ];
    const held = new Set(notes.map((n) => n.id));
    let nf = 900;
    const v1Prover: V1Prover = {
      async proveToRecipient(noteId, recipient, relayerKey) {
        const n = notes.find((x) => x.id === noteId)!;
        const payer = await fund(100_000_000);
        // the v1 note and its verified C7 buffer bound to PDA(era, X), planted as the WP8 litesvm suite does
        const r = await W.bridge.call<{ pool: string; tree: string; root: string; sub: number; sibs: number[]; dirs: number[]; buf: string }>('v1_note', {
          program: ZK_SHIELDED.toBase58(), denom: Number(n.lamports), nf: ++nf, authority: relayerKey.toBase58(), payee: recipient.toBase58(), payer: payer.publicKey.toBase58(),
        });
        const nullifier = new Uint8Array(32); new DataView(nullifier.buffer).setBigUint64(0, BigInt(nf), true);
        return {
          pool: { denomination: n.lamports, pool: new PublicKey(r.pool), tree: new PublicKey(r.tree) }, nullifier, merkleRoot: Uint8Array.from(Buffer.from(r.root, 'base64')),
          subtreeRoot: BigInt(r.sub), siblings: r.sibs.map(BigInt), directions: r.dirs, c7Buffer: new PublicKey(r.buf), uploads: [],
        };
      },
    };
    const M = wallet({ v1Notes: () => notes.filter((n) => held.has(n.id)), v1Prover });
    await M.wal.create();
    await M.wal.sync();
    expect(M.wal.balance().totalLamports).toBe(11_100_000_000n);
    for (const n of notes) {
      const before = W.shim.landed.length;
      await M.wal.vault().restoreTest(); // X14: more than 1 SOL unbacked blocks new notes until a restore test passes
      const id = await M.wal.migrate(n.id, { residualShown: true });
      await new Promise((r) => setTimeout(r, 200));
      const mig = W.shim.landed.slice(before);
      const ok = mig.filter((l) => l.ok && l.logs.some((x) => x.includes('Program data:')));
      log(`migrate_v1 ${n.lamports} lamports -> ${id}: ${mig.length} transaction(s), ${mig.filter((l) => !l.ok).length} failed${mig.filter((l) => !l.ok).map((l) => ' ' + l.err + ' ' + l.logs.slice(-4).join(' / ')).join('')}`);
      expect(ok.length).toBe(1);
      held.delete(n.id);
    }
    await W.crank(); await W.checkpoint(); await W.checkpoint();
    await M.wal.sync();
    expect(M.wal.balance().v2.lamports).toBe(11_100_000_000n);
    expect(M.wal.balance().v2.ready).toBe(11_100_000_000n);
  }, 900_000);

  it('the next tree as our relayer opens it (runner, SD 8 check 5): createOwned + vp_open_tree(current + 1) built by pool-core are accepted', async () => {
    const nft = Keypair.generate();
    const rent = (await W.bridge.call<{ lamports: number }>('rent', { len: NFT_BYTES })).lamports;
    expect(rent).toBe(NFT_RENT);
    await W.must([createOwned(W.relayerKey.publicKey, nft.publicKey, NFT_BYTES, rent)], 'create nullifier tree 1', W.relayerKey);
    await W.must([vpOpenTree(W.relayerKey.publicKey, ERA, 1, nft.publicKey)], 'vp_open_tree 1', W.relayerKey);
    const t = await W.bridge.get(pdas.tree(ERA, 1));
    expect(t && String.fromCharCode(...t.data.subarray(0, 7))).toBe('P1V2TRE');
    expect(new PublicKey(t!.data.subarray(24, 56)).equals(nft.publicKey)).toBe(true);
  }, 120_000);
});

/* ---------------- sweep_migrate (founder 2026-10-04 points 4 and 25; wp8-interface 12) ---------------- */

type Planted = { pool: string; tree: string; root: string; sub: number; sibs: number[]; dirs: number[]; buf: string };
let nfSweep = 5_000;
/** a v1 note and its verified C7 buffer bound to `payee`, with the C7 buffer authority `authority` */
async function plant(denom: bigint, authority: PublicKey, payee: PublicKey) {
  const payer = await fund(100_000_000);
  const nf = ++nfSweep;
  const r = await W.bridge.call<Planted>('v1_note', { program: ZK_SHIELDED.toBase58(), denom: Number(denom), nf, authority: authority.toBase58(), payee: payee.toBase58(), payer: payer.publicKey.toBase58() });
  const nullifier = new Uint8Array(32); new DataView(nullifier.buffer).setBigUint64(0, BigInt(nf), true);
  return {
    pool: { denomination: denom, pool: new PublicKey(r.pool), tree: new PublicKey(r.tree) }, nullifier, merkleRoot: Uint8Array.from(Buffer.from(r.root, 'base64')),
    subtreeRoot: BigInt(r.sub), siblings: r.sibs.map(BigInt), directions: r.dirs, c7Buffer: new PublicKey(r.buf), uploads: [],
  };
}
/** the ORDINARY v1 unshield (unshield_denominated_stark_v4, direct) of a planted note to `recipient`: a front-run of the public C7 proof */
async function frontRun(pr: Awaited<ReturnType<typeof plant>>, recipient: PublicKey, era: bigint, x: Uint8Array, signer: Keypair) {
  const [, mig] = vpMigrateV1(signer.publicKey, pr.pool, pr.c7Buffer, await readPoolAccounts(W.conn, ERA), { ...pr, era, x });
  const vec64 = concat(u32le(pr.siblings.length), ...pr.siblings.map(u64le));
  const vec8 = concat(u32le(pr.directions.length), Uint8Array.from(pr.directions));
  const data = concat(disc('unshield_denominated_stark_v4'), pr.nullifier, pr.merkleRoot, u64le(pr.subtreeRoot), vec64, vec8, recipient.toBytes());
  // the v1 accounts of migrate_v1 (its first 10) and the recipient as remaining[0]
  const ix = new TransactionInstruction({ programId: ZK_SHIELDED, keys: mig.keys.slice(0, 11), data: Buffer.from(data) });
  return W.must([ix], 'v1 unshield (front-run)', signer);
}
const xOf = () => randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b));
const code = (e: unknown) => /Custom\((\d+)\)/.exec(String((e as Error).message))?.[1];
async function sweepIx(era: bigint, x: Uint8Array, signer: PublicKey) {
  return vpSweepMigrate(signer, await readPoolAccounts(W.conn, ERA), era, x);
}
const waitFor = async (f: () => boolean) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 50)); };

describe('sweep_migrate on the real programs (litesvm)', () => {
  it('front-run: the v1 proof lands first through the ordinary v1 unshield, vp_migrate_v1 fails, our relayer sweeps PDA(era, X) and the note lands at 0.995 SOL', async () => {
    let pda: PublicKey | null = null;
    const notes = [{ id: 'v1:fr', lamports: 1_000_000_000n }];
    // eslint-disable-next-line prefer-const
    let M: ReturnType<typeof wallet>;
    const v1Prover: V1Prover = {
      async proveToRecipient(_id, recipient, relayerKey) {
        const pr = await plant(1_000_000_000n, relayerKey, recipient);
        pda = recipient;
        // the attacker lands the public proof first; the C7 buffer authority signs, as any uploader of its own copy would
        const xHex = M.wal.vault().all().find((e) => e.type === 'migration' && !e.data.noteId)!.data.x;
        await frontRun(pr, recipient, ERA, Uint8Array.from(Buffer.from(xHex, 'hex')), W.relayerKey);
        return pr;
      },
    };
    M = wallet({ v1Notes: () => notes, v1Prover });
    await M.wal.create(); await M.wal.sync();
    await M.wal.vault().restoreTest();
    const before = W.shim.landed.length;
    const logsBefore = W.relayerLog.length;
    await M.wal.migrate('v1:fr', { residualShown: true });
    await waitFor(() => W.relayerLog.slice(logsBefore).includes('swept'));
    const txs = W.shim.landed.slice(before);
    log(`front-run: ${txs.length} transaction(s): ${txs.map((l) => (l.ok ? 'ok' : `failed ${l.err}`)).join(', ')}`);
    expect(W.relayerLog.slice(logsBefore).some((l) => l.startsWith('migration failed'))).toBe(true);
    expect(W.relayerLog.slice(logsBefore)).toContain('swept');
    expect((await W.bridge.get(pda!))?.lamports ?? 0).toBe(0);
    const sw = txs.filter((l) => l.ok && l.logs.some((x) => x.includes('Program data:')));
    expect(sw.length).toBe(1);
    const cu = /consumed (\d+) of/.exec(sw[0].logs.filter((x) => x.includes(ZK_SHIELDED.toBase58()) && x.includes('consumed')).at(-1) ?? '')?.[1];
    log(`MEASURED vp_sweep_migrate through our relayer on litesvm: ${cu} CU`);
    await W.crank(); await W.checkpoint(); await W.checkpoint();
    await M.wal.sync();
    expect(M.wal.notes().filter((n) => n.state === 'ready').map((n) => n.v)).toEqual([995_000_000n]);
    expect(M.wal.balance().v2.ready).toBe(995_000_000n);
  }, 900_000);

  it('the wallet call: a move our relayer never landed, then front-run; sweepMigrations() hands over (era, X) and the 10 SOL note lands at 9.95 SOL', async () => {
    let pr: Awaited<ReturnType<typeof plant>> | null = null;
    let pda: PublicKey | null = null;
    const v1Prover: V1Prover = {
      async proveToRecipient(_id, recipient, relayerKey) { pr = await plant(10_000_000_000n, relayerKey, recipient); pda = recipient; return pr; },
    };
    const notes = [{ id: 'v1:ten', lamports: 10_000_000_000n }];
    const M = wallet({ v1Notes: () => notes, v1Prover }, { dropMigrate: true });
    await M.wal.create(); await M.wal.sync();
    await M.wal.vault().restoreTest();
    const id = await M.wal.migrate('v1:ten', { residualShown: true });
    const x = Uint8Array.from(Buffer.from(id.slice(4), 'hex'));
    expect(migrationPda(ERA, x).equals(pda!)).toBe(true);
    // before the front-run the PDA holds nothing: our relayer reads it and sends no transaction
    const landedEmpty = W.shim.landed.length;
    const logsEmpty = W.relayerLog.length;
    expect(await M.wal.sweepMigrations()).toEqual([id]);
    await waitFor(() => W.relayerLog.slice(logsEmpty).some((l) => l.startsWith('refused: sweep')));
    expect(W.relayerLog.slice(logsEmpty)).toContain('refused: sweep low');
    expect(W.shim.landed.length).toBe(landedEmpty);
    await frontRun(pr!, pda!, ERA, x, W.relayerKey);
    expect((await W.bridge.get(pda!))?.lamports).toBe(9_950_000_000);
    const logsBefore = W.relayerLog.length;
    expect(await M.wal.sweepMigrations()).toEqual([id]);
    expect(M.events.some((e) => e.kind === 'sweepRequested' && e.noteId === id)).toBe(true);
    await waitFor(() => W.relayerLog.slice(logsBefore).includes('swept'));
    expect(W.relayerLog.slice(logsBefore)).toContain('swept');
    expect((await W.bridge.get(pda!))?.lamports ?? 0).toBe(0);
    await W.crank(); await W.checkpoint(); await W.checkpoint();
    await M.wal.sync();
    expect(M.wal.balance().v2.ready).toBe(9_950_000_000n);
    // nothing pending any more: a second call asks for nothing
    expect(await M.wal.sweepMigrations()).toEqual([]);
  }, 900_000);

  it('anyone may sweep: 0.0995 SOL plus a remainder below the rent-exempt minimum; the remainder goes to the fee pot with kappa', async () => {
    const x = xOf();
    const pda = migrationPda(ERA, x);
    await W.bridge.call('airdrop', { to: pda.toBase58(), lamports: 99_500_000 + 400_000 });
    const pot = pdas.pot(ERA);
    const potBefore = (await W.bridge.get(pot))!.lamports;
    const anyone = await fund(100_000_000);
    const r = await W.must(await sweepIx(ERA, x, anyone.publicKey), 'vp_sweep_migrate', anyone);
    log(`MEASURED vp_sweep_migrate (anyone, with remainder) on litesvm: ${r.cu} CU`);
    expect((await W.bridge.get(pda))?.lamports ?? 0).toBe(0);
    expect((await W.bridge.get(pot))!.lamports - potBefore).toBe(400_000 + 469);
  }, 120_000);

  it('refusals on the real program: 9144 below one payout, 9142 X binding, 9142 era above the current one, 9143 a v1 pool outside 0.1, 1 and 10 SOL', async () => {
    const anyone = await fund(1_000_000_000);
    // 9144: 99,499,999 lamports at the PDA
    const xLow = xOf();
    await W.bridge.call('airdrop', { to: migrationPda(ERA, xLow).toBase58(), lamports: 99_499_999 });
    const e1 = await W.must(await sweepIx(ERA, xLow, anyone.publicKey), 'sweep low', anyone).catch((e) => e);
    expect(code(e1)).toBe('9144');
    // 9142: the PDA account is not PDA(era, X) of the arguments
    const xA = xOf(); const xB = xOf();
    await W.bridge.call('airdrop', { to: migrationPda(ERA, xB).toBase58(), lamports: 995_000_000 });
    const [cu, ix] = await sweepIx(ERA, xA, anyone.publicKey);
    ix.keys[7] = { ...ix.keys[7], pubkey: migrationPda(ERA, xB) };
    const e2 = await W.must([cu, ix], 'sweep other PDA', anyone).catch((e) => e);
    expect(code(e2)).toBe('9142');
    // 9142: era above the current one, its own PDA funded
    const xE = xOf();
    await W.bridge.call('airdrop', { to: migrationPda(ERA + 1n, xE).toBase58(), lamports: 995_000_000 });
    const [cu2, ix2] = await sweepIx(ERA, xE, anyone.publicKey);
    ix2.keys[7] = { ...ix2.keys[7], pubkey: migrationPda(ERA + 1n, xE) };
    ix2.data = Buffer.from(concat(disc('vp_sweep_migrate'), u64le(ERA + 1n), xE));
    const e3 = await W.must([cu2, ix2], 'sweep future era', anyone).catch((e) => e);
    expect(code(e3)).toBe('9142');
    expect((await W.bridge.get(migrationPda(ERA + 1n, xE)))!.lamports).toBe(995_000_000);
    // 9143: a v1 note of a 0.5 SOL native pool
    const xM = xOf();
    const pr = await plant(500_000_000n, W.relayerKey.publicKey, migrationPda(ERA, xM));
    const e4 = await W.must(vpMigrateV1(W.relayerKey.publicKey, pr.pool, pr.c7Buffer, await readPoolAccounts(W.conn, ERA), { ...pr, era: ERA, x: xM }), 'migrate 0.5 SOL', W.relayerKey).catch((e) => e);
    expect(code(e4)).toBe('9143');
    log(`refusals: ${[e1, e2, e3, e4].map(code).join(', ')}`);
  }, 120_000);
});
