/**
 * Short links in the app (founder 2026-10-16: "the share link to receive is far too long"): the wallet layer makes
 * https://<site>/r#<secret> for a request, a Styx address or a claim link, put sealed like a submission; every link
 * has one lifetime; the Styx address's link is put again once a year or so; a request's or a claim's is deleted once
 * done (paid; claimed or taken back), once per open; a short link is read only through a sealed read route, under Tor
 * through the .onion; nothing of it ever goes over the plain read proxy.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.unmock('@solana/web3.js');
import { createGateway, keyConfigPin, type Gateway } from '../../../../packages/pool-core/src/ohttp/index';
import { handleOhttp, handleOhttpRead } from '../../../../packages/pool-core/src/server/handlers';
import { createLinkStore } from '../../../../packages/pool-core/src/server/links';
import { createReadGuard } from '../../../../packages/pool-core/src/server/read';
import { MemoryStore } from '../../../../packages/pool-core/src/vault';
import { encodeLinkPut, linkIdHex, readShortLink, sealShortLink, shortLinkPayload, shortLinkSecrets, shortLinkWalletKey, SHORT_LINK_TTL_SECONDS, type ShortLinkKind } from '../../../../packages/pool-core/src/shortLink';
import { platformCsprng } from '../../../../packages/pool-core/src/rng';
import { sealedLinkPoster, shortLinkClient } from '../../../../packages/pool-core/src/transport/shortLink';
import type { FetchLike } from '../../../../packages/pool-core/src/transport/http';
import type { Relayer } from '../../../../packages/pool-core/src/relayer/index';
import { liveWallet, SHORT_ADDRESS_KEY, SHORT_GEN_MIN_AGE_SECONDS, SHORT_MADE_KEY, SHORT_QUIET_SECONDS } from '@/lib/v2/live/adapter';
import type { RawStore } from '@/lib/v2/live/idbStore';
import { createReadRoute, linksGeneration, noteLinksGeneration, ohttpReadRouteFromEnv } from '@/lib/net/readRoute';
import { ohttpRouteFromEnv } from '@/lib/v2/live/ohttpRoute';

const ORIGIN = 'https://styx.test';
const ONION = 'http://' + 'b'.repeat(56) + '.onion';
const ADDRESS = 'A'.repeat(1_671);
const REQUEST = 'R'.repeat(311);
const WALLET = shortLinkWalletKey(new Uint8Array(32).fill(4));
const rb = (n: number) => Uint8Array.from({ length: n }, () => Math.floor(Math.random() * 256));
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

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

/** a worker (gateway, link store) behind a site relay at `base`: every URL asked and every body is recorded */
async function worker(base = ORIGIN) {
  const gw: Gateway = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
  // `let`: lose() stands for a lost volume (a worker that starts with an empty links directory, a new generation)
  let links = createLinkStore({ store: new MemoryStore() });
  await links.load();
  // every id a short-link read asked for (F10: never the address's in normal operation)
  const gets: string[] = [];
  const counted = () => ({ ...links, get: async (id: string) => (gets.push(id), links.get(id)) });
  const relayer = { submit: async () => rb(64), status: () => ({ state: 'unknown' }) } as unknown as Relayer;
  const seen: { url: string; body: Uint8Array }[] = [];
  let down = false;
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body instanceof Uint8Array ? init.body : new Uint8Array(await new Response(init?.body as BodyInit).arrayBuffer());
    seen.push({ url, body });
    if (down) throw new TypeError('network');
    const r = url === `${base}/api/v2/ohttp` ? await handleOhttp(gw, relayer, new Uint8Array(32), body, links)
      : url === `${base}/api/v2/ohttp-read` ? await handleOhttpRead(gw, { upstream: async () => ({ status: 200, body: '{"jsonrpc":"2.0","id":1,"result":1}' }), guard: createReadGuard(), links: counted() }, body)
        : url === `${base}/api/v2/read` ? { status: 200, body: '{"jsonrpc":"2.0","id":1,"result":null}', contentType: 'application/json' }
          : null;
    if (!r) throw new Error(`unexpected request to ${url}`);
    return new Response(r.body as BodyInit, { status: r.status, headers: { 'content-type': r.contentType } });
  });
  const like: FetchLike = async (url, init) => {
    const r = await fetchFn(url, { method: init?.method, body: init?.body ? (init.body.slice().buffer as ArrayBuffer) : undefined, headers: init?.headers });
    return { ok: r.ok, status: r.status, arrayBuffer: () => r.arrayBuffer(), json: () => r.json() };
  };
  const route = (p: string) => ({ relayUrl: `${base}${p}`, keyConfig: gw.config, pin: keyConfigPin(gw.config), authority: 'styx.test' });
  const posts = () => seen.filter((x) => x.url.endsWith('/api/v2/ohttp')).length;
  const reads = () => seen.filter((x) => x.url.endsWith('/api/v2/ohttp-read')).length;
  const lose = async () => {
    links = createLinkStore({ store: new MemoryStore() });
    await links.load();
  };
  return { gw, fetchFn, like, route, seen, posts, reads, gets, setDown: (d: boolean) => void (down = d), lose, generation: () => links.generation() };
}

