/**
 * verify4 2026-10-16 (the dupnote repair, checked): two entries of one note whose contents differ (the handoff's
 * out:<cm> that never saw its landing, the copy a second tab wrote from the landing), the spent flags and nullifiers
 * either may hold, the slot-1 counters (R2: no attempt index serves twice), two tabs syncing the same landing at once
 * and a stale tab writing the copy back after a repair, a repair that cannot be written, and a restore from a backup
 * file that holds a copy.
 */
import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { createProverClient, inlineBackend } from '../src/prover/client.js';
import { createRelayer } from '../src/relayer/index.js';
import { handleMirror, handleRelay, handleStatus } from '../src/server/handlers.js';
import { claimSigOk } from '../src/relayer/claimSig.js';
import { httpMirror, httpRelayer, type FetchLike } from '../src/transport/http.js';
import { MemoryStore, Vault, sealBackup, vaultRowKey, type KeyValueStore, type VaultEntry } from '../src/vault.js';
import { createStyxWallet, type StyxWallet } from '../src/wallet.js';
import { crowd } from './world.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { DEFAULT_POOL_PARAMS, PROFILE_V61 } from '../src/constants.js';
import { deriveKeys, msFromWords } from '../src/keys.js';
import { utf8 } from '../src/felt.js';
import { loadSlot1, planVjs, PlanError, type Payee } from '../src/vjs.js';
import { localKeyFromSignature, openPrivateBalance, sealedStorage } from '../src/easy.js';
import { mergeNoteCopies, noteFromEntry } from '../src/wallet/scan.js';
import { h, w } from './fixture.js';
import { SimPool } from './simpool.js';

const SUBMITTER = new PublicKey(new Uint8Array(32).fill(23)).toBytes();
const SOL = 1_000_000_000n;
const P = DEFAULT_POOL_PARAMS;
const KEY = localKeyFromSignature(new Uint8Array(64).fill(5), 'WalletV');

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
  const mature = () => { sim.endEpoch(); crowd(sim); sim.endEpoch(); sim.endEpoch(); clock.t = sim.unixTs + 400; };
  const exit = async (pb: { wallet: StyxWallet }, amount: bigint) => {
    const to = new PublicKey(randomBytes(platformCsprng, 32)).toBase58();
    return pb.wallet.send(await pb.wallet.prepare(pb.wallet.planPayment({ to: { kind: 'address', address: to }, amountLamports: amount }), { confirmExactExit: true }), { waitLandingMs: 30_000 });
  };
  return { sim, deps, depositor, mature, exit };
}

function twice(wallet: StyxWallet): string[] {
  const ids = new Map<string, string[]>();
  for (const e of wallet.vault().all()) if (e.type === 'note' && e.data.cm) ids.set(e.data.cm, [...(ids.get(e.data.cm) ?? []), e.id]);
  return [...ids.values()].filter((x) => x.length > 1).map((x) => x.join(' + '));
}

/** the note entries the store keeps (what the next open loads), by commitment */
async function stored(storage: KeyValueStore, words: string[]): Promise<Map<string, VaultEntry[]>> {
  const v = new Vault(sealedStorage(storage, KEY), [], deriveKeys(msFromWords(words)).bk, platformCsprng, 'recoverable');
  await v.load();
  const m = new Map<string, VaultEntry[]>();
  for (const e of v.all()) if (e.type === 'note') m.set(e.data.cm, [...(m.get(e.data.cm) ?? []), e]);
  return m;
}

/* ---------------- the merge, entry by entry ---------------- */

function bench() {
  const store = new MemoryStore();
  let t = 1_000;
  const v = new Vault(store, [], randomBytes(platformCsprng, 32), platformCsprng, 'recoverable', () => t);
  return { v, at: (x: number) => { t = x; } };
}
/** what writeHandoff keeps for an own change before its landing is seen (vjs.ts writeHandoff), on input tree 0 */
const handoff = (cm: string) => ({ cm, nf1: 'f1', j: '1', i: '2', v: '5000000', d: '0', beta: 'be', psi: 'ps', r: 'rr', g: '0', era: '0' });
/** what the scan writes from the landing (scan.ts self tag): the output tree, the era of that time, the leaf, nf */
const landing = (cm: string, extra: Record<string, string> = {}) => ({
  v: '5000000', a: '0', kind: '0', okind: '0', d: '0', beta: 'be', rho: 'ro', psi: 'ps', r: 'rr', s: 'rr', cm, idx: '7', g: '1', era: '3', landedAt: '1700000000', nf: 'n1', ...extra,
});
const copyOf = (cm: string, data: Record<string, string>, createdAt: number): VaultEntry => ({ id: `note:${cm}`, type: 'note', status: 'confirmed', value: data.v, createdAt, clear: { kind: 'never' }, data });

