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
import { decodeLinkBody, encodeLinkPut, linkIdHex, readShortLink, sealShortLink, shortLinkPayload, shortLinkSecrets, shortLinkWalletKey, SHORT_LINK_TTL_SECONDS, type ShortLinkKind } from '../../../../packages/pool-core/src/shortLink';
import { platformCsprng } from '../../../../packages/pool-core/src/rng';
import { sealedLinkPoster, shortLinkClient } from '../../../../packages/pool-core/src/transport/shortLink';
import type { FetchLike } from '../../../../packages/pool-core/src/transport/http';
import type { Relayer } from '../../../../packages/pool-core/src/relayer/index';
import { liveWallet, SHORT_ADDRESS_KEY, SHORT_MADE_KEY, SHORT_QUIET_SECONDS } from '@/lib/v2/live/adapter';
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
  // and every id put (F16: an address id only on a user action)
  const puts: string[] = [];
  const counted = () => ({
    ...links,
    get: async (id: string) => (gets.push(id), links.get(id)),
    apply: async (b: Uint8Array) => {
      const d = decodeLinkBody(b);
      if (d?.op === 'put') puts.push(hex(d.id));
      return links.apply(b);
    },
  });
  const relayer = { submit: async () => rb(64), status: () => ({ state: 'unknown' }) } as unknown as Relayer;
  const seen: { url: string; body: Uint8Array }[] = [];
  let down = false;
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body instanceof Uint8Array ? init.body : new Uint8Array(await new Response(init?.body as BodyInit).arrayBuffer());
    seen.push({ url, body });
    if (down) throw new TypeError('network');
    const r = url === `${base}/api/v2/ohttp` ? await handleOhttp(gw, relayer, new Uint8Array(32), body, counted())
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
  // keep() and restore(): a lost volume that comes back (its records and its generation)
  return {
    gw, fetchFn, like, route, seen, posts, reads, gets, puts, setDown: (d: boolean) => void (down = d), lose, generation: () => links.generation(),
    keep: () => links, restore: (kept: typeof links) => void (links = kept),
  };
}