/** the adapter around a plug-and-play balance whose core derives the short-link secrets from WALLET */
async function wallet(w: Awaited<ReturnType<typeof worker>>, o: { store?: RawStore; now?: () => number; links?: boolean; done?: { kind: 'request' | 'claim'; text: string }[]; verified?: () => boolean; pageId?: string } = {}) {
  const core = {
    on: () => () => {},
    staticAddress: async () => ({ d: 1, text: ADDRESS }),
    shortLinkSecrets: (k: ShortLinkKind, t: string) => shortLinkSecrets(WALLET, shortLinkPayload(k, t)),
    shortLinksDone: () => o.done ?? [],
    syncVerified: o.verified ?? (() => true),
  };
  const pb = { wallet: core, sync: async () => {}, syncState: () => ({ phase: 'idle' }), on: () => () => {} };
  // as PayV2Live wires it: the acknowledgments note the generation, and the wallet's client reads nothing (F10)
  const links = shortLinkClient({ origin: ORIGIN, post: sealedLinkPoster(w.route('/api/v2/ohttp'), w.like, undefined, { onGeneration: noteLinksGeneration }), read: null });
  const live = await liveWallet({ core: core as never, chainParams: null, medium: {} as never, store: o.store ?? rawStore(), plug: pb as never, links: o.links === false ? undefined : links, now: o.now, generation: linksGeneration, pageId: o.pageId });
  await new Promise((r) => setTimeout(r, 0));
  return live;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('the wallet layer makes the short links', () => {
  it('a request, a claim and the Styx address each get /r#<43 characters>, which opens the long link it stands for', async () => {
    const w = await worker();
    const live = await wallet(w);
    const reader = createReadRoute({ origin: ORIGIN, ohttp: w.route('/api/v2/ohttp-read'), fetchFn: w.fetchFn as unknown as typeof fetch });
    for (const [kind, text] of [['request', REQUEST], ['claim', `styx-claim:${'C'.repeat(364)}`], ['address', ADDRESS]] as [ShortLinkKind, string][]) {
      const url = await live.view().shortLink!(kind, text);
      expect(url).toMatch(/^https:\/\/styx\.test\/r#[A-Za-z0-9_-]{43}$/);
      const opened = await shortLinkClient({ origin: ORIGIN, post: null, read: (s) => reader.link(s) }).open(readShortLink(url!)!);
      expect(opened).toEqual({ payload: shortLinkPayload(kind, text) });
    }
    // the reads went sealed only: never the plain read proxy
    expect(w.seen.some((x) => x.url.endsWith('/api/v2/read'))).toBe(false);
  });

  it('one put per long link and page; the Styx address is put again only in the last month of its year', async () => {
    const w = await worker();
    const store = rawStore();
    let now = 1_800_000_000_000;
    const live = await wallet(w, { store, now: () => now });
    const a = await live.view().shortLink!('address', ADDRESS);
    await live.view().shortLink!('address', ADDRESS);
    await live.view().shortLink!('request', REQUEST);
    await live.view().shortLink!('request', REQUEST);
    expect(w.posts()).toBe(2);
    // a reload: the record says the worker keeps it for a year, so nothing is sent
    const again = await wallet(w, { store, now: () => now });
    expect(await again.view().shortLink!('address', ADDRESS)).toBe(a);
    expect(w.posts()).toBe(2);
    // a year later, fifteen days before the end of its 400 days: renewed (the same link)
    now += (SHORT_LINK_TTL_SECONDS - 15 * 86_400) * 1000;
    const later = await wallet(w, { store, now: () => now });
    expect(await later.view().shortLink!('address', ADDRESS)).toBe(a);
    expect(w.posts()).toBe(3);
  });

  it("the address's record is kept with its link's id: another balance's record is never trusted", async () => {
    const w = await worker();
    const store = rawStore();
    store.m.set(SHORT_ADDRESS_KEY, `${'0'.repeat(32)}:${2_000_000_000}`);
    const live = await wallet(w, { store });
    expect(await live.view().shortLink!('address', ADDRESS)).not.toBeNull();
    expect(w.posts()).toBe(1);
    expect(String(store.m.get(SHORT_ADDRESS_KEY))).toMatch(/^[0-9a-f]{32}:\d+:[0-9a-f]{32}$/);
    expect(String(store.m.get(SHORT_ADDRESS_KEY))).not.toContain(hex(shortLinkSecrets(WALLET, `address=${ADDRESS}`).s));
  });

  it('a failed put gives null (the full link stays the one shown) and the next screen asks again; no client, no short link', async () => {
    const w = await worker();
    const live = await wallet(w);
    w.setDown(true);
    expect(await live.view().shortLink!('request', REQUEST)).toBeNull();
    w.setDown(false);
    expect(await live.view().shortLink!('request', REQUEST)).not.toBeNull();
    expect((await wallet(w, { links: false })).view().shortLink).toBeUndefined();
  });
});

describe('done links are deleted with the owner token, once per open', () => {
  const CLAIM = `styx-claim:${'C'.repeat(364)}`;
  const OTHER = `styx-claim:${'D'.repeat(364)}`;

  it('a paid request and a claimed link this device made are deleted; the address, an open one and one made elsewhere are not', async () => {
    const w = await worker();
    const store = rawStore();
    const done: { kind: 'request' | 'claim'; text: string }[] = [];
    const live = await wallet(w, { store, done });
    const reader = createReadRoute({ origin: ORIGIN, ohttp: w.route('/api/v2/ohttp-read'), fetchFn: w.fetchFn as unknown as typeof fetch });
    const open = (u: string | null) => shortLinkClient({ origin: ORIGIN, post: null, read: (s) => reader.link(s) }).open(readShortLink(u!)!);
    const req = await live.view().shortLink!('request', REQUEST);
    const claim = await live.view().shortLink!('claim', CLAIM);
    const addr = await live.view().shortLink!('address', ADDRESS);
    const kept = await live.view().shortLink!('claim', `styx-claim:${'E'.repeat(364)}`);
    const ids = (k: ShortLinkKind, t: string) => linkIdHex(shortLinkSecrets(WALLET, shortLinkPayload(k, t)).s);
    // the device keeps the ids only (never a text nor a secret), and never the address's
    expect(store.m.get(SHORT_MADE_KEY)).toEqual([ids('request', REQUEST), ids('claim', CLAIM), ids('claim', `styx-claim:${'E'.repeat(364)}`)]);
    expect(await live.cleanShortLinks()).toBe(0);
    done.push({ kind: 'request', text: REQUEST }, { kind: 'claim', text: CLAIM }, { kind: 'claim', text: OTHER });
    const posts = w.posts();
    expect(await live.cleanShortLinks()).toBe(2);
    // two deletes, none for the link this device never made
    expect(w.posts()).toBe(posts + 2);
    expect(await open(req)).toEqual({ error: 'gone' });
    expect(await open(claim)).toEqual({ error: 'gone' });
    expect(await open(addr)).toEqual({ payload: `address=${ADDRESS}` });
    expect(await open(kept)).toMatchObject({ payload: expect.stringMatching(/^styx-claim:E/) });
    expect(store.m.get(SHORT_MADE_KEY)).toEqual([ids('claim', `styx-claim:${'E'.repeat(364)}`)]);
    // nothing left to do: nothing sent
    expect(await live.cleanShortLinks()).toBe(0);
    expect(w.posts()).toBe(posts + 2);
  });

  it('verify3 F7: before this session\'s sync verified against the chain, no delete is sent', async () => {
    const w = await worker();
    const store = rawStore();
    let verified = false;
    let now = 1_800_000_000_000;
    const live = await wallet(w, { store, now: () => now, done: [{ kind: 'request', text: REQUEST }], verified: () => verified });
    await live.view().shortLink!('request', REQUEST);
    await live.view().shortLink!('address', ADDRESS);
    now += 86_400_000;
    const n = w.seen.length;
    expect(await live.cleanShortLinks()).toBe(0);
    expect(w.seen.length).toBe(n);
    expect(store.m.get(SHORT_MADE_KEY)).toHaveLength(1);
    verified = true;
    expect(await live.cleanShortLinks()).toBe(1);
  });

  it('a delete that fails is asked again at the next open', async () => {
    const w = await worker();
    const store = rawStore();
    const done = [{ kind: 'request' as const, text: REQUEST }];
    const live = await wallet(w, { store, done: [] });
    await live.view().shortLink!('request', REQUEST);
    const later = await wallet(w, { store, done });
    w.setDown(true);
    expect(await later.cleanShortLinks()).toBe(0);
    expect(store.m.get(SHORT_MADE_KEY)).toHaveLength(1);
    w.setDown(false);
    expect(await later.cleanShortLinks()).toBe(1);
    expect(store.m.get(SHORT_MADE_KEY)).toEqual([]);
  });
});

describe('F10 and F15: no read by the address id; a new store generation brings one re-put, on a later page', () => {
  /** one sealed read through the page's read route: its answer carries the store generation (noteLinksGeneration) */
  async function observe(w: Awaited<ReturnType<typeof worker>>) {
    const route = createReadRoute({ origin: ORIGIN, ohttp: w.route('/api/v2/ohttp-read'), fetchFn: w.fetchFn as unknown as typeof fetch });
    await route.fetch(`${ORIGIN}/api/v2/read`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSlot' }) });
  }
  const addressId = linkIdHex(shortLinkSecrets(WALLET, `address=${ADDRESS}`).s);
  const SIX_HOURS = SHORT_GEN_MIN_AGE_SECONDS * 1000;
  let pages = 0;
  const page = (w: Awaited<ReturnType<typeof worker>>, o: Parameters<typeof wallet>[1] & { pageId?: string } = {}) => wallet(w, { pageId: `page-${++pages}`, ...o });
  /** the address link put, then the store lost; the new generation first seen by a page that therefore never acts */
  async function lostAndSeen(o: { now: () => number; store: RawStore }) {
    const w = await worker();
    const first = await page(w, o);
    const url = await first.view().shortLink!('address', ADDRESS);
    const before = w.generation();
    await w.lose();
    expect(w.generation()).not.toBe(before);
    await observe(w);
    expect(await first.generationSeen(linksGeneration()!)).toBe(false);
    expect(await first.reputShortAddress()).toBe('skipped');
    return { w, first, url };
  }

  it('in normal operation no read by any id happens: puts, deletes, reads, new pages; the generation unchanged triggers nothing', async () => {
    let now = 1_800_000_000_000;
    const w = await worker();
    const store = rawStore();
    const live = await page(w, { store, now: () => now, done: [{ kind: 'request', text: REQUEST }] });
    await live.view().shortLink!('address', ADDRESS);
    await live.view().shortLink!('request', REQUEST);
    // the record keeps the generation that acknowledged the put
    expect(String(store.m.get(SHORT_ADDRESS_KEY)).split(':')[2]).toBe(w.generation());
    await observe(w);
    expect(linksGeneration()).toBe(w.generation());
    expect(await live.generationSeen(w.generation()!)).toBe(false);
    expect(await live.cleanShortLinks()).toBe(1);
    for (let k = 0; k < 3; k++) {
      now += 86_400_000;
      const later = await page(w, { store, now: () => now });
      await later.view().shortLink!('address', ADDRESS);
      await observe(w);
      expect(await later.generationSeen(linksGeneration()!)).toBe(false);
      const posts = w.posts();
      expect(await later.reputShortAddress()).toBe('skipped');
      expect(w.posts()).toBe(posts);
    }
    expect(w.gets).toEqual([]);
    expect(w.gets).not.toContain(addressId);
  });

  it('F15: a change seen on a page brings no put on that page, however long it stays open', async () => {
    let now = 1_800_000_000_000;
    const store = rawStore();
    const { w, first } = await lostAndSeen({ now: () => now, store });
    now += 2 * SIX_HOURS;
    const posts = w.posts();
    expect(await first.generationSeen(linksGeneration()!)).toBe(false);
    expect(await first.reputShortAddress()).toBe('skipped');
    // the same page load seen through another wallet view (a restore on that page) is still that page
    const sameLoad = await wallet(w, { store, now: () => now, pageId: 'page-same' });
    const sameAgain = await wallet(w, { store, now: () => now, pageId: 'page-same' });
    expect(await sameLoad.generationSeen(`${'9'.repeat(32)}`)).toBe(false);
    expect(await sameAgain.generationSeen(`${'9'.repeat(32)}`)).toBe(false);
    expect(w.posts()).toBe(posts);
  });

  it('F15: a later page with the same new value puts once, 6 hours after the first sight at least; the link opens again', async () => {
    expect(SHORT_GEN_MIN_AGE_SECONDS).toBe(6 * 3_600);
    let now = 1_800_000_000_000;
    const store = rawStore();
    const { w, url } = await lostAndSeen({ now: () => now, store });
    // a later page too soon: nothing
    now += SIX_HOURS - 60_000;
    const soon = await page(w, { store, now: () => now });
    expect(await soon.generationSeen(linksGeneration()!)).toBe(false);
    expect(await soon.reputShortAddress()).toBe('skipped');
    now += 60_000;
    const later = await page(w, { store, now: () => now });
    expect(await later.generationSeen(linksGeneration()!)).toBe(true);
    const posts = w.posts();
    expect(await later.reputShortAddress()).toBe('renewed');
    expect(await later.reputShortAddress()).toBe('skipped');
    expect(await (await page(w, { store, now: () => now })).reputShortAddress()).toBe('skipped');
    expect(await later.generationSeen(linksGeneration()!)).toBe(false);
    expect(w.posts()).toBe(posts + 1);
    expect(String(store.m.get(SHORT_ADDRESS_KEY)).split(':')[2]).toBe(w.generation());
    // a payer opens it (the payer's read, not the wallet's)
    const payer = createReadRoute({ origin: ORIGIN, ohttp: w.route('/api/v2/ohttp-read'), fetchFn: w.fetchFn as unknown as typeof fetch });
    expect(w.gets).toEqual([]);
    expect(await shortLinkClient({ origin: ORIGIN, post: null, read: (s) => payer.link(s) }).open(readShortLink(url!)!)).toEqual({ payload: `address=${ADDRESS}` });
    // the one read by id is the payer's
    expect(w.gets).toEqual([addressId]);
  });

  it('F15: a flip-flop (a new value, then the old one, then the new one again) brings nothing; only a value never met counts', async () => {
    let now = 1_800_000_000_000;
    const w = await worker();
    const store = rawStore();
    const a = await page(w, { store, now: () => now });
    await a.view().shortLink!('address', ADDRESS);
    const g1 = w.generation()!;
    const g2 = 'a'.repeat(32);
    const g3 = 'b'.repeat(32);
    expect(await a.generationSeen(g2)).toBe(false); // first sight
    expect(await a.generationSeen(g1)).toBe(false); // back to the put's: the pending change is dropped
    now += 2 * SIX_HOURS;
    const b = await page(w, { store, now: () => now });
    noteLinksGeneration(g2);
    const posts = w.posts();
    expect(await b.generationSeen(g2)).toBe(false); // met before: ignored for good
    expect(await b.reputShortAddress()).toBe('skipped');
    expect(await b.generationSeen(g1)).toBe(false);
    // a value never met is a first sight again (this page will not act on it)
    expect(await b.generationSeen(g3)).toBe(false);
    now += 2 * SIX_HOURS;
    const c = await page(w, { store, now: () => now });
    expect(await c.generationSeen(g2)).toBe(false);
    expect(await c.generationSeen(g3)).toBe(true);
    expect(w.posts()).toBe(posts);
  });

  it('a record from before generations adopts the one it sees; another page that already put it again sends nothing', async () => {
    let now = 1_800_000_000_000;
    const w = await worker();
    const store = rawStore();
    const live = await page(w, { store, now: () => now });
    await live.view().shortLink!('address', ADDRESS);
    const [id, until] = String(store.m.get(SHORT_ADDRESS_KEY)).split(':');
    store.m.set(SHORT_ADDRESS_KEY, `${id}:${until}:`);
    expect(await live.generationSeen(w.generation()!)).toBe(false);
    expect(String(store.m.get(SHORT_ADDRESS_KEY))).toBe(`${id}:${until}:${w.generation()}`);
    await w.lose();
    await observe(w);
    expect(await live.generationSeen(linksGeneration()!)).toBe(false);
    now += SIX_HOURS;
    const a = await page(w, { store, now: () => now });
    const b = await page(w, { store, now: () => now });
    expect(await a.reputShortAddress()).toBe('renewed');
    const posts = w.posts();
    expect(await b.reputShortAddress()).toBe('skipped');
    expect(w.posts()).toBe(posts);
  });

  it('the re-put never shares a page with a delete attempt (even a failed one) and keeps 30 minutes from any, both ways', async () => {
    expect(SHORT_QUIET_SECONDS).toBe(30 * 60);
    let now = 1_800_000_000_000;
    const store = rawStore();
    const { w, first } = await lostAndSeen({ now: () => now, store });
    await first.view().shortLink!('request', REQUEST);
    now += SIX_HOURS;
    const done = [{ kind: 'request' as const, text: REQUEST }];
    // a page that attempted a delete (it failed): no re-put on it
    const deleting = await page(w, { store, now: () => now, done });
    w.setDown(true);
    expect(await deleting.cleanShortLinks()).toBe(0);
    w.setDown(false);
    let posts = w.posts();
    expect(await deleting.reputShortAddress()).toBe('skipped');
    now += 29 * 60_000;
    expect(await (await page(w, { store, now: () => now })).reputShortAddress()).toBe('skipped');
    expect(w.posts()).toBe(posts);
    now += 2 * 60_000;
    const reputting = await page(w, { store, now: () => now, done });
    expect(await reputting.reputShortAddress()).toBe('renewed');
    // the deletes wait on that page and for 30 minutes after it on any other
    posts = w.posts();
    expect(await reputting.cleanShortLinks()).toBe(0);
    now += 29 * 60_000;
    expect(await (await page(w, { store, now: () => now, done })).cleanShortLinks()).toBe(0);
    expect(w.posts()).toBe(posts);
    now += 2 * 60_000;
    expect(await (await page(w, { store, now: () => now, done })).cleanShortLinks()).toBe(1);
    expect(w.gets).toEqual([]);
  });

  it('lost, then squatted by a holder (its blob opens to nothing): the re-put fails, the record is dropped, the screens show the full link', async () => {
    let now = 1_800_000_000_000;
    const w = await worker();
    const store = rawStore();
    const live = await page(w, { store, now: () => now });
    expect(await live.view().shortLink!('address', ADDRESS)).not.toBeNull();
    await w.lose();
    const mine = shortLinkSecrets(WALLET, `address=${ADDRESS}`);
    const holderPut = sealedLinkPoster(w.route('/api/v2/ohttp'), w.like);
    expect(await holderPut(encodeLinkPut({ s: mine.s, owner: rb(32), blob: sealShortLink(mine.s, 'address=theirs', platformCsprng, mine.r) }))).toBe('stored');
    await observe(w);
    expect(await live.generationSeen(linksGeneration()!)).toBe(false);
    now += SIX_HOURS;
    const later = await page(w, { store, now: () => now });
    expect(await later.reputShortAddress()).toBe('failed');
    expect(store.m.has(SHORT_ADDRESS_KEY)).toBe(false);
    expect(await later.view().shortLink!('address', ADDRESS)).toBeNull();
  });

  it('before this session\'s sync verified, no re-put either (verify3 F7)', async () => {
    let now = 1_800_000_000_000;
    const store = rawStore();
    const { w } = await lostAndSeen({ now: () => now, store });
    now += SIX_HOURS;
    let verified = false;
    const later = await page(w, { store, now: () => now, verified: () => verified });
    const n = w.seen.length;
    expect(await later.reputShortAddress()).toBe('skipped');
    expect(w.seen.length).toBe(n);
    verified = true;
    expect(await later.reputShortAddress()).toBe('renewed');
  });

  it('the app: the deletes on every open at 1 to 5 minutes; a re-put only when generationSeen says so, once, at 1 to 20 minutes; no read', () => {
    const src = readFileSync(path.resolve(__dirname, '../../lib/v2/live/PayV2Live.tsx'), 'utf8');
    expect(src).toMatch(/const clean = setTimeout\(\(\) => void Promise\.resolve\(\)\.then\(\(\) => lw\.cleanShortLinks\(\)\)\.catch\(\(\) => \{\}\), 60_000 \+ Math\.floor\(Math\.random\(\) \* 240_000\)\);/);
    expect(src).toMatch(/const offGeneration = onLinksGeneration\(onGeneration\);/);
    expect(src).toMatch(/void Promise\.resolve\(\)\.then\(\(\) => lw\.generationSeen\(g\)\)\.then\(\(act\) => \{\s+if \(!act \|\| reput \|\| stopped\) return;/);
    expect(src).toMatch(/reput = setTimeout\(\(\) => void Promise\.resolve\(\)\.then\(\(\) => lw\.reputShortAddress\(\)\)\.catch\(\(\) => \{\}\), 60_000 \+ Math\.floor\(Math\.random\(\) \* 1_140_000\)\);/);
    expect(src).toMatch(/shortLinkClient\(\{ origin, post: linkPost, read: null \}\)/);
    expect(src).toMatch(/clearTimeout\(clean\);\s+if \(reput\) clearTimeout\(reput\);\s+offGeneration\(\);/);
    expect(src).not.toMatch(/checkShortAddress|shortLinkJob|storeChanged/);
  });
});

describe('the read route: sealed only, and the .onion under Tor', () => {
  it('a route whose reads fell back to the plain proxy reads no short link (the site would see the id beside the IP)', async () => {
    const w = await worker();
    const route = createReadRoute({ origin: ORIGIN, ohttp: null, fetchFn: w.fetchFn as unknown as typeof fetch });
    expect(route.kind()).toBe('site');
    expect(await route.link(rb(32))).toBeNull();
    expect(w.seen).toHaveLength(0);
  });

  it('under Tor the put and the read go to the .onion, sealed; nothing reaches our site', async () => {
    const w = await worker(ONION);
    vi.stubEnv('NEXT_PUBLIC_P01_V2_OHTTP_RELAY_URL', '/api/v2/ohttp');
    vi.stubEnv('NEXT_PUBLIC_P01_V2_OHTTP_KEY_CONFIG', hex(w.gw.config));
    vi.stubEnv('NEXT_PUBLIC_P01_V2_OHTTP_KEY_PIN', keyConfigPin(w.gw.config));
    const put = ohttpRouteFromEnv(ORIGIN, ONION)!;
    const read = ohttpReadRouteFromEnv(ORIGIN, ONION)!;
    expect(put.relayUrl).toBe(`${ONION}/api/v2/ohttp`);
    expect(read.relayUrl).toBe(`${ONION}/api/v2/ohttp-read`);
    const secrets = shortLinkSecrets(WALLET, `request=${REQUEST}`);
    const client = shortLinkClient({ origin: ORIGIN, post: sealedLinkPoster(put, w.like), read: null });
    expect(await client.share({ kind: 'request', text: REQUEST, secrets })).not.toBeNull();
    const route = createReadRoute({ origin: ONION, ohttp: read, fetchFn: w.fetchFn as unknown as typeof fetch });
    const opened = await shortLinkClient({ origin: ORIGIN, post: null, read: (s) => route.link(s) }).open(secrets.s);
    expect(opened).toEqual({ payload: `request=${REQUEST}` });
    expect(w.seen.length).toBeGreaterThan(1);
    expect(w.seen.every((x) => x.url.startsWith(ONION))).toBe(true);
    for (const x of w.seen) expect(Buffer.from(x.body).includes(Buffer.from(secrets.s))).toBe(false);
  });

  it('the app puts its short links through the route of its submissions: the .onion one under Tor', () => {
    const src = readFileSync(path.resolve(__dirname, '../../lib/v2/live/PayV2Live.tsx'), 'utf8');
    expect(src).toMatch(/const linkRoute = tor \? ohttpRouteFromEnv\(origin, tor\) : ohttpRouteFromEnv\(endpoints\[0\] \?\? origin\)/);
    expect(src).toMatch(/sealedLinkPoster\(linkRoute, relayFetch, undefined, \{ onGeneration: noteLinksGeneration \}\)/);
  });
});
