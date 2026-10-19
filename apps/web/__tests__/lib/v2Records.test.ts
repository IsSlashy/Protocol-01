/**
 * hardening 2026-10-19, lane vaultids (plan review B1): the screens' own records of a plug-and-play balance (its Styx
 * address, a scheduled send's recipient and amount, the guard decisions, the short links' ids, record and quiet times)
 * were kept in clear in the balance's IndexedDB store under `v2:<name>`. They are now sealed under the local key like the
 * master secret (pool-core PrivateBalance.records, `easy:app:<name>`), so a dump of the browser's storage without the
 * wallet names nothing; a store of 152598c2 is moved at open, each record written sealed before its clear row goes.
 */
import { describe, expect, it } from 'vitest';
import { sealedStorage } from '../../../../packages/pool-core/src/easy';
import { localKeyFromSignature } from '../../../../packages/pool-core/src/localKey';
import { linkIdHex, shortLinkPayload, shortLinkSecrets, shortLinkWalletKey, type ShortLinkKind } from '../../../../packages/pool-core/src/shortLink';
import type { ShortLinkClient } from '../../../../packages/pool-core/src/transport/shortLink';
import type { KeyValueStore } from '../../../../packages/pool-core/src/vault';
import { liveWallet, type SavedSchedule } from '@/lib/v2/live/adapter';
import type { RawStore } from '@/lib/v2/live/idbStore';

const ORIGIN = 'https://styx.test';
const ADDRESS = 'A'.repeat(1_253);
const REQUEST = `styx-req:${'R'.repeat(300)}`;
const CLAIM = `styx-claim:${'C'.repeat(364)}`;
const RECIPIENT = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const WALLET = shortLinkWalletKey(new Uint8Array(32).fill(4));
const KEY = localKeyFromSignature(new Uint8Array(64).fill(3), 'WalletR');
const NAMES = ['static-address', 'short-address-until', 'short-links-quiet', 'short-links-made', 'scheduled-send', 'flow-record'];
const MIN = 60_000;
const T0 = 1_800_000_000_000;

