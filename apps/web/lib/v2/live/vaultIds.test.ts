/**
 * hardening 2026-10-19, lane vaultids (plan review B1): the white paper (2.6) says a device thief "needs your browser
 * storage and your wallet". A full cycle of /app on a plug-and-play balance (a deposit, a payment received, an open
 * request, an exit, a link payment, the Styx address and its short link, request and claim short links, a scheduled
 * send, the guard decisions), then the raw store: no key and no clear value may name a deposit's X, a cm, an nf_1, a
 * key, the Styx address, a recipient or an amount. Then the same balance as 152598c2 kept it (the vault's rows under
 * `v2e:<id>`, the screens' records in clear under `v2:<name>`) opens on the new code with the same balance, notes,
 * requests, exits, link payments, address, scheduled send and guard decisions, through a crash in the middle of its
 * move. Real proofs throughout (pool-core test/simpool.ts).
 */
import { describe, expect, it } from 'vitest';

// The hold on money just added (finding F12, founder D39 to D49) runs here as shipped. Since D64 (founder 2026-11-28)
// only the user's own money is forced: the payment received comes from another balance as a MOVE (ownRequest), forced
// (prepare's forceHeld, the sentence a user confirms); the exit and the link payment leave once the money is past its
// hold (`through`: 50 other wallets and 7 days), as a payment to someone else must. Until part 6 all three were forced.
// The stopgap that pinned the hold open (hold part 1, a mock of three constants at this place) is gone.
import { PublicKey } from '@solana/web3.js';
import { createProverClient, inlineBackend } from '../../../../../packages/pool-core/src/prover/client';
import { createRelayer } from '../../../../../packages/pool-core/src/relayer/index';
import { handleMirror, handleRelay, handleStatus } from '../../../../../packages/pool-core/src/server/handlers';
import { claimSigOk } from '../../../../../packages/pool-core/src/relayer/claimSig';
import { httpMirror, httpRelayer, type FetchLike } from '../../../../../packages/pool-core/src/transport/http';
import { MemoryStore, type KeyValueStore, type VaultEntry } from '../../../../../packages/pool-core/src/vault';
import { platformCsprng, randomBytes } from '../../../../../packages/pool-core/src/rng';
import { DEFAULT_POOL_PARAMS, HOLD_FORCE_ACK, PROFILE_V61 } from '../../../../../packages/pool-core/src/constants';
import { deriveKeys, msFromWords } from '../../../../../packages/pool-core/src/keys';
import { toHex } from '../../../../../packages/pool-core/src/felt';
import { linkIdHex } from '../../../../../packages/pool-core/src/shortLink';
import type { ShortLinkClient } from '../../../../../packages/pool-core/src/transport/shortLink';
import { localKeyFromSignature, openPrivateBalance, sealedStorage, type PrivateBalance } from '../../../../../packages/pool-core/src/easy';
import { Vault as Vault152598c2 } from '../../../../../packages/pool-core/test/legacy/vault-152598c2';
import { h, w } from '../../../../../packages/pool-core/test/fixture';
import { SimPool } from '../../../../../packages/pool-core/test/simpool';
import { liveWallet, type LiveWallet, type SavedSchedule } from '@/lib/v2/live/adapter';
import { chosenMedium } from '@/lib/v2/live/backupMedia';
import type { RawStore } from '@/lib/v2/live/idbStore';

const SUBMITTER = new PublicKey(new Uint8Array(32).fill(31)).toBytes();
const SOL = 1_000_000_000n;
const KEY = localKeyFromSignature(new Uint8Array(64).fill(9), 'WalletK');
const KEY_PAYER = localKeyFromSignature(new Uint8Array(64).fill(10), 'WalletL');
const RECORDS = ['static-address', 'short-address-until', 'short-links-quiet', 'short-links-made', 'scheduled-send', 'flow-record'];
const rng = platformCsprng;

