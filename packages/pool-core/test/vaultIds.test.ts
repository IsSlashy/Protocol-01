/**
 * hardening 2026-10-19, lane vaultids (plan review B1): a dump of the browser's storage, without the wallet or the words,
 * must name nothing of the device's activity (white paper 2.6: a thief "needs your browser storage and your wallet").
 * Until 152598c2 the vault named each row `v2e:<id>`, and an id is an on-chain identifier: a deposit's X (dep:), a note's
 * cm (note:, out:, received:, refund:, sdet:), an exit's nf_1 (exited:), a key (selfkey:). A row is now named `v2h:` and
 * 16 bytes of HMAC-SHA256(k_id, id), k_id = HKDF(vaultKey, "P01/v2/vault-id"), and the id stays in the sealed body. Rows
 * written by 152598c2 are moved at load, each written under its new name before its old row goes.
 */
import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { createProverClient, inlineBackend } from '../src/prover/client.js';
import { createRelayer } from '../src/relayer/index.js';
import { handleMirror, handleRelay, handleStatus } from '../src/server/handlers.js';
import { claimSigOk } from '../src/relayer/claimSig.js';
import { httpMirror, httpRelayer, type FetchLike } from '../src/transport/http.js';
import { MemoryStore, Vault, type KeyValueStore, type VaultEntry } from '../src/vault.js';
import type { StyxWallet } from '../src/wallet.js';
import { crowd } from './world.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { DEFAULT_POOL_PARAMS, PROFILE_V61 } from '../src/constants.js';
import { deriveKeys, msFromWords } from '../src/keys.js';
import { toHex, utf8 } from '../src/felt.js';
import { localKeyFromSignature, openPrivateBalance, RestoreMismatchError, restorePrivateBalance, sealedStorage } from '../src/easy.js';
import { Vault as Vault152598c2 } from './legacy/vault-152598c2.js';
import { h, w } from './fixture.js';
import { SimPool } from './simpool.js';

const SUBMITTER = new PublicKey(new Uint8Array(32).fill(29)).toBytes();
const SOL = 1_000_000_000n;
const P = DEFAULT_POOL_PARAMS;
const KEY = localKeyFromSignature(new Uint8Array(64).fill(7), 'WalletI');
const KEY_PAYER = localKeyFromSignature(new Uint8Array(64).fill(8), 'WalletJ');
const rng = platformCsprng;

/** the row name the spec gives, computed here on its own (never with the vault's code) */
function specRow(bk: Uint8Array, id: string): string {
  const vaultKey = hkdf(sha256, bk, new Uint8Array(0), utf8('P01/v2/vault'), 32);
  const kId = hkdf(sha256, vaultKey, new Uint8Array(0), utf8('P01/v2/vault-id'), 32);
  return `v2h:${toHex(hmac(sha256, kId, utf8(id)).subarray(0, 16))}`;
}

const hex32 = () => toHex(randomBytes(rng, 32));
const b58 = () => new PublicKey(randomBytes(rng, 32)).toBase58();

/** one entry of each kind of id the core writes, with on-chain identifiers as a device's would hold */
function entries(): Omit<VaultEntry, 'status' | 'createdAt'>[] {
  const nf1 = hex32();
  const self = b58();
  return [
    { id: `dep:${hex32()}`, type: 'deposit', value: '1000000000', clear: { kind: 'after-block-height', height: 10 }, data: { wallet: b58(), door: '1000000000' } },
    { id: `note:${'a1'.repeat(32)}`, type: 'note', value: '370000000', clear: { kind: 'never' }, data: { cm: 'a1'.repeat(32), v: '370000000' } },
    { id: `out:${'b2'.repeat(32)}`, type: 'note', value: '120000000', clear: { kind: 'never' }, data: { cm: 'b2'.repeat(32), v: '120000000' } },
    { id: `exited:${nf1}`, type: 'exited', value: '0', clear: { kind: 'never' }, data: { to: b58(), v: '250000000' } },
    { id: `selfkey:${self}`, type: 'self-key', value: '0', clear: { kind: 'never' }, data: { pk: self } },
    { id: `reqk:${hex32()}`, type: 'request', value: '0', clear: { kind: 'until-paid' }, data: { text: `styx-req:${hex32()}` } },
    { id: `attempt:${hex32().slice(0, 12)}:0`, type: 'vjs-attempt', value: '0', clear: { kind: 'after-slot', slot: 5 }, data: { nf1 } },
    { id: `mig:${hex32()}`, type: 'migration', value: '100000000', clear: { kind: 'never' }, data: {} },
  ];
}