function rawStore(): RawStore & { m: Map<string, unknown> } {
  const m = new Map<string, unknown>();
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

/** a plug-and-play balance's records as pool-core keeps them: `easy:app:<name>`, sealed under the local key */
function recordsOf(raw: RawStore, o: { failPuts?: () => boolean } = {}): KeyValueStore {
  const s = sealedStorage(raw, KEY);
  const P = 'easy:app:';
  return {
    get: (k) => s.get(P + k),
    put: async (k, v) => {
      if (o.failPuts?.()) throw new Error('quota');
      return s.put(P + k, v);
    },
    delete: (k) => s.delete(P + k),
    keys: async () => (await s.keys()).filter((k) => k.startsWith(P)).map((k) => k.slice(P.length)),
  };
}

const idOf = (k: ShortLinkKind, t: string) => linkIdHex(shortLinkSecrets(WALLET, shortLinkPayload(k, t)).s);

/** short links in memory: what was put and removed, by id */
function links() {
  const puts: string[] = [];
  const removes: string[] = [];
  const url = (s: Uint8Array) => `${ORIGIN}/r#${linkIdHex(s)}`;
  const client: ShortLinkClient = {
    url,
    share: async (x) => (await client.put(x)).url,
    put: async (x) => {
      puts.push(linkIdHex(x.secrets.s));
      return { url: url(x.secrets.s), outcome: 'stored' };
    },
    open: async () => ({ error: 'gone' }),
    remove: async (s) => {
      removes.push(linkIdHex(s.s));
      return 'deleted';
    },
  };
  return { client, puts, removes };
}

type Done = { kind: 'request' | 'claim'; text: string };

/**
 * One page of /app around a plug-and-play balance. `records`: the balance's sealed records (absent: the balance as
 * 152598c2 handed it, which wrote every record in clear). `makes`: whether the core may make the address (a page that
 * must read it from the store gets a core that throws).
 */
async function page(raw: RawStore, o: { now: number; records?: KeyValueStore | null; done?: Done[]; makes?: boolean; L?: ReturnType<typeof links> }) {
  const listeners = new Set<(e: { kind: string }) => void>();
  const core = {
    on: (l: (e: { kind: string }) => void) => (listeners.add(l), () => listeners.delete(l)),
    staticAddress: async () => {
      if (o.makes === false) throw new Error('the address must come from the store');
      return { d: 1, text: ADDRESS };
    },
    shortLinkSecrets: (k: ShortLinkKind, t: string, c = 0) => shortLinkSecrets(WALLET, shortLinkPayload(k, t), c),
    shortLinksDone: () => o.done ?? [],
    syncVerified: () => true,
  };
  const pb = { wallet: core, sync: async () => {}, syncState: () => ({ phase: 'idle' }), on: () => () => {}, ...(o.records ? { records: o.records } : {}) };
  const L = o.L ?? links();
  const live = await liveWallet({ core: core as never, chainParams: null, medium: {} as never, store: raw, plug: pb as never, links: L.client, now: () => o.now });
  await new Promise((r) => setTimeout(r, 0));
  const guard = (planId: string) => {
    for (const l of listeners) l({ kind: 'guardDecision', planId, phase: 'plan', payment: 'exit', verdict: 'discreet', crowd: 7, threshold: 20, waitSeconds: 120, reasons: [{ code: 'recurrence', blocking: false, detail: `paid ${RECIPIENT} 777000000 lamports before` }], at: 1_700_000_123 } as never);
  };
  return { live, L, guard };
}

const SAVED: SavedSchedule = { to: { kind: 'address', address: RECIPIENT }, amountLamports: '777000000' };

/** every raw key and value of the store: none names the address, a request, a claim, a link id, the recipient or the amount */
function named(m: Map<string, unknown>): string[] {
  const ns = [ADDRESS.slice(0, 64), REQUEST.slice(-64), CLAIM.slice(-64), RECIPIENT, '777000000', 'plan-1', 'recurrence', idOf('request', REQUEST), idOf('claim', CLAIM), idOf('address', ADDRESS)];
  const out: string[] = [];
  for (const [k, v] of m) {
    const text = v instanceof Uint8Array ? Buffer.from(v).toString('latin1') + Buffer.from(v).toString('hex') : JSON.stringify(v);
    for (const n of ns) if (k.includes(n) || text.includes(n)) out.push(`${k}: ${n.slice(0, 16)}`);
    if (!(v instanceof Uint8Array)) out.push(`${k}: not sealed`);
  }
  return out;
}

/** a store as 152598c2 left it, written by the adapter itself with no sealed records: every record in clear */
async function oldStore() {
  const raw = rawStore();
  const L = links();
  const a = await page(raw, { now: T0, L });
  await a.live.view().shortLink!('request', REQUEST);
  await a.live.view().shortLink!('claim', CLAIM);
  a.guard('plan-1');
  await a.live.view().scheduleStore.save(SAVED);
  const flow = await a.live.view().flowRecord();
  const b = await page(raw, { now: T0, L });
  const addr = await b.live.view().shortLink!('address', ADDRESS, { make: true });
  expect(NAMES.every((n) => raw.m.has(`v2:${n}`))).toBe(true);
  return { raw, L, flow, addr };
}

describe('the screens keep their records sealed under the local key (B1)', () => {
  it('after requests, a link, the address link, a guard decision, a scheduled send and a cleanup, the raw store names nothing; the next page reads them all back', async () => {
    const raw = rawStore();
    const records = recordsOf(raw);
    const L = links();
    const a = await page(raw, { now: T0, records, L });
    expect(a.live.view().address!()).toBe(ADDRESS);
    await a.live.view().shortLink!('request', REQUEST);
    await a.live.view().shortLink!('claim', CLAIM);
    a.guard('plan-1');
    await a.live.view().scheduleStore.save(SAVED);
    const flow = await a.live.view().flowRecord();
    expect(flow).toHaveLength(1);
    // sealed as written, not only from the next open's move on
    expect([...raw.m.keys()].every((k) => /^easy:app:[a-z-]+$/.test(k))).toBe(true);
    expect(named(raw.m)).toEqual([]);
    // the address link, made by the user on another page
    const b = await page(raw, { now: T0, records, L });
    const addr = await b.live.view().shortLink!('address', ADDRESS, { make: true });
    expect(addr).not.toBeNull();
    expect(named(raw.m)).toEqual([]);
    // 40 minutes later (past the quiet time of the address put), a third page deletes the paid request's link
    const c = await page(raw, { now: T0 + 40 * MIN, records, L, done: [{ kind: 'request', text: REQUEST }], makes: false });
    expect(await c.live.cleanShortLinks()).toBe(1);
    expect(L.removes).toEqual([idOf('request', REQUEST)]);
    expect([...raw.m.keys()].every((k) => /^easy:app:[a-z-]+$/.test(k))).toBe(true);
    expect(named(raw.m)).toEqual([]);
    // read back sealed: the address with no core call, the schedule, the decisions, the address link with no put
    expect(c.live.view().address!()).toBe(ADDRESS);
    expect(await c.live.view().scheduleStore.load()).toEqual(SAVED);
    expect(await c.live.view().flowRecord()).toEqual(flow);
    const puts = L.puts.length;
    expect(await c.live.view().shortLink!('address', ADDRESS)).toBe(addr);
    expect(L.puts).toHaveLength(puts);
    // the claim's link is still known (deleted once claimed); the cleared schedule goes
    const d = await page(raw, { now: T0 + 40 * MIN, records, L, done: [{ kind: 'claim', text: CLAIM }], makes: false });
    expect(await d.live.cleanShortLinks()).toBe(1);
    await d.live.view().scheduleStore.clear();
    expect(await d.live.view().scheduleStore.load()).toBeNull();
  });

  it('a store of 152598c2 (every record in clear) is moved at open: read the same, then no clear row is left', async () => {
    const { raw, L, flow, addr } = await oldStore();
    // 10 minutes after the address put: the quiet time holds, the address is read from the store, no clear row is left
    const n = await page(raw, { now: T0 + 10 * MIN, records: recordsOf(raw), L, done: [{ kind: 'request', text: REQUEST }], makes: false });
    expect(n.live.view().address!()).toBe(ADDRESS);
    expect([...raw.m.keys()].filter((k) => k.startsWith('v2:'))).toEqual([]);
    expect(named(raw.m)).toEqual([]);
    expect(await n.live.view().scheduleStore.load()).toEqual(SAVED);
    expect(await n.live.view().flowRecord()).toEqual(flow);
    expect(await n.live.cleanShortLinks()).toBe(0);
    const puts = L.puts.length;
    expect(await n.live.view().shortLink!('address', ADDRESS)).toBe(addr);
    expect(L.puts).toHaveLength(puts);
    // past the quiet time: the links this device made before the move are deleted once done
    const later = await page(raw, { now: T0 + 31 * MIN, records: recordsOf(raw), L, done: [{ kind: 'request', text: REQUEST }, { kind: 'claim', text: CLAIM }], makes: false });
    expect(await later.live.cleanShortLinks()).toBe(2);
    expect(L.removes.sort()).toEqual([idOf('request', REQUEST), idOf('claim', CLAIM)].sort());
  });

  it('a crash between the sealed write and the clear delete, or a tab still on 152598c2 writing again: one value each, the made ids joined, the latest quiet times', async () => {
    const raw = rawStore();
    const L = links();
    const records = recordsOf(raw);
    const a = await page(raw, { now: T0, records, L });
    await a.live.view().shortLink!('request', REQUEST);
    await a.live.view().scheduleStore.save(SAVED);
    // a tab still on 152598c2 (no sealed records) makes a claim link and the address link: in clear
    const old = await page(raw, { now: T0, L });
    await old.live.view().shortLink!('claim', CLAIM);
    await old.live.view().shortLink!('address', ADDRESS, { make: true });
    expect(raw.m.has('v2:short-links-made')).toBe(true);
    // and a crash left a clear copy of a record already sealed
    raw.m.set('v2:scheduled-send', JSON.stringify(SAVED));
    const n = await page(raw, { now: T0 + 10 * MIN, records, L, done: [{ kind: 'request', text: REQUEST }, { kind: 'claim', text: CLAIM }], makes: false });
    expect([...raw.m.keys()].filter((k) => k.startsWith('v2:'))).toEqual([]);
    expect(await n.live.view().scheduleStore.load()).toEqual(SAVED);
    // the old tab's address put keeps the deletes away for 30 minutes, then both links go
    expect(await n.live.cleanShortLinks()).toBe(0);
    const later = await page(raw, { now: T0 + 31 * MIN, records, L, done: [{ kind: 'request', text: REQUEST }, { kind: 'claim', text: CLAIM }], makes: false });
    expect(await later.live.cleanShortLinks()).toBe(2);
    expect(named(raw.m)).toEqual([]);
  });

  it('a sealed write that fails keeps the clear row (never deleted before its copy) and the page still reads it; the next open moves it', async () => {
    const { raw, L, flow } = await oldStore();
    let failing = true;
    const records = recordsOf(raw, { failPuts: () => failing });
    const n = await page(raw, { now: T0 + 40 * MIN, records, L, makes: false });
    expect(NAMES.every((k) => raw.m.has(`v2:${k}`))).toBe(true);
    expect(n.live.view().address!()).toBe(ADDRESS);
    expect(await n.live.view().scheduleStore.load()).toEqual(SAVED);
    expect(await n.live.view().flowRecord()).toEqual(flow);
    failing = false;
    const m = await page(raw, { now: T0 + 40 * MIN, records, L, makes: false });
    expect([...raw.m.keys()].filter((k) => k.startsWith('v2:'))).toEqual([]);
    expect(m.live.view().address!()).toBe(ADDRESS);
    expect(await m.live.view().scheduleStore.load()).toEqual(SAVED);
    expect(await m.live.view().flowRecord()).toEqual(flow);
    expect(named(raw.m)).toEqual([]);
  });

  it('a scheduled send that ends while its clear row could not be moved does not come back', async () => {
    const { raw, L } = await oldStore();
    let failing = true;
    const records = recordsOf(raw, { failPuts: () => failing });
    const n = await page(raw, { now: T0 + 40 * MIN, records, L, makes: false });
    expect(await n.live.view().scheduleStore.load()).toEqual(SAVED);
    await n.live.view().scheduleStore.clear();
    expect(await n.live.view().scheduleStore.load()).toBeNull();
    expect(raw.m.has('v2:scheduled-send')).toBe(false);
    failing = false;
    const m = await page(raw, { now: T0 + 40 * MIN, records, L, makes: false });
    expect(await m.live.view().scheduleStore.load()).toBeNull();
  });

  it('a balance with no sealed records (made the earlier way, no local key) keeps them where they were', async () => {
    const raw = rawStore();
    const a = await page(raw, { now: T0 });
    await a.live.view().scheduleStore.save(SAVED);
    expect(raw.m.get('v2:static-address')).toBe(ADDRESS);
    expect(raw.m.get('v2:scheduled-send')).toBe(JSON.stringify(SAVED));
  });
  it('a record both sealed and in clear after a move that could not finish: the latest quiet times are kept, and the sealed schedule is read, never the stale clear one (verify 2026-10-19, mutants R02 and R03)', async () => {
    const raw = rawStore();
    const records = recordsOf(raw);
    const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
    const SAVED2: SavedSchedule = { ...SAVED, amountLamports: '888000000' };
    await records.put('short-links-quiet', enc('1800000100:1800000900'));
    raw.m.set('v2:short-links-quiet', '1800000500:1800000300');
    await records.put('scheduled-send', enc(JSON.stringify(SAVED2)));
    raw.m.set('v2:scheduled-send', JSON.stringify(SAVED));
    // the stale clear schedule cannot be deleted at this open (a tab closed between the two writes)
    const del = raw.delete;
    let failing = true;
    raw.delete = async (k) => {
      if (failing && k === 'v2:scheduled-send') throw new Error('closed');
      return del(k);
    };
    const n = await page(raw, { now: T0, records, makes: false });
    failing = false;
    expect(JSON.parse(new TextDecoder().decode((await records.get('short-links-quiet'))!))).toBe('1800000500:1800000900');
    expect(raw.m.has('v2:short-links-quiet')).toBe(false);
    expect(raw.m.has('v2:scheduled-send')).toBe(true);
    expect(await n.live.view().scheduleStore.load()).toEqual(SAVED2);
  });
});
