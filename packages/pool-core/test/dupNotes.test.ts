/**
 * dupnote 2026-10-16 (devnet wallets R and C1: every send refused "nullifier-pair", the balance above the history):
 * one note, one vault entry. In recoverable mode an own change is written at the handoff as out:<cm> (vjs.ts
 * writeHandoff); the scan that sees it land updates that entry. A later scan of the same landing (every reopen: the
 * replica starts empty and the kept windows are scanned again; a second tab that did not see the handoff) found it by
 * its self tag and wrote it again as note:<cm>. The balance counted it twice and the planner paired the note with
 * itself (nf_1 = nf_2), which the relayer refuses.
 */
import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { createProverClient, inlineBackend } from '../src/prover/client.js';
import { createRelayer } from '../src/relayer/index.js';
import { handleMirror, handleRelay, handleStatus } from '../src/server/handlers.js';
import { claimSigOk } from '../src/relayer/claimSig.js';
import { httpMirror, httpRelayer, type FetchLike } from '../src/transport/http.js';
import { MemoryStore, Vault, vaultRowKey, type VaultEntry } from '../src/vault.js';
import type { StyxWallet } from '../src/wallet.js';
import { crowd } from './world.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { DEFAULT_POOL_PARAMS, PROFILE_V61 } from '../src/constants.js';
import { deriveKeys, msFromWords } from '../src/keys.js';
import { planVjs, PlanError } from '../src/vjs.js';
import type { OwnNote } from '../src/notes.js';
import { localKeyFromSignature, openPrivateBalance, sealedStorage } from '../src/easy.js';
import { mergeNoteCopies } from '../src/wallet/scan.js';
import { h, w } from './fixture.js';
import { SimPool } from './simpool.js';

const SUBMITTER = new PublicKey(new Uint8Array(32).fill(21)).toBytes();
const SOL = 1_000_000_000n;
const P = DEFAULT_POOL_PARAMS;
const KEY_A = localKeyFromSignature(new Uint8Array(64).fill(1), 'WalletA');
const KEY_B = localKeyFromSignature(new Uint8Array(64).fill(2), 'WalletB');

function setting() {
  const sim = new SimPool(w, h);
  const relayer = createRelayer({
    endpoints: ['https://rpc-a.example'], transport: sim.transport(SUBMITTER), view: async () => sim.view(),
    verifyProof: (s) => w.vjs_verify(s.proof, s.statement, sim.deployment, SUBMITTER, PROFILE_V61),
    rng: platformCsprng, epochSlots: 750n, store: new MemoryStore(), sleep: async () => {}, relayerKey: new PublicKey(SUBMITTER), log: () => {},
    claimOk: (s) => claimSigOk(s, (x) => w.vjs_digest(x.proof, x.statement, sim.deployment, SUBMITTER, PROFILE_V61)),
  });
  const mirror = sim.mirror();
  const fetchFn: FetchLike = async (url, init) => {
    const u = new URL(url);
    const r = u.pathname === '/api/v2/relay'
      ? await handleRelay(relayer, SUBMITTER, { method: init?.method ?? 'GET', ip: '203.0.113.9', body: init?.body })
      : u.pathname === '/api/v2/status'
        ? handleStatus(relayer, u.searchParams)
        : await handleMirror(mirror, u.searchParams);
    const b = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body;
    return { ok: r.status === 200, status: r.status, arrayBuffer: async () => b.slice().buffer, json: async () => JSON.parse(new TextDecoder().decode(b)) };
  };
  const clock = { t: sim.unixTs };
  const deps = {
    w, mirror: httpMirror('https://styx.test', fetchFn), relayer: httpRelayer('https://styx.test', fetchFn),
    prover: createProverClient(inlineBackend(w)), chain: { ...sim.chain(), params: async () => P },
    pool: { config: sim.config, deployment: sim.deployment }, now: () => clock.t,
  };
  const depositor = () => {
    const a = new PublicKey(randomBytes(platformCsprng, 32));
    return { address: a.toBase58(), sendDeposit: async (door: bigint, x: Uint8Array) => sim.deposit(a.toBytes(), door, x) };
  };
  /** three epochs with a crowd: what lands now is checkpointed and ready */
  const mature = () => { sim.endEpoch(); crowd(sim); sim.endEpoch(); sim.endEpoch(); clock.t = sim.unixTs + 400; };
  return { sim, deps, depositor, clock, mature };
}