/** what a row may not show: every part of an id or a value of 16 characters or more, and the amounts */
function needles(es: VaultEntry[], extra: string[] = []): string[] {
  const out = new Set<string>(extra);
  const add = (s: string) => {
    for (const p of s.split(/[:,"{}\s]/)) if (p.length >= 16 || /^\d{8,}$/.test(p)) out.add(p);
  };
  for (const e of es) {
    add(e.id);
    add(e.value);
    for (const v of Object.values(e.data)) add(v);
  }
  return [...out];
}

/** every raw key and every raw value of the store, as hex and as text: none holds a needle */
function namesNothing(m: Map<string, unknown>, ns: string[], allowed: RegExp): string[] {
  const found: string[] = [];
  for (const [k, v] of m) {
    if (!allowed.test(k)) found.push(`key ${k}`);
    const raw = v instanceof Uint8Array ? v : utf8(JSON.stringify(v));
    const text = Buffer.from(raw).toString('latin1');
    const hex = toHex(raw);
    for (const n of ns) {
      if (k.toLowerCase().includes(n.toLowerCase())) found.push(`key ${k} names ${n.slice(0, 24)}`);
      if (text.includes(n) || (/^[0-9a-f]+$/i.test(n) && n.length >= 16 && hex.includes(n.toLowerCase()))) found.push(`value of ${k} holds ${n.slice(0, 24)}`);
    }
  }
  return found;
}

/** a store whose puts or deletes of some keys fail while `on` (a quota, or a tab closed between two writes) */
function flaky(inner: MemoryStore, o: { put?: (k: string) => boolean; del?: (k: string) => boolean }) {
  const st = { on: true };
  const store: KeyValueStore = {
    get: (k) => inner.get(k),
    keys: () => inner.keys(),
    put: async (k, v) => {
      if (st.on && o.put?.(k)) throw new Error('quota');
      return inner.put(k, v);
    },
    delete: async (k) => {
      if (st.on && o.del?.(k)) throw new Error('closed');
      return inner.delete(k);
    },
  };
  return { store, st };
}

const byId = (es: VaultEntry[]) => [...es].sort((a, b) => (a.id < b.id ? -1 : 1));
const legacyRows = (m: MemoryStore) => [...m.m.keys()].filter((k) => k.startsWith('v2e:'));

/** a store as 152598c2 left it: the entries written by that version's vault, and a sealed master secret beside them */
async function oldStore(bk: Uint8Array, es = entries()) {
  const store = new MemoryStore();
  const old = new Vault152598c2(store, [], bk, rng, 'recoverable', () => 1_000);
  await old.writePending(es);
  await old.update(es[1].id, { status: 'confirmed' });
  await store.put('wallet:ms', randomBytes(rng, 48));
  const want = byId(old.all());
  return { store, want, ids: want.map((e) => e.id) };
}

describe('a row is named by an HMAC of its id, never by the id (B1)', () => {
  it('every write, update, import and delete uses v2h: + 16 bytes of HMAC-SHA256(HKDF(vaultKey, "P01/v2/vault-id"), id); the id stays in the sealed body', async () => {
    const bk = randomBytes(rng, 32);
    const store = new MemoryStore();
    const v = new Vault(store, [], bk, rng, 'recoverable', () => 1_000);
    const es = entries();
    await v.writePending(es);
    await v.update(es[1].id, { status: 'confirmed', data: { spent: '1' } });
    const cm = 'c3'.repeat(32);
    await v.importEntries([{ id: `received:${cm}`, type: 'received', status: 'confirmed', value: '5', createdAt: 2_000, clear: { kind: 'never' }, data: { cm } }]);
    const ids = v.all().map((e) => e.id);
    expect(ids).toHaveLength(es.length + 1);
    expect([...store.m.keys()].sort()).toEqual(ids.map((id) => specRow(bk, id)).sort());
    // never the vault key itself, nor the backup key, as the HMAC key
    const vaultKey = hkdf(sha256, bk, new Uint8Array(0), utf8('P01/v2/vault'), 32);
    for (const id of ids) {
      expect(store.m.has(`v2h:${toHex(hmac(sha256, vaultKey, utf8(id)).subarray(0, 16))}`)).toBe(false);
      expect(store.m.has(`v2h:${toHex(hmac(sha256, bk, utf8(id)).subarray(0, 16))}`)).toBe(false);
    }
    expect(namesNothing(store.m, needles(v.all()), /^v2h:[0-9a-f]{32}$/)).toEqual([]);
    // the next open reads every entry back from its sealed body
    const again = new Vault(store, [], bk, rng, 'recoverable');
    await again.load();
    expect(byId(again.all())).toEqual(byId(v.all()));
    // a paid request, a merged copy and the expired pending entries leave nothing under any name
    await again.markPaid(es[5].id);
    await again.remove([es[2].id]);
    await again.clearExpired(6, 11);
    const left = again.all().map((e) => e.id);
    expect(left).not.toContain(es[5].id);
    expect(left).not.toContain(es[2].id);
    expect(left).not.toContain(es[0].id);
    expect(left).not.toContain(es[6].id);
    expect([...store.m.keys()].sort()).toEqual(left.map((id) => specRow(bk, id)).sort());
  });

  it('another vault key names the same id differently (the name is no function of the id alone)', async () => {
    const id = `note:${'d4'.repeat(32)}`;
    const a = new MemoryStore();
    const b = new MemoryStore();
    for (const s of [a, b]) await new Vault(s, [], randomBytes(rng, 32), rng, 'recoverable').writePending([{ id, type: 'note', value: '1', clear: { kind: 'never' }, data: { cm: 'd4'.repeat(32) } }]);
    expect([...a.m.keys()]).toHaveLength(1);
    expect([...a.m.keys()][0]).not.toBe([...b.m.keys()][0]);
  });
});

describe('a store written by 152598c2 (devnet users) opens on the new code', () => {
  it('the same entries; each row moved under its new name, the old rows gone, every other row untouched; a second open writes nothing', async () => {
    const bk = randomBytes(rng, 32);
    const { store, want, ids } = await oldStore(bk);
    const ms = store.m.get('wallet:ms')!;
    const backup = new Vault152598c2(store, [], bk, rng, 'recoverable');
    await backup.load();
    const v = new Vault(store, [], bk, rng, 'recoverable');
    await v.load();
    expect(byId(v.all())).toEqual(want);
    expect(v.backupState()).toEqual(backup.backupState());
    expect(legacyRows(store)).toEqual([]);
    expect([...store.m.keys()].sort()).toEqual([...ids.map((id) => specRow(bk, id)), 'wallet:ms'].sort());
    expect(store.m.get('wallet:ms')).toBe(ms);
    const rows = new Map(store.m);
    const again = new Vault(store, [], bk, rng, 'recoverable');
    await again.load();
    expect(byId(again.all())).toEqual(want);
    expect(store.m).toEqual(rows);
  });

  it('a move that cannot be written keeps the old row (never deleted before its copy is written); a later change stands; the next open finishes', async () => {
    const bk = randomBytes(rng, 32);
    const { store, want, ids } = await oldStore(bk);
    const f = flaky(store, { put: (k) => k.startsWith('v2h:') });
    const v = new Vault(f.store, [], bk, rng, 'recoverable');
    await v.load();
    expect(byId(v.all())).toEqual(want);
    expect(legacyRows(store).sort()).toEqual(ids.map((id) => `v2e:${id}`).sort());
    // the store takes writes again: a note is spent in this session (its old row still says unspent)
    f.st.on = false;
    await v.update(want.find((e) => e.id.startsWith('note:'))!.id, { data: { spent: '1' } });
    const next = new Vault(store, [], bk, rng, 'recoverable');
    await next.load();
    expect(next.all().find((e) => e.id.startsWith('note:'))!.data.spent).toBe('1');
    expect(next.all()).toHaveLength(want.length);
    expect(legacyRows(store)).toEqual([]);
    expect([...store.m.keys()].filter((k) => k.startsWith('v2h:')).sort()).toEqual(ids.map((id) => specRow(bk, id)).sort());
  });

  it('a crash between the write and the delete leaves both rows: the next open keeps one entry per id, the changes made since stand, nothing is counted twice', async () => {
    const bk = randomBytes(rng, 32);
    const { store, want, ids } = await oldStore(bk);
    // the tab ends after the copies are written, before any old row goes
    const f = flaky(store, { del: (k) => k.startsWith('v2e:') });
    const v = new Vault(f.store, [], bk, rng, 'recoverable');
    await v.load();
    f.st.on = false;
    expect(byId(v.all())).toEqual(want);
    expect(legacyRows(store)).toHaveLength(ids.length);
    expect([...store.m.keys()].filter((k) => k.startsWith('v2h:'))).toHaveLength(ids.length);
    // the session goes on before the next open: a note is spent, a request is paid
    const note = want.find((e) => e.id.startsWith('note:'))!;
    const req = want.find((e) => e.type === 'request')!;
    await v.update(note.id, { data: { spent: '1' } });
    await v.markPaid(req.id);
    const next = new Vault(store, [], bk, rng, 'recoverable');
    await next.load();
    expect(next.all().map((e) => e.id).sort()).toEqual(ids.filter((id) => id !== req.id).sort());
    expect(next.get(note.id)!.data.spent).toBe('1');
    expect(next.all().filter((e) => e.type === 'note' && e.data.cm === note.data.cm)).toHaveLength(1);
    expect(next.backupState().unbackedLamports + next.backupState().backedLamports).toBe(v.backupState().unbackedLamports + v.backupState().backedLamports);
    expect(legacyRows(store)).toEqual([]);
    // and the open after it changes nothing more
    const rows = new Map(store.m);
    await new Vault(store, [], bk, rng, 'recoverable').load();
    expect(store.m).toEqual(rows);
  });

  it('a tab still running 152598c2 writes its row again after the move: the next open takes that newer row', async () => {
    const bk = randomBytes(rng, 32);
    const { store, want } = await oldStore(bk);
    const oldTab = new Vault152598c2(store, [], bk, rng, 'recoverable');
    await oldTab.load();
    await new Vault(store, [], bk, rng, 'recoverable').load();
    expect(legacyRows(store)).toEqual([]);
    const note = want.find((e) => e.id.startsWith('note:'))!;
    await oldTab.update(note.id, { data: { spent: '1' } });
    expect(legacyRows(store)).toEqual([`v2e:${note.id}`]);
    const next = new Vault(store, [], bk, rng, 'recoverable');
    await next.load();
    expect(next.get(note.id)!.data.spent).toBe('1');
    expect(next.all()).toHaveLength(want.length);
    expect(legacyRows(store)).toEqual([]);
  });

  it('while a 152598c2 row may remain (its delete failed), every delete takes it too: nothing expired, merged or paid comes back (verify 2026-10-19, mutants V01 to V03)', async () => {
    const bk = randomBytes(rng, 32);
    const { store, want, ids } = await oldStore(bk);
    const f = flaky(store, { del: (k) => k.startsWith('v2e:') });
    const v = new Vault(f.store, [], bk, rng, 'recoverable');
    await v.load();
    f.st.on = false;
    expect(legacyRows(store)).toHaveLength(ids.length);
    // the session goes on: the expired entries are cleared (the deposit past its block height, the attempt past its
    // slot), a copy is merged away (dupnote repair), a request is paid
    const merged = want.find((e) => e.id.startsWith('out:'))!.id;
    const req = want.find((e) => e.type === 'request')!.id;
    const expired = await v.clearExpired(6, 11);
    expect(expired.sort()).toEqual(want.filter((e) => e.id.startsWith('dep:') || e.id.startsWith('attempt:')).map((e) => e.id).sort());
    await v.remove([merged]);
    await v.markPaid(req);
    const gone = [...expired, merged, req];
    const next = new Vault(store, [], bk, rng, 'recoverable');
    await next.load();
    expect(next.all().map((e) => e.id).sort()).toEqual(ids.filter((id) => !gone.includes(id)).sort());
    expect(legacyRows(store)).toEqual([]);
  });

  it('a recovery whose delete fails again keeps the copy marked: a change made in that session stands at the next open (verify 2026-10-19, mutant V04)', async () => {
    const bk = randomBytes(rng, 32);
    const { store, want } = await oldStore(bk);
    const f = flaky(store, { del: (k) => k.startsWith('v2e:') });
    // the first open writes the copies, then its deletes fail; the second finds both rows (the copies stand) and its
    // deletes fail again
    await new Vault(f.store, [], bk, rng, 'recoverable').load();
    const second = new Vault(f.store, [], bk, rng, 'recoverable');
    await second.load();
    f.st.on = false;
    const note = want.find((e) => e.id.startsWith('note:'))!;
    await second.update(note.id, { data: { spent: '1' } });
    const third = new Vault(store, [], bk, rng, 'recoverable');
    await third.load();
    expect(third.get(note.id)!.data.spent).toBe('1');
    expect(third.all()).toHaveLength(want.length);
    expect(legacyRows(store)).toEqual([]);
  });

  it('a row of another vault key refuses the whole open before anything is moved (a restore with other words changes nothing)', async () => {
    const bk = randomBytes(rng, 32);
    const { store } = await oldStore(bk);
    const rows = new Map(store.m);
    await expect(new Vault(store, [], randomBytes(rng, 32), rng, 'recoverable').load()).rejects.toThrow();
    expect(store.m).toEqual(rows);
  });
});

function setting() {
  const sim = new SimPool(w, h);
  const relayer = createRelayer({
    endpoints: ['https://rpc-a.example'], transport: sim.transport(SUBMITTER), view: async () => sim.view(),
    verifyProof: (s) => w.vjs_verify(s.proof, s.statement, sim.deployment, SUBMITTER, PROFILE_V61),
    rng, epochSlots: 750n, store: new MemoryStore(), sleep: async () => {}, relayerKey: new PublicKey(SUBMITTER), log: () => {},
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
    const a = new PublicKey(randomBytes(rng, 32));
    return { address: a.toBase58(), sendDeposit: async (door: bigint, x: Uint8Array) => sim.deposit(a.toBytes(), door, x) };
  };
  const mature = () => { sim.endEpoch(); crowd(sim); sim.endEpoch(); sim.endEpoch(); clock.t = sim.unixTs + 400; };
  return { sim, deps, depositor, mature };
}

/** what a device shows of its balance: the total, the notes, the requests, the exits, the link payments, its addresses */
async function shown(pb: { wallet: StyxWallet }) {
  const of = (t: string) => pb.wallet.vault().all().filter((e) => e.type === t).map((e) => e.id).sort();
  return {
    total: pb.wallet.balance().totalLamports,
    notes: pb.wallet.notes().map((n) => `${n.id}:${n.v}:${n.state}`).sort(),
    requests: of('request'),
    exits: of('exited'),
    links: pb.wallet.claimRefunds().map((c) => `${c.id}:${c.lamports}:${c.link}`).sort(),
    statics: of('static'),
  };
}

describe("an app's records of a balance (PrivateBalance.records)", () => {
  it('are sealed under the local key under easy:app:<name>, another signature cannot read them, and they go with the balance at a restore', async () => {
    const S = setting();
    const storage = new MemoryStore();
    const pb = await openPrivateBalance({ deps: S.deps, storage, localKey: KEY, retryMs: [] });
    const text = 'A'.repeat(64);
    await pb.records.put('static-address', utf8(text));
    expect(await pb.records.keys()).toEqual(['static-address']);
    expect(new TextDecoder().decode((await pb.records.get('static-address'))!)).toBe(text);
    expect(Buffer.from(storage.m.get('easy:app:static-address')!).toString('latin1')).not.toContain('A'.repeat(16));
    await expect(sealedStorage(storage, KEY_PAYER).get('easy:app:static-address')).rejects.toThrow();
    // the balance made here holds its static address only: a restore replaces it, rows and records
    await pb.wallet.staticAddress();
    expect(pb.canRestore()).toBe(true);
    const other = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), localKey: KEY_PAYER, retryMs: [] });
    const words = await other.words();
    other.close();
    await pb.restore(words);
    expect(await pb.records.keys()).toEqual([]);
    expect([...storage.m.keys()].filter((k) => k.startsWith('easy:app:') || k.startsWith('v2h:'))).toEqual([]);
    pb.close();
    const again = await openPrivateBalance({ deps: S.deps, storage, localKey: KEY, retryMs: [] });
    expect(await again.words()).toEqual(words);
    again.close();
  }, 120_000);
});

describe('a full cycle (deposit, payment received, open request, exit, link payment)', () => {
  it('the raw store names nothing; the same balance as 152598c2 kept it opens with the same balance, and a crash in its move changes nothing', async () => {
    const S = setting();
    const windows = new MemoryStore();
    const storage = new MemoryStore();
    const pb = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY, retryMs: [] });
    await pb.sync();
    const from = S.depositor();
    await pb.wallet.deposit(SOL, from);
    S.mature();
    await pb.sync();
    // a payment received on an open-amount request
    const asked = await pb.wallet.createRequest({});
    const payer = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_PAYER, retryMs: [] });
    await payer.sync();
    await payer.wallet.deposit(SOL, S.depositor());
    S.mature();
    await payer.sync();
    await payer.wallet.send(await payer.wallet.prepare(payer.wallet.planPayment({ to: { kind: 'request', text: asked.text }, amountLamports: 370_000_000n })), { waitLandingMs: 30_000 });
    payer.close();
    S.mature();
    await pb.sync();
    // a request still open, an exit to a wallet, a link payment
    const open = await pb.wallet.createRequest({ amountLamports: 123_456_789n });
    const exitTo = new PublicKey(randomBytes(rng, 32)).toBase58();
    await pb.wallet.send(await pb.wallet.prepare(pb.wallet.planPayment({ to: { kind: 'address', address: exitTo }, amountLamports: 250_000_000n }), { confirmExactExit: true }), { waitLandingMs: 30_000 });
    S.mature();
    await pb.sync();
    const sent = await pb.wallet.send(await pb.wallet.prepare(pb.wallet.planPayment({ to: { kind: 'claim', expiresInSlots: 1 }, amountLamports: 150_000_000n })), { waitLandingMs: 30_000 });
    S.sim.endEpoch();
    await pb.sync();
    const staticText = (await pb.wallet.staticAddress()).text;
    const was = await shown(pb);
    expect(was.statics).toHaveLength(1);
    expect(was.requests.length).toBeGreaterThanOrEqual(1);
    expect(was.exits).toHaveLength(1);
    expect(was.links).toHaveLength(1);
    const kept = pb.wallet.vault().all();
    const words = await pb.words();
    pb.close();

    const ns = needles(kept, [from.address, exitTo, asked.text, open.text, sent.claimLink!, staticText, '1000000000', '370000000', '250000000', '150000000', '123456789']);
    // 'wallet:hold-log' (D39, the forced sends' record) exists from the first open since the repair of 2026-11-19
    // (security review L3): a fixed name, letters and one hyphen, no identifier in it
    const allowed = /^(v2h:[0-9a-f]{32}|wallet:[a-z]+(-[a-z]+)?|easy:[a-z:-]+)$/;
    expect(namesNothing(storage.m, ns, allowed)).toEqual([]);

    // the same balance as 152598c2 kept it: its vault rows under their old names, every other row as it is
    const bk = deriveKeys(msFromWords(words)).bk;
    const old = new MemoryStore();
    for (const [k, v] of storage.m) if (!k.startsWith('v2h:')) old.m.set(k, v);
    await new Vault152598c2(old, [], bk, rng, 'recoverable').importEntries(kept);
    expect(legacyRows(old)).toHaveLength(kept.length);
    // the first open on the new code ends after its copies are written, before the old rows go
    const f = flaky(old, { del: (k) => k.startsWith('v2e:') });
    const first = await openPrivateBalance({ deps: S.deps, storage: f.store, windows, localKey: KEY, retryMs: [] });
    f.st.on = false;
    await first.sync();
    expect(await shown(first)).toEqual(was);
    first.close();
    const again = await openPrivateBalance({ deps: S.deps, storage: old, windows, localKey: KEY, retryMs: [] });
    await again.sync();
    expect(await shown(again)).toEqual(was);
    expect(again.wallet.vault().all().filter((e) => e.type === 'note').map((e) => e.data.cm).length).toBe(new Set(again.wallet.vault().all().filter((e) => e.type === 'note').map((e) => e.data.cm)).size);
    again.close();
    expect(legacyRows(old)).toEqual([]);
    expect(namesNothing(old.m, ns, allowed)).toEqual([]);
  }, 900_000);

  it('a restore with other words on a store of 152598c2 is refused and changes nothing; the right words open it and move its rows', async () => {
    const S = setting();
    const windows = new MemoryStore();
    const made = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY, retryMs: [] });
    await made.wallet.createRequest({});
    const kept = made.wallet.vault().all();
    const ids = kept.map((e) => e.id);
    expect(kept.some((e) => e.type === 'request')).toBe(true);
    const words = await made.words();
    const other = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_PAYER, retryMs: [] });
    const otherWords = await other.words();
    made.close();
    other.close();
    // a device of 152598c2 whose master secret is sealed under another signature (KEY), with the entries of these words
    const storage = new MemoryStore();
    await sealedStorage(storage, KEY).put('wallet:ms', msFromWords(words));
    await sealedStorage(storage, KEY).put('wallet:mode', utf8('recoverable'));
    await new Vault152598c2(storage, [], deriveKeys(msFromWords(words)).bk, rng, 'recoverable').importEntries(kept);
    expect(legacyRows(storage)).toHaveLength(ids.length);
    const rows = new Map(storage.m);
    await expect(restorePrivateBalance({ deps: S.deps, storage, windows, localKey: KEY_PAYER, words: otherWords, retryMs: [] })).rejects.toBeInstanceOf(RestoreMismatchError);
    expect(storage.m).toEqual(rows);
    const back = await restorePrivateBalance({ deps: S.deps, storage, windows, localKey: KEY_PAYER, words, retryMs: [] });
    expect(back.wallet.vault().all().map((e) => e.id)).toEqual(expect.arrayContaining(ids));
    back.close();
    expect(legacyRows(storage)).toEqual([]);
  }, 120_000);

  it('a restore that replaces an empty balance also wipes a 152598c2 row its move could not delete (verify 2026-10-19, mutant V08)', async () => {
    const S = setting();
    const windows = new MemoryStore();
    const made = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY, retryMs: [] });
    await made.wallet.staticAddress();
    const kept = made.wallet.vault().all();
    const words = await made.words();
    made.close();
    const other = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_PAYER, retryMs: [] });
    const otherWords = await other.words();
    other.close();
    // the device as 152598c2 left it: the master secret sealed under KEY, the static entry under its old row name
    const inner = new MemoryStore();
    await sealedStorage(inner, KEY).put('wallet:ms', msFromWords(words));
    await sealedStorage(inner, KEY).put('wallet:mode', utf8('recoverable'));
    await new Vault152598c2(inner, [], deriveKeys(msFromWords(words)).bk, rng, 'recoverable').importEntries(kept);
    // the move at open cannot delete the old row (a tab closed between the two writes)
    const f = flaky(inner, { del: (k) => k.startsWith('v2e:') });
    const pb = await openPrivateBalance({ deps: S.deps, storage: f.store, windows, localKey: KEY, retryMs: [] });
    f.st.on = false;
    expect(legacyRows(inner)).toHaveLength(kept.length);
    expect(pb.canRestore()).toBe(true);
    await pb.restore(otherWords);
    pb.close();
    expect(legacyRows(inner)).toEqual([]);
    const again = await openPrivateBalance({ deps: S.deps, storage: inner, windows, localKey: KEY, retryMs: [] });
    expect(await again.words()).toEqual(otherWords);
    again.close();
  }, 120_000);
});
