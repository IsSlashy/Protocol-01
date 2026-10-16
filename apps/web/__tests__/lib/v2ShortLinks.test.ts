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
import { liveWallet, SHORT_ADDRESS_KEY, SHORT_MADE_KEY, SHORT_QUIET_SECONDS } from '@/lib/v2/live/adapter';
import type { RawStore } from '@/lib/v2/live/idbStore';
import { createReadRoute, ohttpReadRouteFromEnv } from '@/lib/net/readRoute';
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
  // `let`: lose() stands for a lost volume (a worker that starts with an empty links directory)
  let links = createLinkStore({ store: new MemoryStore() });
  const relayer = { submit: async () => rb(64), status: () => ({ state: 'unknown' }) } as unknown as Relayer;
  const seen: { url: string; body: Uint8Array }[] = [];
  let down = false;
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body instanceof Uint8Array ? init.body : new Uint8Array(await new Response(init?.body as BodyInit).arrayBuffer());
    seen.push({ url, body });
    if (down) throw new TypeError('network');
    const r = url === `${base}/api/v2/ohttp` ? await handleOhttp(gw, relayer, new Uint8Array(32), body, links)
      : url === `${base}/api/v2/ohttp-read` ? await handleOhttpRead(gw, { upstream: async () => ({ status: 200, body: '{}' }), guard: createReadGuard(), links }, body)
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
  return { gw, fetchFn, like, route, seen, posts, reads, setDown: (d: boolean) => void (down = d), lose: () => void (links = createLinkStore({ store: new MemoryStore() })) };
}