/** the adapter around a plug-and-play balance whose core derives the short-link secrets from WALLET */
async function wallet(w: Awaited<ReturnType<typeof worker>>, o: { store?: RawStore; now?: () => number; links?: boolean; done?: { kind: 'request' | 'claim'; text: string }[]; verified?: () => boolean } = {}) {
  const core = {
    on: () => () => {},
    staticAddress: async () => ({ d: 1, text: ADDRESS }),
    shortLinkSecrets: (k: ShortLinkKind, t: string, c = 0) => shortLinkSecrets(WALLET, shortLinkPayload(k, t), c),
    shortLinksDone: () => o.done ?? [],
    syncVerified: o.verified ?? (() => true),
  };
  const pb = { wallet: core, sync: async () => {}, syncState: () => ({ phase: 'idle' }), on: () => () => {} };
  // as PayV2Live wires it: the acknowledgments note the generation, and the wallet's client reads nothing (F10)
  const links = shortLinkClient({ origin: ORIGIN, post: sealedLinkPoster(w.route('/api/v2/ohttp'), w.like, undefined, { onGeneration: noteLinksGeneration }), read: null });
  const live = await liveWallet({ core: core as never, chainParams: null, medium: {} as never, store: o.store ?? rawStore(), plug: pb as never, links: o.links === false ? undefined : links, now: o.now, generation: linksGeneration });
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
      const url = await live.view().shortLink!(kind, text, kind === 'address' ? { make: true } : undefined);
      expect(url).toMatch(/^https:\/\/styx\.test\/r#[A-Za-z0-9_-]{43}$/);
      const opened = await shortLinkClient({ origin: ORIGIN, post: null, read: (s) => reader.link(s) }).open(readShortLink(url!)!);
      expect(opened).toEqual({ payload: shortLinkPayload(kind, text) });
    }
    // the reads went sealed only: never the plain read proxy
    expect(w.seen.some((x) => x.url.endsWith('/api/v2/read'))).toBe(false);
  });

  it('one put per long link and page; the Styx address is put again only in the last month of its year, on a user action', async () => {
    const w = await worker();
    const store = rawStore();
    let now = 1_800_000_000_000;
    const live = await wallet(w, { store, now: () => now });
    const a = await live.view().shortLink!('address', ADDRESS, { make: true });
    await live.view().shortLink!('address', ADDRESS, { make: true });
    await live.view().shortLink!('request', REQUEST);
    await live.view().shortLink!('request', REQUEST);
    expect(w.posts()).toBe(2);
    // a reload: the record says the worker keeps it for a year, so nothing is sent
    const again = await wallet(w, { store, now: () => now });
    expect(await again.view().shortLink!('address', ADDRESS, { make: true })).toBe(a);
    expect(w.posts()).toBe(2);
    // a year later, fifteen days before the end of its 400 days: renewed (the same link)
    now += (SHORT_LINK_TTL_SECONDS - 15 * 86_400) * 1000;
    const later = await wallet(w, { store, now: () => now });
    // drawn with no user action: the live link, nothing sent; the user's open renews it
    expect(await later.view().shortLink!('address', ADDRESS)).toBe(a);
    expect(w.posts()).toBe(2);
    expect(await later.view().shortLink!('address', ADDRESS, { make: true })).toBe(a);
    expect(w.posts()).toBe(3);
  });

  it("the address's record is kept with its link's id: another balance's record is never trusted", async () => {
    const w = await worker();
    const store = rawStore();
    store.m.set(SHORT_ADDRESS_KEY, `${'0'.repeat(32)}:${2_000_000_000}`);
    const live = await wallet(w, { store });
    expect(await live.view().shortLink!('address', ADDRESS)).toBeNull();
    expect(await live.view().shortLink!('address', ADDRESS, { make: true })).not.toBeNull();
    expect(w.posts()).toBe(1);
    expect(store.m.get(SHORT_ADDRESS_KEY)).toMatchObject({ id: linkIdHex(shortLinkSecrets(WALLET, `address=${ADDRESS}`).s), counter: 0, stale: false, gen: w.generation() });
    expect(JSON.stringify(store.m.get(SHORT_ADDRESS_KEY))).not.toContain(hex(shortLinkSecrets(WALLET, `address=${ADDRESS}`).s));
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
    // the address, made by the user on an earlier page (an address put keeps the deletes 30 minutes away, F8)
    const earlier = await wallet(w, { store, now: () => Date.now() - 40 * 60_000 });
    const addr = await earlier.view().shortLink!('address', ADDRESS, { make: true });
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

describe('verify3 F16: the address link is put only on a user action, never again on any signal; stale gives the full link', () => {
  /** one sealed read through the page's read route: its answer carries the store generation (noteLinksGeneration) */
  async function observe(w: Awaited<ReturnType<typeof worker>>) {
    const route = createReadRoute({ origin: ORIGIN, ohttp: w.route('/api/v2/ohttp-read'), fetchFn: w.fetchFn as unknown as typeof fetch });
    await route.fetch(`${ORIGIN}/api/v2/read`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSlot' }) });
  }
  const idOf = (counter: number) => linkIdHex(shortLinkSecrets(WALLET, `address=${ADDRESS}`, counter).s);
  const payerOpens = (w: Awaited<ReturnType<typeof worker>>, url: string) => {
    const payer = createReadRoute({ origin: ORIGIN, ohttp: w.route('/api/v2/ohttp-read'), fetchFn: w.fetchFn as unknown as typeof fetch });
    return shortLinkClient({ origin: ORIGIN, post: null, read: (s) => payer.link(s) }).open(readShortLink(url)!);
  };
  /** the page's background, as PayV2Live runs it: every generation it sees goes to generationHint, deletes as they come */
  async function background(live: Awaited<ReturnType<typeof wallet>>) {
    const g = linksGeneration();
    if (g) await live.generationHint(g);
    await live.cleanShortLinks();
    await live.view().shortLink!('address', ADDRESS);
  }

  it('no address put on any generation pattern (direct change, arm then fire, flip-flop), across pages and days; no read by id', async () => {
    let now = 1_800_000_000_000;
    const w = await worker();
    const store = rawStore();
    const first = await wallet(w, { store, now: () => now });
    const url = await first.view().shortLink!('address', ADDRESS, { make: true });
    expect(w.puts).toEqual([idOf(0)]);
    const g1 = w.generation()!;
    const g2 = 'a'.repeat(32);
    const pattern = [
      g1, g1,                   // nothing changes
      g2,                       // a direct change (or a lost store)
      g1, g2, g1, g2,           // a flip-flop
      g2, g2, g2,               // armed, then fired again and again later
      'b'.repeat(32), g1,       // another value, then the old one
    ];
    for (const g of pattern) {
      now += 3 * 3_600_000;
      noteLinksGeneration(g);
      const page = await wallet(w, { store, now: () => now });
      await background(page);
    }
    // the only put of an address id is the user's own, at the start
    expect(w.puts).toEqual([idOf(0)]);
    expect(w.gets).toEqual([]);
    // the old link still opens: nothing removed it, and nothing put it again
    expect(await payerOpens(w, url!)).toEqual({ payload: `address=${ADDRESS}` });
  });

  it('a stale link gives the full link at once, on this page and the next, until the user opens or copies their address', async () => {
    const now = 1_800_000_000_000;
    const w = await worker();
    const store = rawStore();
    const live = await wallet(w, { store, now: () => now });
    expect(await live.view().shortLink!('address', ADDRESS, { make: true })).not.toBeNull();
    expect(await live.view().shortLink!('address', ADDRESS)).not.toBeNull();
    expect(await live.generationHint(w.generation()!)).toBe(false);
    await w.lose();
    await observe(w);
    const posts = w.posts();
    expect(await live.generationHint(linksGeneration()!)).toBe(true);
    expect(await live.view().shortLink!('address', ADDRESS)).toBeNull();
    expect(await (await wallet(w, { store, now: () => now })).view().shortLink!('address', ADDRESS)).toBeNull();
    // marked once; seen again, nothing more
    expect(await live.generationHint(linksGeneration()!)).toBe(false);
    expect(w.posts()).toBe(posts);
  });

  it('a user action mints a NEW link: another id, not derivable from the old one; it opens; the next action sends nothing', async () => {
    let now = 1_800_000_000_000;
    const w = await worker();
    const store = rawStore();
    const live = await wallet(w, { store, now: () => now });
    const old = await live.view().shortLink!('address', ADDRESS, { make: true });
    await w.lose();
    await observe(w);
    await live.generationHint(linksGeneration()!);
    now += 3_600_000;
    const page = await wallet(w, { store, now: () => now });
    const fresh = await page.view().shortLink!('address', ADDRESS, { make: true });
    expect(fresh).not.toBeNull();
    expect(fresh).not.toBe(old);
    expect(w.puts).toEqual([idOf(0), idOf(1)]);
    expect(linkIdHex(readShortLink(fresh!)!)).toBe(idOf(1));
    // what the old public link gives (its s and, from its blob, r) shares nothing with the new one (pool-core tests the
    // derivation; here the two links themselves)
    const a = readShortLink(old!)!;
    const b = readShortLink(fresh!)!;
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
    for (let i = 0; i + 8 <= 32; i++) expect(Buffer.from(b).includes(Buffer.from(a.subarray(i, i + 8)))).toBe(false);
    expect(await payerOpens(w, fresh!)).toEqual({ payload: `address=${ADDRESS}` });
    const posts = w.posts();
    expect(await page.view().shortLink!('address', ADDRESS, { make: true })).toBe(fresh);
    expect(await page.view().shortLink!('address', ADDRESS)).toBe(fresh);
    expect(w.posts()).toBe(posts);
  });

  it('the old link still opens if its record returns (a restored volume); the new one, gone with the other volume, turns stale, nothing is put', async () => {
    let now = 1_800_000_000_000;
    const w = await worker();
    const store = rawStore();
    const live = await wallet(w, { store, now: () => now });
    const old = await live.view().shortLink!('address', ADDRESS, { make: true });
    const kept = w.keep();
    await w.lose();
    await observe(w);
    await live.generationHint(linksGeneration()!);
    now += 3_600_000;
    const fresh = await (await wallet(w, { store, now: () => now })).view().shortLink!('address', ADDRESS, { make: true });
    // the lost volume comes back: its generation and its records
    w.restore(kept);
    await observe(w);
    expect(await payerOpens(w, old!)).toEqual({ payload: `address=${ADDRESS}` });
    const page = await wallet(w, { store, now: () => now });
    const posts = w.posts();
    await background(page);
    expect(w.posts()).toBe(posts);
    // the restored volume does not hold the new link: the wallet gives the full link until the user's next action
    expect(fresh).not.toBeNull();
    expect(await page.view().shortLink!('address', ADDRESS)).toBeNull();
    expect(w.puts).toEqual([idOf(0), idOf(1)]);
  });

  it('a minted id another owner holds (a squatter after a lost store) moves to the next counter in the same action', async () => {
    const now = 1_800_000_000_000;
    const w = await worker();
    const store = rawStore();
    const live = await wallet(w, { store, now: () => now });
    await live.view().shortLink!('address', ADDRESS, { make: true });
    await w.lose();
    // a holder of the old public link squats its id; it cannot know counter 1's, but a test may put it too
    const holderPut = sealedLinkPoster(w.route('/api/v2/ohttp'), w.like);
    for (const c of [0, 1]) {
      const x = shortLinkSecrets(WALLET, `address=${ADDRESS}`, c);
      expect(await holderPut(encodeLinkPut({ s: x.s, owner: rb(32), blob: sealShortLink(x.s, 'address=theirs', platformCsprng, x.r) }))).toBe('stored');
    }
    await observe(w);
    await live.generationHint(linksGeneration()!);
    const url = await live.view().shortLink!('address', ADDRESS, { make: true });
    expect(linkIdHex(readShortLink(url!)!)).toBe(idOf(2));
    expect(await payerOpens(w, url!)).toEqual({ payload: `address=${ADDRESS}` });
  });

  it('an address put never shares a page with a delete attempt (even a failed one) and keeps 30 minutes from any, both ways', async () => {
    expect(SHORT_QUIET_SECONDS).toBe(30 * 60);
    let now = 1_800_000_000_000;
    const w = await worker();
    const store = rawStore();
    const first = await wallet(w, { store, now: () => now });
    await first.view().shortLink!('request', REQUEST);
    const done = [{ kind: 'request' as const, text: REQUEST }];
    // a page that attempted a delete (it failed): the user's open of Receive gets the full link, nothing is put
    const deleting = await wallet(w, { store, now: () => now, done });
    w.setDown(true);
    expect(await deleting.cleanShortLinks()).toBe(0);
    w.setDown(false);
    let posts = w.posts();
    expect(await deleting.view().shortLink!('address', ADDRESS, { make: true })).toBeNull();
    now += 29 * 60_000;
    expect(await (await wallet(w, { store, now: () => now })).view().shortLink!('address', ADDRESS, { make: true })).toBeNull();
    expect(w.posts()).toBe(posts);
    now += 2 * 60_000;
    const user = await wallet(w, { store, now: () => now, done });
    expect(await user.view().shortLink!('address', ADDRESS, { make: true })).not.toBeNull();
    // the deletes wait on that page and for 30 minutes after it on any other
    posts = w.posts();
    expect(await user.cleanShortLinks()).toBe(0);
    now += 29 * 60_000;
    expect(await (await wallet(w, { store, now: () => now, done })).cleanShortLinks()).toBe(0);
    expect(w.posts()).toBe(posts);
    now += 2 * 60_000;
    expect(await (await wallet(w, { store, now: () => now, done })).cleanShortLinks()).toBe(1);
    expect(w.gets).toEqual([]);
  });

  it('the app: the deletes on every open at 1 to 5 minutes; a generation only marks stale and redraws; no put, no timer, no read', () => {
    const src = readFileSync(path.resolve(__dirname, '../../lib/v2/live/PayV2Live.tsx'), 'utf8');
    expect(src).toMatch(/const clean = setTimeout\(\(\) => void Promise\.resolve\(\)\.then\(\(\) => lw\.cleanShortLinks\(\)\)\.catch\(\(\) => \{\}\), 60_000 \+ Math\.floor\(Math\.random\(\) \* 240_000\)\);/);
    expect(src).toMatch(/void Promise\.resolve\(\)\.then\(\(\) => lw\.generationHint\(g\)\)\.then\(\(stale\) => \{\s+if \(stale && !stopped\) setVersion\(\(n\) => n \+ 1\);/);
    expect(src).toMatch(/const offGeneration = onLinksGeneration\(onGeneration\);/);
    expect(src).toMatch(/shortLinkClient\(\{ origin, post: linkPost, read: null \}\)/);
    expect(src).not.toMatch(/checkShortAddress|shortLinkJob|storeChanged|generationSeen|reputShortAddress/);
    const screens = readFileSync(path.resolve(__dirname, '../../components/pay/v2/AppV2.tsx'), 'utf8');
    // verify3 F19: no hook passes `make` (hooks run on mount, rerender and view change); the two `make` calls are the
    // card's and the header's copy click handlers
    expect(screens).not.toMatch(/useShortLink\([^)]*make/);
    expect(screens.match(/\{ make: true \}/g)).toHaveLength(2);
    expect(screens).toMatch(/function copy\(\) \{\s+const view = wallet;[\s\S]{0,200}view\.shortLink\("address", address!, \{ make: true \}\)/);
    expect(screens).toMatch(/async function copy\(\) \{\s+const full = [^;]+;\s+await copyWhenReady\(\(async \(\) => \(wallet\?\.shortLink \? await wallet\.shortLink\("address", address!, \{ make: true \}\)/);
    expect(screens.match(/onClick=\{copy\}/g)).toHaveLength(1);
    expect(screens).toMatch(/onClick=\{\(\) => void copy\(\)\}/);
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