/** the commitments the vault keeps under more than one note entry */
function twice(wallet: StyxWallet): string[] {
  const ids = new Map<string, string[]>();
  for (const e of wallet.vault().all()) if (e.type === 'note' && e.data.cm) ids.set(e.data.cm, [...(ids.get(e.data.cm) ?? []), e.id]);
  return [...ids.values()].filter((x) => x.length > 1).map((x) => x.join(' + '));
}

/**
 * A plug-and-play balance on `storage` that deposited 1 SOL and paid 0.25 SOL out: its change (the only note left,
 * out:<cm>) has landed and is ready. Returns the open balance and the change.
 */
async function withChange(S: ReturnType<typeof setting>, storage: MemoryStore, windows: MemoryStore) {
  const pb = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY_A });
  await pb.sync();
  await pb.wallet.deposit(SOL, S.depositor());
  S.mature();
  await pb.sync();
  const exitTo = new PublicKey(randomBytes(platformCsprng, 32)).toBase58();
  await pb.wallet.send(await pb.wallet.prepare(pb.wallet.planPayment({ to: { kind: 'address', address: exitTo }, amountLamports: 250_000_000n }), { confirmExactExit: true }), { waitLandingMs: 30_000 });
  S.mature();
  await pb.sync();
  const ready = pb.wallet.notes().filter((n) => n.state === 'ready');
  expect(ready).toHaveLength(1);
  expect(ready[0].id.startsWith('out:')).toBe(true);
  return { pb, change: ready[0] };
}

/**
 * A request (another balance) whose amount the change covers alone with a change below V_min (abandoned), while the
 * change taken twice would leave a clean change: the shape of the payments R and C1 could no longer make.
 */
async function dustRequest(S: ReturnType<typeof setting>, change: bigint): Promise<{ text: string; amount: bigint }> {
  const payee = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), localKey: KEY_B });
  const amount = change - P.F - P.V_min / 2n;
  const text = (await payee.wallet.createRequest({})).text;
  payee.close();
  return { text, amount };
}