/** the adapter around a plug-and-play balance whose core derives the short-link secrets from WALLET */
async function wallet(w: Awaited<ReturnType<typeof worker>>, o: { store?: RawStore; now?: () => number; links?: boolean; done?: { kind: 'request' | 'claim'; text: string }[]; verified?: () => boolean } = {}) {
  const core = {
    on: () => () => {},
    staticAddress: async () => ({ d: 1, text: ADDRESS }),
    shortLinkSecrets: (k: ShortLinkKind, t: string) => shortLinkSecrets(WALLET, shortLinkPayload(k, t)),
    shortLinksDone: () => o.done ?? [],
    syncVerified: o.verified ?? (() => true),
  };
  const pb = { wallet: core, sync: async () => {}, syncState: () => ({ phase: 'idle' }), on: () => () => {} };
  const reader = createReadRoute({ origin: ORIGIN, ohttp: w.route('/api/v2/ohttp-read'), fetchFn: w.fetchFn as unknown as typeof fetch });
  const links = shortLinkClient({ origin: ORIGIN, post: sealedLinkPoster(w.route('/api/v2/ohttp'), w.like), read: (s) => reader.link(s) });
  const live = await liveWallet({ core: core as never, chainParams: null, medium: {} as never, store: o.store ?? rawStore(), plug: pb as never, links: o.links === false ? undefined : links, now: o.now });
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
    expect(String(store.m.get(SHORT_ADDRESS_KEY))).toMatch(/^[0-9a-f]{32}:\d+:\d+$/);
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

  it('verify3 F7: before this session\'s sync verified against the chain, no delete and no address check is sent', async () => {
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
    expect(await live.checkShortAddress()).toBe('skipped');
    expect(w.seen.length).toBe(n);
    expect(store.m.get(SHORT_MADE_KEY)).toHaveLength(1);
    verified = true;
    expect(await live.cleanShortLinks()).toBe(1);
    // the address read-back, on another page past the quiet time (verify3 F8)
    now += (SHORT_QUIET_SECONDS + 60) * 1000;
    const next = await wallet(w, { store, now: () => now, verified: () => verified });
    expect(await next.checkShortAddress()).toBe('ok');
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

  it('the app runs one job per open: the deletes 1 to 5 minutes after it, or the address read-back at its own drawn time; stopped with the page', () => {
    const src = readFileSync(path.resolve(__dirname, '../../lib/v2/live/PayV2Live.tsx'), 'utf8');
    expect(src).toMatch(/void Promise\.resolve\(\)\.then\(\(\) => lw\.shortLinkJob\(\)\)\.then\(\(job\) => \{/);
    expect(src).toMatch(/\? setTimeout\(\(\) => void lw\.checkShortAddress\(\)\.catch\(\(\) => \{\}\), 30_000 \+ Math\.floor\(Math\.random\(\) \* 570_000\)\)/);
    expect(src).toMatch(/: setTimeout\(\(\) => void lw\.cleanShortLinks\(\)\.catch\(\(\) => \{\}\), 60_000 \+ Math\.floor\(Math\.random\(\) \* 240_000\)\);/);
    // never both in one run
    expect(src).not.toMatch(/cleanShortLinks\(\)[^;]*checkShortAddress\(\)/);
    // the address link is read back through the page's sealed read route
    expect(src).toMatch(/read: reads \? \(s\) => reads\.link\(s\) : null/);
    expect(src).toMatch(/if \(clean\) clearTimeout\(clean\);/);
  });
});

describe('verify3 F4: the wallet reads its own address link back, at most once a day', () => {
  it('held: one sealed read, no put; a second check the same day sends nothing', async () => {
    const w = await worker();
    const store = rawStore();
    let now = 1_800_000_000_000;
    const live = await wallet(w, { store, now: () => now });
    await live.view().shortLink!('address', ADDRESS);
    now += 86_400_000;
    const [posts, reads] = [w.posts(), w.reads()];
    expect(await live.checkShortAddress()).toBe('ok');
    expect([w.posts(), w.reads()]).toEqual([posts, reads + 1]);
    expect(await live.checkShortAddress()).toBe('skipped');
    expect([w.posts(), w.reads()]).toEqual([posts, reads + 1]);
  });

  it('lost by the worker (a lost volume): put again with the owner token, and the same short link opens again', async () => {
    const w = await worker();
    const store = rawStore();
    let now = 1_800_000_000_000;
    const live = await wallet(w, { store, now: () => now });
    const url = await live.view().shortLink!('address', ADDRESS);
    const reader = createReadRoute({ origin: ORIGIN, ohttp: w.route('/api/v2/ohttp-read'), fetchFn: w.fetchFn as unknown as typeof fetch });
    const open = () => shortLinkClient({ origin: ORIGIN, post: null, read: (s) => reader.link(s) }).open(readShortLink(url!)!);
    w.lose();
    expect(await open()).toEqual({ error: 'gone' });
    // the page still trusts its record (no read at every render): the check, a day later, repairs it
    expect(await live.view().shortLink!('address', ADDRESS)).toBe(url);
    now += 86_400_000;
    const posts = w.posts();
    expect(await live.checkShortAddress()).toBe('renewed');
    expect(w.posts()).toBe(posts + 1);
    expect(await open()).toEqual({ payload: `address=${ADDRESS}` });
  });

  it('lost, then squatted by a holder (its blob opens to nothing): the record is dropped and the screens fall back to the full link', async () => {
    const w = await worker();
    const store = rawStore();
    let now = 1_800_000_000_000;
    const live = await wallet(w, { store, now: () => now });
    expect(await live.view().shortLink!('address', ADDRESS)).not.toBeNull();
    w.lose();
    const mine = shortLinkSecrets(WALLET, `address=${ADDRESS}`);
    const holderPut = sealedLinkPoster(w.route('/api/v2/ohttp'), w.like);
    expect(await holderPut(encodeLinkPut({ s: mine.s, owner: rb(32), blob: sealShortLink(mine.s, 'address=theirs', platformCsprng, mine.r) }))).toBe('stored');
    now += 86_400_000;
    expect(await live.checkShortAddress()).toBe('failed');
    expect(store.m.has(SHORT_ADDRESS_KEY)).toBe(false);
    // the next screen asks again: the worker answers 'taken', so no short link is shown, the full one is
    expect(await live.view().shortLink!('address', ADDRESS)).toBeNull();
  });

  it('a route that does not answer changes nothing; a wallet that never made the link checks nothing', async () => {
    const w = await worker();
    const store = rawStore();
    let now = 1_800_000_000_000;
    const live = await wallet(w, { store, now: () => now });
    expect(await live.checkShortAddress()).toBe('skipped');
    expect(w.seen).toHaveLength(0);
    await live.view().shortLink!('address', ADDRESS);
    now += 86_400_000;
    const posts = w.posts();
    w.setDown(true);
    expect(await live.checkShortAddress()).toBe('failed');
    expect(w.posts()).toBe(posts);
  });
});

describe('verify3 F8: the address read-back never sits next to a delete', () => {
  const reads = (w: Awaited<ReturnType<typeof worker>>) => w.seen.filter((x) => x.url.endsWith('/api/v2/ohttp-read')).length;

  async function made(o: { now: () => number; verified?: () => boolean }) {
    const w = await worker();
    const store = rawStore();
    const first = await wallet(w, { store, now: o.now });
    await first.view().shortLink!('request', REQUEST);
    await first.view().shortLink!('address', ADDRESS);
    return { w, store };
  }

  it('a page that attempted a delete never reads the address back, even when the delete failed', async () => {
    let now = 1_800_000_000_000;
    const { w, store } = await made({ now: () => now });
    now += 86_400_000;
    const live = await wallet(w, { store, now: () => now, done: [{ kind: 'request', text: REQUEST }] });
    w.setDown(true);
    expect(await live.cleanShortLinks()).toBe(0);
    w.setDown(false);
    const r = reads(w);
    expect(await live.checkShortAddress()).toBe('skipped');
    expect(reads(w)).toBe(r);
  });

  it('a page without a delete may read it back; a page that read it back sends no delete', async () => {
    let now = 1_800_000_000_000;
    const { w, store } = await made({ now: () => now });
    now += 86_400_000;
    const live = await wallet(w, { store, now: () => now, done: [{ kind: 'request', text: REQUEST }] });
    expect(await live.checkShortAddress()).toBe('ok');
    const posts = w.posts();
    expect(await live.cleanShortLinks()).toBe(0);
    expect(w.posts()).toBe(posts);
  });

  it('the quiet time holds across pages, both ways (30 minutes, six times the longest delete delay)', async () => {
    expect(SHORT_QUIET_SECONDS).toBe(30 * 60);
    let now = 1_800_000_000_000;
    const { w, store } = await made({ now: () => now });
    now += 86_400_000;
    const done = [{ kind: 'request' as const, text: REQUEST }];
    // a delete on one page, then the read-back on others
    expect(await (await wallet(w, { store, now: () => now, done })).cleanShortLinks()).toBe(1);
    now += 29 * 60_000;
    let r = reads(w);
    expect(await (await wallet(w, { store, now: () => now })).checkShortAddress()).toBe('skipped');
    expect(reads(w)).toBe(r);
    now += 2 * 60_000;
    expect(await (await wallet(w, { store, now: () => now })).checkShortAddress()).toBe('ok');
    // a read-back on one page, then a delete on another: deferred until the quiet time has passed
    const claim = `styx-claim:${'C'.repeat(364)}`;
    const maker = await wallet(w, { store, now: () => now });
    await maker.view().shortLink!('claim', claim);
    now += 10 * 60_000;
    const posts = w.posts();
    expect(await (await wallet(w, { store, now: () => now, done: [{ kind: 'claim', text: claim }] })).cleanShortLinks()).toBe(0);
    expect(w.posts()).toBe(posts);
    now += 21 * 60_000;
    r = reads(w);
    expect(await (await wallet(w, { store, now: () => now, done: [{ kind: 'claim', text: claim }] })).cleanShortLinks()).toBe(1);
    expect(reads(w)).toBe(r);
  });

  it('the job of a page: the read-back only when one is due, and then on one page in two', async () => {
    let now = 1_800_000_000_000;
    const { w, store } = await made({ now: () => now });
    const live = await wallet(w, { store, now: () => now });
    // read back less than a day ago (just made): never the address job
    expect(await live.shortLinkJob(() => 0)).toBe('clean');
    now += 86_400_000;
    const later = await wallet(w, { store, now: () => now });
    expect(await later.shortLinkJob(() => 0.49)).toBe('address');
    expect(await later.shortLinkJob(() => 0.5)).toBe('clean');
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
    expect(src).toMatch(/sealedLinkPoster\(linkRoute, relayFetch\)/);
  });
});