describe('the repair merges two entries of one note that hold different data (verify4 2026-10-16)', () => {
  it('a kept entry that never saw its landing takes the landing of the copy: leaf, tree, era, rho, time, nullifier, confirmed', async () => {
    const { v, at } = bench();
    await v.writePending([{ id: 'out:aa', type: 'note', value: '5000000', clear: { kind: 'after-slot', slot: 99 }, data: handoff('aa') }]);
    at(2_000);
    await v.importEntries([copyOf('aa', landing('aa'), 2_000)]);
    expect(await mergeNoteCopies(v)).toEqual(['note:aa']);
    const kept = v.get('out:aa')!;
    expect(kept.status).toBe('confirmed');
    expect(kept.data).toMatchObject({ idx: '7', g: '1', era: '3', rho: 'ro', s: 'rr', landedAt: '1700000000', nf: 'n1', v: '5000000' });
    expect(kept.data.spent).toBeUndefined();
    const n = noteFromEntry(kept)!;
    expect([n.idx, n.g, n.era, n.state]).toEqual([7, 1n, 3n, 'maturing']);
  });

  it('spent when either entry is, never otherwise; a nullifier only one entry holds is kept', async () => {
    for (const [keepSpent, copySpent] of [[false, false], [true, false], [false, true], [true, true]]) {
      const { v, at } = bench();
      // when the copy is not spent, the nullifier is one only the copy holds
      const { nf: _nf, ...noNf } = landing('bb', keepSpent ? { spent: '1' } : {});
      await v.writePending([{ id: 'out:bb', type: 'note', value: '5000000', clear: { kind: 'never' }, data: { ...(copySpent ? landing('bb', keepSpent ? { spent: '1' } : {}) : noNf), nf1: 'f1' } }]);
      at(2_000);
      await v.importEntries([copyOf('bb', landing('bb', copySpent ? { spent: '1' } : {}), 2_000)]);
      await mergeNoteCopies(v);
      const kept = v.get('out:bb')!;
      expect(v.all().filter((e) => e.type === 'note')).toHaveLength(1);
      expect(kept.data.spent === '1').toBe(keepSpent || copySpent);
      if (!copySpent) expect(kept.data.nf).toBe('n1');
      expect(v.backupState().backedLamports).toBe(keepSpent || copySpent ? 0n : 5_000_000n);
    }
  });

  it('the slot-1 counter after a merge is the larger of the two, the first dummy drawn is kept, and nothing else changes', async () => {
    const dummy = (x: string) => ({ beta: x, rho: x, psi: x, r: x });
    const cases: [number | null, number | null, number | null][] = [[2, 5, 5], [5, 2, 5], [5, null, 5], [null, 4, 4], [null, null, null], [3, 3, 3]];
    for (const [k, c, want] of cases) {
      const { v, at } = bench();
      const slot = (id: string, n: number, d: string | null) => ({ id: `slot1:${id}`, type: 'slot1' as const, value: '0', clear: { kind: 'never' as const }, data: { state: JSON.stringify({ noteId: id, dummy: d ? dummy(d) : null, attempts: n }) } });
      await v.writePending([{ id: 'out:cc', type: 'note', value: '5000000', clear: { kind: 'never' }, data: { ...landing('cc'), nf1: 'f1' } }, ...(k === null ? [] : [slot('out:cc', k, 'k')])]);
      at(2_000);
      await v.importEntries([copyOf('cc', landing('cc'), 2_000), ...(c === null ? [] : [{ ...slot('note:cc', c, 'c'), status: 'pending' as const, createdAt: 2_000 }])]);
      await mergeNoteCopies(v);
      const s = await loadSlot1(v, 'out:cc');
      expect(s?.attempts ?? null).toBe(want);
      if (s) expect(s.noteId).toBe('out:cc');
      if (s) expect(s.dummy?.beta).toBe(k !== null ? 'k' : 'c');
      expect(await loadSlot1(v, 'note:cc')).toBeNull();
    }
  });
});

/* ---------------- two tabs, a stale tab, a repair that cannot be written, a backup file ---------------- */