describe('one vault entry per note across reopens (dupnote 2026-10-16)', () => {
  it('a reopen after an own change landed keeps one entry per note and the balance; a payment the change covers alone lands', async () => {
    const S = setting();
    const storage = new MemoryStore();
    const windows = new MemoryStore();
    const { pb, change } = await withChange(S, storage, windows);
    const total = pb.wallet.balance().totalLamports;
    expect(total).toBe(change.v);
    pb.close();
    // the page is opened again: an empty replica, the kept windows scanned again over the vault that holds the change
    // (no retry: a sync that fails once is reported, never hidden by a second run that has nothing left to scan)
    const again = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY_A, retryMs: [] });
    await again.sync();
    expect.soft(again.syncState()).toMatchObject({ phase: 'synced', error: null });
    expect.soft(twice(again.wallet)).toEqual([]);
    expect.soft(again.wallet.balance().totalLamports).toBe(total);
    // master fd19f346: the planner paired the change with its copy (nf_1 = nf_2) and the relayer refused it
    const q = await dustRequest(S, change.v);
    const plan = again.wallet.planPayment({ to: { kind: 'request', text: q.text }, amountLamports: q.amount });
    const sent = await again.wallet.send(await again.wallet.prepare(plan), { waitLandingMs: 30_000 });
    expect(sent.attempts).toBe(1);
    expect(again.wallet.notes().filter((n) => n.state !== 'spent')).toEqual([]);
    again.close();
  }, 600_000);

  it('two tabs on one balance: the tab that did not see the handoff writes nothing twice in memory, and the next open keeps one entry per note', async () => {
    const S = setting();
    const storage = new MemoryStore();
    const windows = new MemoryStore();
    const a = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY_A });
    await a.sync();
    await a.wallet.deposit(SOL, S.depositor());
    S.mature();
    await a.sync();
    // a second tab opens the same balance before the payment
    const b = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY_A });
    await b.sync();
    const exitTo = new PublicKey(randomBytes(platformCsprng, 32)).toBase58();
    await a.wallet.send(await a.wallet.prepare(a.wallet.planPayment({ to: { kind: 'address', address: exitTo }, amountLamports: 250_000_000n }), { confirmExactExit: true }), { waitLandingMs: 30_000 });
    S.mature();
    await a.sync();
    await b.sync();
    const total = a.wallet.balance().totalLamports;
    expect(twice(a.wallet)).toEqual([]);
    expect(twice(b.wallet)).toEqual([]);
    expect(b.wallet.balance().totalLamports).toBe(total);
    a.close();
    b.close();
    const again = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY_A, retryMs: [] });
    await again.sync();
    expect(again.syncState()).toMatchObject({ phase: 'synced', error: null });
    expect(twice(again.wallet)).toEqual([]);
    expect(again.wallet.balance().totalLamports).toBe(total);
    again.close();
  }, 600_000);

  it('a vault that holds a note twice (written by the earlier version) is repaired on open: one entry, the larger attempt counter, and the note spends', async () => {
    const S = setting();
    const storage = new MemoryStore();
    const windows = new MemoryStore();
    const { pb, change } = await withChange(S, storage, windows);
    const words = await pb.words();
    const kept = pb.wallet.vault().get(change.id)!;
    pb.close();
    // what the earlier version wrote at a reopen: the same note as note:<cm>, and the slot-1 state of the refused
    // attempts that paired it with itself (attempt indices 0 to 2 under that id)
    const cm = kept.data.cm;
    const copy: VaultEntry = {
      id: `note:${cm}`, type: 'note', status: 'confirmed', value: kept.value, createdAt: kept.createdAt + 60_000, clear: { kind: 'never' },
      data: Object.fromEntries(['v', 'beta', 'rho', 'psi', 'r', 's', 'cm', 'idx', 'g', 'era', 'landedAt', 'nf'].map((k) => [k, kept.data[k]]).concat([['a', '0'], ['kind', '0'], ['okind', '0'], ['d', '0']])),
    };
    const slot1: VaultEntry = {
      id: `slot1:note:${cm}`, type: 'slot1', status: 'pending', value: '0', createdAt: kept.createdAt + 120_000, clear: { kind: 'never' },
      data: { state: JSON.stringify({ noteId: `note:${cm}`, dummy: null, attempts: 3 }) },
    };
    const raw = new Vault(sealedStorage(storage, KEY_A), [], deriveKeys(msFromWords(words)).bk, platformCsprng, 'recoverable');
    await raw.load();
    await raw.importEntries([copy, slot1]);
    const before = new Vault(sealedStorage(storage, KEY_A), [], deriveKeys(msFromWords(words)).bk, platformCsprng, 'recoverable');
    await before.load();
    expect(before.all().filter((e) => e.type === 'note' && e.data.cm === cm)).toHaveLength(2);

    const again = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY_A, retryMs: [] });
    expect(twice(again.wallet)).toEqual([]);
    expect(again.wallet.vault().get(`note:${cm}`)).toBeUndefined();
    expect(again.wallet.vault().get(`slot1:note:${cm}`)).toBeUndefined();
    expect(JSON.parse(again.wallet.vault().get(`slot1:${change.id}`)!.data.state)).toMatchObject({ noteId: change.id, attempts: 3 });
    await again.sync();
    expect(again.syncState()).toMatchObject({ phase: 'synced', error: null });
    expect(twice(again.wallet)).toEqual([]);
    expect(again.wallet.balance().totalLamports).toBe(change.v);
    // the repair is kept: the store holds one entry for the note
    const after = new Vault(sealedStorage(storage, KEY_A), [], deriveKeys(msFromWords(words)).bk, platformCsprng, 'recoverable');
    await after.load();
    expect(after.all().filter((e) => e.type === 'note' && e.data.cm === cm).map((e) => e.id)).toEqual([change.id]);
    // the stuck payment: it lands, at the attempt index that follows the refused ones (R2: the counter never restarts)
    const q = await dustRequest(S, change.v);
    const plan = again.wallet.planPayment({ to: { kind: 'request', text: q.text }, amountLamports: q.amount });
    const sent = await again.wallet.send(await again.wallet.prepare(plan), { waitLandingMs: 30_000 });
    expect(sent.attempts).toBe(1);
    expect(again.wallet.vault().get(`attempt:${plan.id}:3`)).toBeDefined();
    expect(again.wallet.notes().filter((n) => n.state !== 'spent')).toEqual([]);
    again.close();
  }, 600_000);
});