function rawStore(m = new Map<string, unknown>()): RawStore & { m: Map<string, unknown> } {
  return {
    m,
    getAny: async (k) => m.get(k),
    putAny: async (k, v) => void m.set(k, v),
    get: async (k) => (m.get(k) instanceof Uint8Array ? (m.get(k) as Uint8Array) : undefined),
    put: async (k, v) => void m.set(k, v.slice()),
    delete: async (k) => void m.delete(k),
    keys: async () => [...m.keys()],
  };
}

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
    prover: createProverClient(inlineBackend(w)), chain: { ...sim.chain(), params: async () => DEFAULT_POOL_PARAMS },
    pool: { config: sim.config, deployment: sim.deployment }, now: () => clock.t,
  };
  const depositor = () => {
    const a = new PublicKey(randomBytes(rng, 32));
    return { address: a.toBase58(), sendDeposit: async (door: bigint, x: Uint8Array) => sim.deposit(a.toBytes(), door, x) };
  };
  const crowd = () => {
    for (let i = 0; i < 25; i++) sim.deposit(randomBytes(rng, 32), 500_000_000n, randomBytes(rng, 32).map((b, k) => (k % 8 === 7 ? b & 0x3f : b)));
  };
  const mature = () => { sim.endEpoch(); crowd(); sim.endEpoch(); sim.endEpoch(); clock.t = sim.unixTs + 400; };
  // D64: past the hold of everything deposited so far, for any draw: 75 other wallets able to pay and 7 days
  const through = () => { crowd(); crowd(); sim.unixTs += 7 * 86_400; mature(); };
  return { sim, deps, depositor, mature, through };
}

/** D39: what forces a payment the hold holds (the money was added a moment ago); a payment that is not held ignores it */
const FORCE_REASON = 'vaultIds test: sent now, forced';
const forced = (plan: { id: string }) => ({ ack: HOLD_FORCE_ACK, planId: plan.id, reason: FORCE_REASON });

/** short links in memory: the ids put */
function links() {
  const puts: string[] = [];
  const url = (s: Uint8Array) => `https://styx.test/r#${linkIdHex(s)}`;
  const client: ShortLinkClient = {
    url,
    share: async (x) => (await client.put(x)).url,
    put: async (x) => {
      puts.push(linkIdHex(x.secrets.s));
      return { url: url(x.secrets.s), outcome: 'stored' };
    },
    open: async () => ({ error: 'gone' }),
    remove: async () => 'deleted',
  };
  return { client, puts };
}

/** /app around the plug-and-play balance of `raw` under KEY (as PayV2Live wires it) */
async function app(S: ReturnType<typeof setting>, raw: RawStore, windows: KeyValueStore, client: ShortLinkClient): Promise<{ pb: PrivateBalance; live: LiveWallet }> {
  const pb = await openPrivateBalance({ deps: S.deps, storage: raw, windows, localKey: KEY, retryMs: [] });
  const live = await liveWallet({ core: pb.wallet, chainParams: DEFAULT_POOL_PARAMS, medium: chosenMedium(raw), store: raw, plug: pb, links: client });
  return { pb, live };
}

/** what /app shows of the balance, and the screens' own records */
async function shown(x: { pb: PrivateBalance; live: LiveWallet }) {
  const of = (t: string) => x.pb.wallet.vault().all().filter((e) => e.type === t).map((e) => e.id).sort();
  const v = x.live.view();
  return {
    total: x.pb.wallet.balance().totalLamports,
    notes: x.pb.wallet.notes().map((n) => `${n.id}:${n.v}:${n.state}`).sort(),
    requests: of('request'),
    exits: of('exited'),
    links: x.pb.wallet.claimRefunds().map((c) => `${c.id}:${c.lamports}:${c.link}`).sort(),
    address: v.address!(),
    schedule: await v.scheduleStore.load(),
    decisions: (await v.flowRecord()).map((d) => `${d.planId}:${d.phase}:${d.verdict}:${d.at}`),
  };
}