describe('two pages on one balance, and the paths around the repair (verify4 2026-10-16)', () => {
  it('two tabs scan one landing at once; the copy a stale tab writes back after a repair is merged again at the next open', async () => {
    const S = setting();
    const storage = new MemoryStore();
    const windows = new MemoryStore();
    const a = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY });
    await a.sync();
    await a.wallet.deposit(SOL, S.depositor());
    S.mature();
    await a.sync();
    const words = await a.words();
    const b = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY });
    await b.sync();
    await S.exit(a, 250_000_000n);
    S.mature();
    await Promise.all([a.sync(), b.sync()]);
    // neither page holds the note twice in memory; the store may (the guard at the write sees one page's memory)
    expect(twice(a.wallet)).toEqual([]);
    expect(twice(b.wallet)).toEqual([]);
    const change = a.wallet.notes().find((n) => n.state === 'ready')!;
    expect(b.wallet.balance().totalLamports).toBe(change.v);
    a.close();
    // a third page opens while b is still open: the repair leaves one entry, kept in the store
    const c = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY, retryMs: [] });
    await c.sync();
    expect(twice(c.wallet)).toEqual([]);
    expect([...(await stored(storage, words)).values()].filter((x) => x.length > 1)).toEqual([]);
    expect(c.wallet.balance().totalLamports).toBe(change.v);
    // c spends the change; b, stale, sees the spend and writes its own entry of the note back (spent)
    await S.exit(c, 100_000_000n);
    S.mature();
    await c.sync();
    await b.sync();
    const back = (await stored(storage, words)).get(Buffer.from(change.cm!).toString('hex'))!;
    expect(back.length).toBe(2);
    expect(back.every((e) => e.data.spent === '1')).toBe(true);
    const left = c.wallet.balance().totalLamports;
    b.close();
    c.close();
    const d = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY, retryMs: [] });
    await d.sync();
    expect(d.syncState()).toMatchObject({ phase: 'synced', error: null });
    expect(twice(d.wallet)).toEqual([]);
    expect(d.wallet.balance().totalLamports).toBe(left);
    expect(d.wallet.vault().backupState().backedLamports).toBe(left);
    d.close();
  }, 900_000);

  it('a repair that cannot be written leaves both entries; the planner still never pairs the note with itself; the next open repairs', async () => {
    const S = setting();
    const inner = new MemoryStore();
    let failPuts = false;
    // vaultids 2026-10-19: the rows of the out: entries, named by an HMAC of their ids (was the prefix 'v2e:out:')
    const outRows = new Set<string>();
    const storage: KeyValueStore = {
      get: (k) => inner.get(k), keys: () => inner.keys(), delete: (k) => inner.delete(k),
      put: async (k, v) => { if (failPuts && outRows.has(k)) throw new Error('quota'); return inner.put(k, v); },
    };
    const windows = new MemoryStore();
    const pb = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY });
    await pb.sync();
    await pb.wallet.deposit(SOL, S.depositor());
    S.mature();
    await pb.sync();
    await S.exit(pb, 250_000_000n);
    S.mature();
    await pb.sync();
    const words = await pb.words();
    const change = pb.wallet.notes().find((n) => n.state === 'ready')!;
    const kept = pb.wallet.vault().get(change.id)!;
    for (const e of pb.wallet.vault().all()) if (e.id.startsWith('out:')) outRows.add(vaultRowKey(deriveKeys(msFromWords(words)).bk, e.id));
    expect(outRows.has(vaultRowKey(deriveKeys(msFromWords(words)).bk, kept.id))).toBe(true);
    pb.close();
    const raw = new Vault(sealedStorage(storage, KEY), [], deriveKeys(msFromWords(words)).bk, platformCsprng, 'recoverable');
    await raw.load();
    await raw.importEntries([{ ...kept, id: `note:${kept.data.cm}`, createdAt: kept.createdAt + 60_000, data: { ...kept.data } }]);
    failPuts = true;
    // the kept entry cannot be written (the repair updates it first): the repair gives up, the sync still runs
    const stuck = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY, retryMs: [] });
    await stuck.sync();
    expect(stuck.syncState()).toMatchObject({ phase: 'synced', error: null });
    expect(twice(stuck.wallet)).toHaveLength(1);
    const notes = stuck.wallet.notes();
    const payee = (amount: bigint) => ({ kind: 'request', request: null as never, requestId: 'q', amount }) as Payee;
    // with the copy the change would be clean; the note alone leaves a change below V_min: never the copy
    const dust = planVjs(notes, payee(change.v - P.F - P.V_min / 2n), P, 'v1');
    expect(dust.inputs[1]).toBeNull();
    // more than the note holds: refused, never the note twice
    expect(() => planVjs(notes, payee(change.v), P, 'v2')).toThrow(PlanError);
    stuck.close();
    failPuts = false;
    const again = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY, retryMs: [] });
    expect(twice(again.wallet)).toEqual([]);
    expect([...(await stored(storage, words)).values()].filter((x) => x.length > 1)).toEqual([]);
    again.close();
  }, 900_000);

  it('a restore from a backup file that holds a note twice keeps one entry', async () => {
    const S = setting();
    const storage = new MemoryStore();
    const pb = await openPrivateBalance({ deps: S.deps, storage, windows: new MemoryStore(), localKey: KEY });
    await pb.sync();
    await pb.wallet.deposit(SOL, S.depositor());
    S.mature();
    await pb.sync();
    await S.exit(pb, 250_000_000n);
    S.mature();
    await pb.sync();
    const words = await pb.words();
    const change = pb.wallet.notes().find((n) => n.state === 'ready')!;
    const entries = pb.wallet.vault().all();
    const kept = pb.wallet.vault().get(change.id)!;
    pb.close();
    const bk = deriveKeys(msFromWords(words)).bk;
    const blob = sealBackup(bk, utf8(JSON.stringify({ v: 1, entries: [...entries, { ...kept, id: `note:${kept.data.cm}`, createdAt: kept.createdAt + 60_000 }] })), platformCsprng);
    const fresh = createStyxWallet({ ...S.deps, storage: new MemoryStore(), media: [] });
    await fresh.restore({ words, mode: 'recoverable', backups: [blob] });
    expect(twice(fresh)).toEqual([]);
    await fresh.sync();
    expect(twice(fresh)).toEqual([]);
    expect(fresh.balance().totalLamports).toBe(change.v);
    fresh.lock();
  }, 900_000);
});