describe('one note is never written twice, nor paired with itself', () => {
  it('the vault refuses a second note entry for a commitment it keeps; nothing is written', async () => {
    const store = new MemoryStore();
    const bk = randomBytes(platformCsprng, 32);
    const v = new Vault(store, [], bk, platformCsprng, 'recoverable');
    await v.writePending([{ id: 'out:aa', type: 'note', value: '5', clear: { kind: 'never' }, data: { cm: 'aa', v: '5' } }]);
    const keys = await store.keys();
    await expect(v.writePending([{ id: 'note:aa', type: 'note', value: '5', clear: { kind: 'never' }, data: { cm: 'aa', v: '5' } }])).rejects.toThrow(/already/);
    // the same entry written again (its own id) and another note pass
    await v.writePending([{ id: 'out:aa', type: 'note', value: '5', clear: { kind: 'never' }, data: { cm: 'aa', v: '5' } }]);
    await v.writePending([{ id: 'note:bb', type: 'note', value: '5', clear: { kind: 'never' }, data: { cm: 'bb', v: '5' } }]);
    expect(v.get('note:aa')).toBeUndefined();
    // vaultids 2026-10-19: a row is named by an HMAC of its id (was 'v2e:note:bb')
    expect((await store.keys()).sort()).toEqual([...keys, vaultRowKey(bk, 'note:bb')].sort());
  });

  it('the repair keeps the first entry, spent when either copy is, and one slot-1 state with the larger counter; the store keeps it', async () => {
    const store = new MemoryStore();
    const bk = randomBytes(platformCsprng, 32);
    let t = 1_000;
    const v = new Vault(store, [], bk, platformCsprng, 'recoverable', () => t);
    const dummy = { beta: '01', rho: '02', psi: '03', r: '04' };
    const slot = (id: string, attempts: number, d: typeof dummy | null) => ({ id: `slot1:${id}`, type: 'slot1' as const, value: '0', clear: { kind: 'never' as const }, data: { state: JSON.stringify({ noteId: id, dummy: d, attempts }) } });
    await v.writePending([{ id: 'out:aa', type: 'note', value: '5', clear: { kind: 'never' }, data: { cm: 'aa', v: '5', idx: '7', nf1: 'f1' } }, slot('out:aa', 2, dummy)]);
    t = 2_000;
    // what an earlier version wrote: the copy, spent by a later sync, and the refused attempts under its id
    await v.importEntries([
      { id: 'note:aa', type: 'note', status: 'confirmed', value: '5', createdAt: t, clear: { kind: 'never' }, data: { cm: 'aa', v: '5', idx: '7', nf: 'n1', spent: '1' } },
      { ...slot('note:aa', 5, null), status: 'pending', createdAt: t },
    ]);
    expect(await mergeNoteCopies(v)).toEqual(['note:aa', 'slot1:note:aa']);
    const back = new Vault(store, [], bk, platformCsprng, 'recoverable');
    await back.load();
    for (const x of [v, back]) {
      expect(x.all().filter((e) => e.type === 'note').map((e) => e.id)).toEqual(['out:aa']);
      expect(x.get('out:aa')!.data).toMatchObject({ cm: 'aa', nf1: 'f1', nf: 'n1', spent: '1' });
      expect(x.get('out:aa')!.status).toBe('confirmed');
      expect(JSON.parse(x.get('slot1:out:aa')!.data.state)).toEqual({ noteId: 'out:aa', dummy, attempts: 5 });
      expect(x.get('slot1:note:aa')).toBeUndefined();
    }
    expect(await mergeNoteCopies(back)).toEqual([]);
  });

  it('the planner never pairs a note with another entry of the same note', () => {
    const note = (id: string, cm: number, idx: number, v: bigint): OwnNote => ({
      id, v, a: 0n, kind: 0, okind: 0, d: 0n, beta: new Uint8Array(96), rho: new Uint8Array(32), psi: new Uint8Array(32), r: new Uint8Array(32),
      s: new Uint8Array(32), cm: new Uint8Array(32).fill(cm), idx, g: 0n, era: 0n, landedAt: 1, state: 'ready',
    });
    const x = note('out:x', 7, 41, 10_000_000n);
    const copy = note('note:x', 7, 41, 10_000_000n);
    const payee = { kind: 'exit' as const, recipient: new Uint8Array(32).fill(3), amount: 0n };
    // the note alone leaves a change below V_min (1.35 M); with its copy the change would be clean: never the copy
    const one = planVjs([x, copy], { ...payee, amount: 8_000_000n }, P, 'p1');
    expect(one.inputs[1]).toBeNull();
    // more than the note holds: refused, never the note twice
    expect(() => planVjs([x, copy], { ...payee, amount: 12_000_000n }, P, 'p2')).toThrow(PlanError);
    // the same leaf under another commitment encoding (a copy whose cm was not kept): still the same note
    const leafCopy = { ...note('note:y', 9, 41, 10_000_000n) };
    expect(() => planVjs([x, leafCopy], { ...payee, amount: 12_000_000n }, P, 'p3')).toThrow(PlanError);
    // two different notes still pair
    const y = note('out:y', 8, 42, 10_000_000n);
    const two = planVjs([x, y], { ...payee, amount: 12_000_000n }, P, 'p4');
    expect(two.inputs.map((n) => n?.id).sort()).toEqual(['out:x', 'out:y']);
  });
});