/** every raw key and value: no key outside the allowed names, no needle in a key or a value (as text and as hex) */
function namesNothing(m: Map<string, unknown>, ns: string[]): string[] {
  // 'wallet:hold-log' (D39, the forced sends' record) is a fixed name: letters and a hyphen, no identifier in it
  const allowed = /^(v2h:[0-9a-f]{32}|wallet:[a-z]+(-[a-z]+)?|easy:[a-z:-]+)$/;
  const found: string[] = [];
  for (const [k, v] of m) {
    if (!allowed.test(k)) found.push(`key ${k.slice(0, 40)}`);
    if (!(v instanceof Uint8Array)) found.push(`value of ${k} not sealed`);
    const raw = v instanceof Uint8Array ? v : new TextEncoder().encode(JSON.stringify(v));
    const text = Buffer.from(raw).toString('latin1');
    const hex = toHex(raw);
    for (const n of ns) {
      if (k.toLowerCase().includes(n.toLowerCase())) found.push(`key ${k.slice(0, 40)} names ${n.slice(0, 24)}`);
      if (text.includes(n) || (/^[0-9a-f]{16,}$/i.test(n) && hex.includes(n.toLowerCase()))) found.push(`value of ${k.slice(0, 40)} holds ${n.slice(0, 24)}`);
    }
  }
  return found;
}

function needles(es: VaultEntry[], extra: string[]): string[] {
  const out = new Set<string>(extra);
  const add = (s: string) => {
    for (const p of s.split(/[:,"{}\s=]/)) if (p.length >= 16 || /^\d{8,}$/.test(p)) out.add(p);
  };
  for (const e of es) {
    add(e.id);
    add(e.value);
    for (const v of Object.values(e.data)) add(v);
  }
  return [...out];
}

describe('a dump of the browser storage without the wallet names nothing (B1)', () => {
  it('a full cycle of /app leaves no identifier, address, recipient or amount in a key or a clear value; the same balance as 152598c2 kept it opens the same through a crash in its move', async () => {
    const S = setting();
    const windows = new MemoryStore();
    const raw = rawStore();
    const L = links();
    const A = await app(S, raw, windows, L.client);
    const v = A.live.view();
    await A.live.sync();
    const from = S.depositor();
    await v.deposit(SOL, from);
    S.mature();
    await A.live.sync();
    // a payment received on an open-amount request, by another balance
    const asked = await v.createRequest({});
    const payer = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_PAYER, retryMs: [] });
    await payer.sync();
    await payer.wallet.deposit(SOL, S.depositor());
    S.mature();
    await payer.sync();
    // the payer is another balance of the same user, moving money in (ownRequest): held as money just added, and
    // forced, the one kind of payment to a request that D64 lets the user force
    const pay = payer.wallet.planPayment({ to: { kind: 'request', text: asked.text }, amountLamports: 370_000_000n, ownRequest: true });
    expect(pay.guard.verdict).toBe('hold');
    expect(pay.guard.hold).toMatchObject({ state: 'held', afterRequest: false });
    const paySent = await payer.wallet.prepare(pay, { forceHeld: forced(pay) });
    expect(paySent.plan.guard.forced).toBe(true);
    await payer.wallet.send(paySent, { waitLandingMs: 30_000 });
    payer.close();
    S.through();
    await A.live.sync();
    // an open request and its short link; an exit; a link payment and its short link; the address's short link
    const open = await v.createRequest({ amountLamports: 123_456_789n });
    await v.shortLink!('request', open.text);
    const exitTo = new PublicKey(randomBytes(rng, 32)).toBase58();
    // a payment to someone else's address from money past its hold: it leaves at once (D64: never forced)
    const exit = v.planPayment({ to: { kind: 'address', address: exitTo }, amountLamports: 250_000_000n });
    expect(exit.guard.verdict).toBe('send');
    expect(exit.guard.hold?.state).toBe('ready');
    const exitSent = await v.prepare(exit, { confirmExactExit: true });
    await v.send(exitSent);
    S.mature();
    await A.live.sync();
    const link = v.planPayment({ to: { kind: 'claim', expiresInSlots: 1 }, amountLamports: 150_000_000n });
    // the third payment: past its hold too, it leaves at once (correctness review R2: asserted either way)
    expect(link.guard.verdict).toBe('send');
    expect(link.guard.hold?.state).toBe('ready');
    const linkSent = await v.prepare(link);
    const sent = await v.send(linkSent);
    await v.shortLink!('claim', sent.claimLink!);
    await v.shortLink!('address', v.address!(), { make: true });
    S.sim.endEpoch();
    await A.live.sync();
    // a scheduled send waiting for its maturity
    const recipient = new PublicKey(randomBytes(rng, 32)).toBase58();
    const saved: SavedSchedule = { to: { kind: 'address', address: recipient }, amountLamports: '444555666' };
    await v.scheduleStore.save(saved);
    const was = await shown(A);
    expect(was.exits).toHaveLength(1);
    expect(was.links).toHaveLength(1);
    expect(was.decisions.length).toBeGreaterThanOrEqual(2);
    expect(L.puts).toHaveLength(3);
    const kept = A.pb.wallet.vault().all();
    const words = await A.pb.words();
    A.pb.close();

    const decisions = await v.flowRecord();
    const ns = needles(kept, [
      from.address, exitTo, recipient, asked.text, open.text, sent.claimLink!, was.address, ...L.puts,
      ...decisions.map((d) => d.planId), '1000000000', '370000000', '250000000', '150000000', '123456789', '444555666',
      // D39: the forced sends' record (pool-core 'wallet:hold-log': plan id, time, reason) is kept on the device, sealed
      exit.id, link.id, FORCE_REASON,
    ]);
    expect(namesNothing(raw.m, ns)).toEqual([]);
    // the forced sends were recorded, and the row is sealed (namesNothing above read it as bytes that name nothing)
    expect(raw.m.get('wallet:hold-log')).toBeInstanceOf(Uint8Array);
    // the rows with a readable name, exactly (the correctness review's ask: a list, not only a pattern). A new row
    // here is a decision: its name is visible to whoever holds the device, whatever seals its value
    expect([...raw.m.keys()].filter((k) => !/^v2h:[0-9a-f]{32}$/.test(k)).sort()).toEqual([
      'easy:app:flow-record', 'easy:app:scheduled-send', 'easy:app:short-address-until', 'easy:app:short-links-made', 'easy:app:short-links-quiet',
      'easy:app:static-address', 'wallet:depctr', 'wallet:hold-log', 'wallet:mode', 'wallet:ms', 'wallet:reqseen',
    ]);
    // security review L3: the hold's two rows have one length each whatever they hold (sealed: the padding is inside)
    const sizes = (k: string) => (raw.m.get(k) as Uint8Array).length;
    expect(sizes('wallet:hold-log')).toBeGreaterThan(65_536);
    expect(sizes('wallet:reqseen')).toBeGreaterThan(32_768);

    // the same balance as 152598c2 kept it: the vault's rows under their old names, the screens' records in clear
    const old = rawStore();
    const sealed = sealedStorage(raw, KEY);
    for (const [k, val] of raw.m) {
      if (k.startsWith('v2h:')) continue;
      if (k.startsWith('easy:app:')) old.m.set(`v2:${k.slice('easy:app:'.length)}`, JSON.parse(new TextDecoder().decode((await sealed.get(k))!)));
      else old.m.set(k, val);
    }
    await new Vault152598c2(old, [], deriveKeys(msFromWords(words)).bk, rng, 'recoverable').importEntries(kept);
    expect(RECORDS.every((n) => old.m.has(`v2:${n}`))).toBe(true);
    expect([...old.m.keys()].filter((k) => k.startsWith('v2e:'))).toHaveLength(kept.length);
    // the first open on the new code ends after its copies are written, before any old row goes
    let crashed = true;
    const crashy: RawStore = {
      ...old,
      delete: async (k) => {
        if (crashed && (k.startsWith('v2e:') || k.startsWith('v2:'))) throw new Error('the tab closed');
        return old.delete(k);
      },
    };
    const first = await app(S, crashy, windows, L.client);
    crashed = false;
    await first.live.sync();
    expect(await shown(first)).toEqual(was);
    first.pb.close();
    const again = await app(S, old, windows, L.client);
    await again.live.sync();
    expect(await shown(again)).toEqual(was);
    const notes = again.pb.wallet.vault().all().filter((e) => e.type === 'note').map((e) => e.data.cm);
    expect(notes.length).toBe(new Set(notes).size);
    // the links this device made are known after the move: nothing put again for the address
    expect(await again.live.view().shortLink!('address', was.address)).not.toBeNull();
    expect(L.puts).toHaveLength(3);
    again.pb.close();
    expect([...old.m.keys()].filter((k) => k.startsWith('v2e:') || k.startsWith('v2:'))).toEqual([]);
    expect(namesNothing(old.m, ns)).toEqual([]);
  }, 900_000);
});

