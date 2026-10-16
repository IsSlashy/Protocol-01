/**
 * Short links (founder 2026-10-16: "the share link to receive is far too long"): https://<site>/r#<s>, s after the "#"
 * only; the worker keeps a sealed blob under an id derived from s, padded to one size, written once, its owner token
 * from the wallet; puts and reads go sealed through the OHTTP routes (the put with the proof of work), and a read
 * answers one size whatever the outcome.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createGateway, keyConfigPin } from '../src/ohttp/index.js';
import { createRelayerHttpServer } from '../src/server/node.js';
import { handleOhttpRead } from '../src/server/handlers.js';
import { createLinkStore, handleLinkPost, LINK_RECORD_BYTES, type LinkStore } from '../src/server/links.js';
import { createReadGuard } from '../src/server/read.js';
import { createPowGate, POW_HEADER, solvePow } from '../src/pow.js';
import { powFetch } from '../src/transport/pow.js';
import { ohttpReader } from '../src/transport/ohttpRead.js';
import { ohttpRelayer } from '../src/transport/ohttp.js';
import { sealedLinkPoster, sealedLinkReader, shortLinkClient } from '../src/transport/shortLink.js';
import type { FetchLike } from '../src/transport/http.js';
import type { Relayer } from '../src/relayer/index.js';
import { ACK_BYTES, ACK_DELAY_MS, SUBMISSION_BYTES } from '../src/relayer/submission.js';
import { MemoryStore } from '../src/vault.js';
import { encodeRequest } from '../src/notes.js';
import { encodeStatic } from '../src/staticAddr.js';
import { base64url } from '../src/notes.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { concat, toHex, utf8 } from '../src/felt.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  decodeLinkBody, encodeLinkDelete, encodeLinkPut, openShortLink, readShortLink, sealShortLink, shortLinkKeys, shortLinkPayload,
  shortLinkRoute, shortLinkSecrets, shortLinkUrl, shortLinkWalletKey, LINK_BODY_BYTES, SHORT_LINK_BLOB_BYTES,
  SHORT_LINK_PAYLOAD_BYTES, SHORT_LINK_TTL_SECONDS, type ShortLinkKind,
} from '../src/shortLink.js';

const rb = (n: number) => randomBytes(platformCsprng, n);
const REQUEST = encodeRequest({ version: 1, o: new Uint8Array(32).fill(3), S: new Uint8Array(184).fill(4), amount: 5_000_000n, expiry: 0n });
const ADDRESS = encodeStatic({ d: 1, o: new Uint8Array(32).fill(5), pk: new Uint8Array(1216).fill(9) });
const CLAIM = (() => { const b = new Uint8Array(273).fill(6); b[0] = 2; return `styx-claim:${base64url(b)}`; })();
const KINDS: [ShortLinkKind, string][] = [['request', REQUEST], ['address', ADDRESS], ['claim', CLAIM]];
const WALLET = shortLinkWalletKey(new Uint8Array(32).fill(1));

/** does `hay` hold any 16-byte window of `needle` */
function holds(hay: Uint8Array, needle: Uint8Array): boolean {
  const h = Buffer.from(hay);
  for (let i = 0; i + 16 <= needle.length; i++) if (h.indexOf(Buffer.from(needle.subarray(i, i + 16))) >= 0) return true;
  return false;
}

describe('the link and its blob', () => {
  it('measured payloads (request 319, claim 375, address 1,679 bytes) all fit the one size; the link is 63 characters', () => {
    expect(KINDS.map(([k, t]) => utf8(shortLinkPayload(k, t)).length)).toEqual([319, 1_679, 375]);
    for (const [k, t] of KINDS) {
      const { s } = shortLinkSecrets(WALLET, shortLinkPayload(k, t));
      const url = shortLinkUrl('https://styx.cash', s);
      expect(url).toHaveLength(63);
      expect(new URL(url).pathname + new URL(url).search).toBe('/r');
      expect(readShortLink(url)).toEqual(s);
    }
  });

  it('round trip for each kind, every blob the same size', () => {
    const sizes = new Set<number>();
    for (const [k, t] of KINDS) {
      const payload = shortLinkPayload(k, t);
      const { s, r } = shortLinkSecrets(WALLET, payload);
      const blob = sealShortLink(s, payload, platformCsprng, r);
      sizes.add(blob.length);
      expect(openShortLink(s, blob)).toBe(payload);
    }
    expect([...sizes]).toEqual([SHORT_LINK_BLOB_BYTES]);
    expect(SHORT_LINK_BLOB_BYTES).toBe(1 + 24 + SHORT_LINK_PAYLOAD_BYTES + 16);
    expect(() => sealShortLink(rb(32), 'x'.repeat(SHORT_LINK_PAYLOAD_BYTES - 1), platformCsprng, rb(32))).toThrow(/payload size/);
  });

  it('a wrong secret, a tampered blob, a wrong size or random filler is refused', () => {
    const payload = shortLinkPayload('address', ADDRESS);
    const { s, r } = shortLinkSecrets(WALLET, payload);
    const blob = sealShortLink(s, payload, platformCsprng, r);
    expect(openShortLink(rb(32), blob)).toBeNull();
    for (const at of [0, 1, 30, blob.length - 1]) {
      const t = blob.slice();
      t[at] ^= 1;
      expect(openShortLink(s, t)).toBeNull();
    }
    expect(openShortLink(s, blob.slice(0, -1))).toBeNull();
    expect(openShortLink(s, rb(SHORT_LINK_BLOB_BYTES))).toBeNull();
  });

  it('id and key are distinct HKDF outputs of s; s and the owner token come from the wallet and differ per payload and per wallet', () => {
    const a = shortLinkSecrets(WALLET, 'request=a');
    expect(shortLinkSecrets(WALLET, 'request=a')).toEqual(a);
    expect(toHex(shortLinkSecrets(WALLET, 'request=b').s)).not.toBe(toHex(a.s));
    expect(toHex(shortLinkSecrets(shortLinkWalletKey(new Uint8Array(32).fill(2)), 'request=a').s)).not.toBe(toHex(a.s));
    expect(toHex(a.owner)).not.toBe(toHex(a.s));
    const { id, key } = shortLinkKeys(a.s);
    expect(id).toHaveLength(16);
    expect(key).toHaveLength(32);
    expect(holds(key, id)).toBe(false);
    expect(holds(a.owner, id) || holds(key, a.owner.subarray(0, 16)) || holds(a.s, a.owner.subarray(0, 16))).toBe(false);
    // the owner token is no derivation of s a holder could run (the wallet's key is needed)
    for (const l of ['owner', 'delete', 'id', 'key', 's', 'wallet', 'owner-tag']) {
      const info = utf8(`P01/v2/short-link/${l}`);
      expect(toHex(hkdf(sha256, a.s, new Uint8Array(0), info, 32))).not.toBe(toHex(a.owner));
      expect(toHex(hmac(sha256, a.s, info))).not.toBe(toHex(a.owner));
      expect(toHex(hmac(sha256, a.s, concat(info, utf8('request=a'))))).not.toBe(toHex(a.owner));
    }
  });

  it('reads only a canonical 43-character s on /r; routes only a request, an address or a claim link', () => {
    const { s } = shortLinkSecrets(WALLET, 'request=a');
    const frag = base64url(s);
    expect(readShortLink(`#${frag}`)).toEqual(s);
    expect(readShortLink(`  https://preview.example/r#${frag} `)).toEqual(s);
    expect(readShortLink(`https://styx.cash/pay#${frag}`)).toBeNull();
    expect(readShortLink(`https://styx.cash/r?x=1#${frag}`)).toBeNull();
    expect(readShortLink(frag.slice(0, 42))).toBeNull();
    // the same 32 bytes with a non-zero unused bit in the last character
    const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    expect(readShortLink(frag.slice(0, 42) + ALPHABET[ALPHABET.indexOf(frag[42]) ^ 1])).toBeNull();
    expect(shortLinkRoute(shortLinkPayload('request', REQUEST))).toEqual({ path: '/pay', hash: `#request=${REQUEST}` });
    expect(shortLinkRoute(shortLinkPayload('address', ADDRESS))).toEqual({ path: '/pay', hash: `#address=${ADDRESS}` });
    expect(shortLinkRoute(CLAIM)).toEqual({ path: '/claim', hash: `#${CLAIM}` });
    for (const bad of ['javascript:alert(1)', 'request=a b', 'other=abc', 'styx-claim:', 'https://evil.example/pay#request=a']) expect(shortLinkRoute(bad)).toBeNull();
  });
});

describe('the worker store', () => {
  function store(o: { now?: () => number; maxLinks?: number; writesPerHour?: number; ttlSeconds?: number } = {}) {
    const kv = new MemoryStore();
    return { kv, links: createLinkStore({ store: kv, ...o }) };
  }
  const put = (s: Uint8Array, owner: Uint8Array, payload = 'request=abc', r = rb(32)) =>
    encodeLinkPut({ s, owner, blob: sealShortLink(s, payload, platformCsprng, r) });

  it('a put and a delete have one body size; the record on the volume has one size', async () => {
    const s = rb(32);
    const owner = rb(32);
    expect(put(s, owner)).toHaveLength(LINK_BODY_BYTES);
    expect(encodeLinkDelete({ s, owner })).toHaveLength(LINK_BODY_BYTES);
    const { kv, links } = store();
    expect(await links.apply(put(s, owner))).toBe('stored');
    expect([...kv.m.values()].map((v) => v.length)).toEqual([LINK_RECORD_BYTES]);
  });

  it('write-once: a holder of s cannot overwrite nor delete; the owner renews and deletes', async () => {
    const { links } = store();
    const { s, owner, r } = shortLinkSecrets(WALLET, 'address=mine');
    const id = toHex(shortLinkKeys(s).id);
    expect(await links.apply(put(s, owner, 'address=mine', r))).toBe('stored');
    // a holder knows s, so the id and the key; it has no owner token (a token derived from s, or any other)
    const holder = shortLinkKeys(s).key;
    expect(await links.apply(put(s, holder, 'address=attacker'))).toBe('taken');
    expect(await links.apply(encodeLinkDelete({ s, owner: holder }))).toBe('taken');
    expect(openShortLink(s, await links.get(id))).toBe('address=mine');
    expect(await links.apply(put(s, owner, 'address=mine'))).toBe('renewed');
    expect(await links.apply(encodeLinkDelete({ s, owner }))).toBe('deleted');
    expect(openShortLink(s, await links.get(id))).toBeNull();
    expect(await links.apply(encodeLinkDelete({ s, owner }))).toBe('missing');
  });

  it('verify3: once its record is gone (expired, deleted, a lost volume), a holder of a public link cannot put its own address under the id; the opener refuses it', async () => {
    const mine = shortLinkSecrets(WALLET, 'address=mine');
    const { id, key } = shortLinkKeys(mine.s);
    // the holder knows s, so the id and the key, and r from the blob it opened while the record lived
    const forge = (payload: string, r: Uint8Array | null) => {
      const p = utf8(payload);
      const padded = new Uint8Array(SHORT_LINK_PAYLOAD_BYTES);
      padded.set(concat(Uint8Array.of(p.length & 0xff, p.length >> 8), r ?? new Uint8Array(0), p));
      const nonce = rb(24);
      return concat(Uint8Array.of(1), nonce, xchacha20poly1305(key, nonce, concat(utf8('P01/v2/short-link/blob'), Uint8Array.of(1), id)).encrypt(padded));
    };
    const opened = async (blob: Uint8Array) => {
      const { links } = store();
      // nothing lives under the id: the worker cannot tell the holder from the owner
      expect(await links.apply(encodeLinkPut({ s: mine.s, owner: rb(32), blob }))).toBe('stored');
      const client = shortLinkClient({ origin: 'https://styx.cash', post: null, read: async (s) => links.get(toHex(shortLinkKeys(s).id)) });
      return client.open(mine.s);
    };
    // anti-vacuity: the forger seals as the wallet does, so the owner's own payload opens
    expect(await opened(forge('address=mine', mine.r))).toEqual({ payload: 'address=mine' });
    for (const blob of [
      forge('address=theirs', null),
      forge('address=theirs', rb(32)),
      forge('address=theirs', mine.r),
      sealShortLink(mine.s, 'address=theirs', platformCsprng, mine.r),
    ]) expect(await opened(blob)).toEqual({ error: 'gone' });
  });

  it('after the wallet\'s own delete of a done link, a holder re-puts its address under the id: stored, and opened to nothing', async () => {
    const { links } = store();
    const client = shortLinkClient({ origin: 'https://styx.cash', post: (b) => links.apply(b), read: async (s) => links.get(toHex(shortLinkKeys(s).id)) });
    const mine = shortLinkSecrets(WALLET, shortLinkPayload('request', REQUEST));
    expect(await client.share({ kind: 'request', text: REQUEST, secrets: mine })).not.toBeNull();
    expect(await client.remove(mine)).toBe('deleted');
    const holder = { s: mine.s, owner: rb(32), r: mine.r };
    expect(await links.apply(encodeLinkPut({ s: holder.s, owner: holder.owner, blob: sealShortLink(holder.s, 'address=theirs', platformCsprng, holder.r) }))).toBe('stored');
    expect(await client.open(mine.s)).toEqual({ error: 'gone' });
  });

  it('one lifetime for every kind (400 days from the owner\'s last put): neither the put nor the record tells the kind', async () => {
    const t = 1_800_000_000_000;
    const { kv, links } = store({ now: () => t });
    const bodies: Uint8Array[] = [];
    for (const [k, text] of KINDS) {
      const { s, owner } = shortLinkSecrets(WALLET, shortLinkPayload(k, text));
      bodies.push(put(s, owner, shortLinkPayload(k, text)));
      expect(await links.apply(bodies[bodies.length - 1])).toBe('stored');
    }
    // the puts: one size, the same op byte, and no lifetime field at all (op | id | owner | blob)
    expect(new Set(bodies.map((b) => b.length))).toEqual(new Set([LINK_BODY_BYTES]));
    expect(new Set(bodies.map((b) => b[0])).size).toBe(1);
    for (const b of bodies) expect(Object.keys(decodeLinkBody(b)!).sort()).toEqual(['blob', 'id', 'op', 'owner']);
    const records = [...kv.m.values()];
    expect(new Set(records.map((r) => r.length))).toEqual(new Set([LINK_RECORD_BYTES]));
    expect(new Set(records.map((r) => toHex(r.subarray(0, 9))))).toHaveProperty('size', 1);
    expect(Number(Buffer.from(records[0]).readBigUInt64LE(1))).toBe(t / 1000 + SHORT_LINK_TTL_SECONDS);
    expect(SHORT_LINK_TTL_SECONDS).toBe(400 * 86_400);
  });

  it('expiry: a read after it finds nothing, the sweep and a restart drop it; the owner\'s put renews it', async () => {
    let t = 1_800_000_000_000;
    const { kv, links } = store({ now: () => t, ttlSeconds: 3_600 });
    const a = shortLinkSecrets(WALLET, 'request=a');
    const b = shortLinkSecrets(WALLET, 'request=b');
    expect(await links.apply(put(a.s, a.owner, 'request=a', a.r))).toBe('stored');
    t += 1_800_000;
    expect(await links.apply(put(b.s, b.owner, 'request=b', b.r))).toBe('stored');
    t += 1_800_000;
    expect(openShortLink(a.s, await links.get(toHex(shortLinkKeys(a.s).id)))).toBeNull();
    expect(openShortLink(b.s, await links.get(toHex(shortLinkKeys(b.s).id)))).toBe('request=b');
    t += 1_800_000;
    expect(await links.sweep()).toBe(1);
    expect([...kv.m.keys()].filter((k) => /^[0-9a-f]{32}$/.test(k))).toHaveLength(0);
    expect(await links.apply(put(a.s, a.owner, 'request=a', a.r))).toBe('stored');
    t += 3_000_000;
    expect(await links.apply(put(a.s, a.owner, 'request=a', a.r))).toBe('renewed');
    t += 3_000_000;
    expect(openShortLink(a.s, await links.get(toHex(shortLinkKeys(a.s).id)))).toBe('request=a');
    expect(await createLinkStore({ store: kv, now: () => t, ttlSeconds: 3_600 }).load()).toBe(1);
    t += 3_600_000;
    expect(await createLinkStore({ store: kv, now: () => t, ttlSeconds: 3_600 }).load()).toBe(0);
    expect([...kv.m.keys()].filter((k) => /^[0-9a-f]{32}$/.test(k))).toHaveLength(0);
  });

  it('verify3 F3: a put, a renewal, a delete and a refused body each answer 64 bytes after the submission delay (250 ms)', async () => {
    const { links } = store();
    const { s, owner } = shortLinkSecrets(WALLET, 'request=abc');
    expect(ACK_DELAY_MS).toBe(250);
    for (const [body, outcome] of [[put(s, owner), 1], [put(s, owner), 2], [encodeLinkDelete({ s, owner }), 3], [new Uint8Array(7), 0]] as const) {
      const t0 = performance.now();
      const r = await handleLinkPost(links, { method: 'POST', body });
      // a timer may fire up to a millisecond early on some platforms; never 250 ms early
      expect(performance.now() - t0).toBeGreaterThanOrEqual(ACK_DELAY_MS - 2);
      expect((r.body as Uint8Array).length).toBe(ACK_BYTES);
      expect((r.body as Uint8Array)[0]).toBe(outcome);
    }
  });

  it('caps: live links and writes per hour, all callers together; malformed bodies refused', async () => {
    let t = 1_800_000_000_000;
    const { links } = store({ now: () => t, maxLinks: 2, writesPerHour: 4 });
    expect(await links.apply(put(rb(32), rb(32)))).toBe('stored');
    expect(await links.apply(put(rb(32), rb(32)))).toBe('stored');
    expect(await links.apply(put(rb(32), rb(32)))).toBe('full');
    expect(await links.apply(put(rb(32), rb(32)))).toBe('full');
    expect(await links.apply(put(rb(32), rb(32)))).toBe('busy');
    t += 3_600_000;
    expect(await links.apply(new Uint8Array(LINK_BODY_BYTES))).toBe('refused');
    expect(await links.apply(put(rb(32), rb(32)).slice(1))).toBe('refused');
    expect(decodeLinkBody(new Uint8Array(10))).toBeNull();
  });
});

describe('over the sealed routes (a worker over sockets, the relay as a recording fetch)', () => {
  let server: Server | null = null;
  afterEach(() => { server?.close(); server = null; });

  async function world(o: { now?: () => number; ttlSeconds?: number } = {}) {
    const gw = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
    const kv = new MemoryStore();
    const inner = createLinkStore({ store: kv, now: o.now, ttlSeconds: o.ttlSeconds });
    // what the worker's store receives: every body and every id asked
    const workerSaw: Uint8Array[] = [];
    const links: LinkStore = { ...inner, apply: async (b) => { workerSaw.push(b); return inner.apply(b); }, get: async (id) => { workerSaw.push(utf8(id)); return inner.get(id); } };
    let relayerCalls = 0;
    const relayer = { submit: async () => { relayerCalls++; return rb(64); }, status: () => ({ state: 'unknown' }) } as unknown as Relayer;
    const pow = createPowGate({ secret: rb(32), baseBits: 6, maxBits: 6 });
    let upstream = 0;
    server = createRelayerHttpServer({
      relayer, submitterKey: new Uint8Array(32), gateway: gw, ipMode: 'none', maxBodyBytes: SUBMISSION_BYTES + 4_096, requestTimeoutMs: 5_000,
      headersTimeoutMs: 2_000, maxConnections: 64, pow, links,
      read: { upstream: async () => { upstream++; return { status: 200, body: '{"jsonrpc":"2.0","id":1,"result":1}' }; }, guard: createReadGuard(), relayToken: null },
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    // the relay's view: every byte in and out, per path
    const relaySaw: { path: string; req: Uint8Array; res: Uint8Array }[] = [];
    const relay: FetchLike = async (url, init) => {
      const r = await fetch(url, { method: init?.method, body: init?.body ? init.body.slice().buffer : undefined, headers: init?.headers });
      const res = new Uint8Array(await r.arrayBuffer());
      relaySaw.push({ path: new URL(url).pathname, req: init?.body ?? new Uint8Array(0), res });
      return { ok: r.ok, status: r.status, arrayBuffer: async () => res.slice().buffer, json: async () => JSON.parse(Buffer.from(res).toString()) };
    };
    const route = (p: string) => ({ relayUrl: `${base}${p}`, keyConfig: gw.config, pin: keyConfigPin(gw.config), authority: 'styx.test' });
    const solver = async (ch: Parameters<typeof solvePow>[0], b: Uint8Array) => solvePow(ch, b).header;
    const client = shortLinkClient({
      origin: 'https://styx.cash',
      post: sealedLinkPoster(route('/api/v2/ohttp'), powFetch(relay, solver)),
      read: sealedLinkReader(ohttpReader(route('/api/v2/ohttp-read'), relay)),
    });
    const submitter = ohttpRelayer(route('/api/v2/ohttp'), powFetch(relay, solver));
    return { base, kv, client, relaySaw, workerSaw, submitter, upstream: () => upstream, relayerCalls: () => relayerCalls };
  }

  it('round trip for each kind; neither the relay nor the worker ever receives s, the key or the long link', async () => {
    const w = await world();
    for (const [kind, text] of KINDS) {
      const secrets = shortLinkSecrets(WALLET, shortLinkPayload(kind, text));
      const url = await w.client.share({ kind, text, secrets });
      expect(url).toBe(shortLinkUrl('https://styx.cash', secrets.s));
      expect(await w.client.open(readShortLink(url!)!)).toEqual({ payload: shortLinkPayload(kind, text) });
      const { key } = shortLinkKeys(secrets.s);
      const longLink = utf8(text);
      const stored = [...w.kv.m.values()];
      for (const seen of [...w.relaySaw.flatMap((x) => [x.req, x.res]), ...w.workerSaw, ...stored]) {
        expect(holds(seen, secrets.s)).toBe(false);
        expect(holds(seen, key)).toBe(false);
        expect(holds(seen, longLink)).toBe(false);
        expect(holds(seen, utf8(base64url(secrets.s)))).toBe(false);
      }
    }
    expect(w.upstream()).toBe(0);
    expect(w.relayerCalls()).toBe(0);
  });

  it('a put leaves and comes back at the size of a payment submission; a read answers one size for found, missing and expired', async () => {
    let t = Date.now();
    const w = await world({ now: () => t, ttlSeconds: 3_600 });
    await w.submitter.submit(rb(SUBMISSION_BYTES));
    const secrets = shortLinkSecrets(WALLET, shortLinkPayload('claim', CLAIM));
    expect(await w.client.share({ kind: 'claim', text: CLAIM, secrets })).not.toBeNull();
    const posts = w.relaySaw.filter((x) => x.path === '/api/v2/ohttp');
    expect(posts).toHaveLength(2);
    expect(posts[0].req.length).toBe(posts[1].req.length);
    expect(posts[0].res.length).toBe(posts[1].res.length);
    expect(await w.client.open(secrets.s)).toEqual({ payload: CLAIM });
    expect(await w.client.open(rb(32))).toEqual({ error: 'gone' });
    t += 3_600_001;
    expect(await w.client.open(secrets.s)).toEqual({ error: 'gone' });
    const reads = w.relaySaw.filter((x) => x.path === '/api/v2/ohttp-read');
    expect(reads).toHaveLength(3);
    expect(new Set(reads.map((x) => x.req.length)).size).toBe(1);
    expect(new Set(reads.map((x) => x.res.length)).size).toBe(1);
  });

  it('a put without its proof of work is refused before the store; the owner deletes through the same route', async () => {
    const w = await world();
    const secrets = shortLinkSecrets(WALLET, shortLinkPayload('request', REQUEST));
    const raw = await fetch(`${w.base}/api/v2/ohttp`, { method: 'POST', body: rb(4_000).buffer as ArrayBuffer });
    expect(raw.status).toBe(428);
    const bad = await fetch(`${w.base}/api/v2/ohttp`, { method: 'POST', body: rb(4_000).buffer as ArrayBuffer, headers: { [POW_HEADER]: '1.00' } });
    expect(bad.status).toBe(428);
    expect(w.workerSaw).toHaveLength(0);
    expect(await w.client.share({ kind: 'request', text: REQUEST, secrets })).not.toBeNull();
    expect(await w.client.remove({ s: secrets.s, owner: shortLinkKeys(secrets.s).key })).toBe('taken');
    expect(await w.client.remove(secrets)).toBe('deleted');
    expect(await w.client.open(secrets.s)).toEqual({ error: 'gone' });
  });

  it('without a sealed route nothing is sent: no short link is made, none is opened', async () => {
    const c = shortLinkClient({ origin: 'https://styx.cash', post: null, read: null });
    expect(await c.share({ kind: 'request', text: REQUEST, secrets: shortLinkSecrets(WALLET, 'request=x') })).toBeNull();
    expect(await c.open(rb(32))).toEqual({ error: 'unreachable' });
  });
});

describe('F10: the store generation, learned from answers every wallet already gets', () => {
  it('drawn at the first load, kept across a restart, new with a lost store; carried in the put and delete acknowledgment', async () => {
    const kv = new MemoryStore();
    const a = createLinkStore({ store: kv });
    expect(a.generation()).toBeNull();
    await a.load();
    const g = a.generation()!;
    expect(g).toMatch(/^[0-9a-f]{32}$/);
    const again = createLinkStore({ store: kv });
    await again.load();
    expect(again.generation()).toBe(g);
    const lost = createLinkStore({ store: new MemoryStore() });
    await lost.load();
    expect(lost.generation()).not.toBe(g);
    // the generation is no link: the index and the sweep never count it
    expect(again.size()).toBe(0);
    const { s, owner } = shortLinkSecrets(WALLET, 'request=abc');
    for (const body of [encodeLinkPut({ s, owner, blob: sealShortLink(s, 'request=abc', platformCsprng, shortLinkSecrets(WALLET, 'request=abc').r) }), encodeLinkDelete({ s, owner })]) {
      const ack = (await handleLinkPost(again, { method: 'POST', body }, 0)).body as Uint8Array;
      expect(ack).toHaveLength(ACK_BYTES);
      expect(toHex(ack.subarray(1, 17))).toBe(g);
      expect(ack.subarray(17).every((x) => x === 0)).toBe(true);
    }
  });

  it('every sealed read answer carries it in its padding, and every answer keeps the size it had without it', async () => {
    const gw = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
    const links = createLinkStore({ store: new MemoryStore() });
    await links.load();
    // the same store before its generation exists: every answer the same, only the generation missing
    const bare = createLinkStore({ store: new MemoryStore() });
    const route = { relayUrl: 'https://styx.example/api/v2/ohttp-read', keyConfig: gw.config, pin: keyConfigPin(gw.config), authority: 'styx.example' };
    // upstream answers of every size, one of them just under a bucket edge (no room for the generation there)
    let answer = '';
    const upstream = async () => ({ status: 200, body: answer });
    const run = async (withLinks: boolean) => {
      const sizes: number[] = [];
      const seen: string[] = [];
      const fetchFn: FetchLike = async (_u, init) => {
        const r = await handleOhttpRead(gw, { guard: createReadGuard(), upstream, links: withLinks ? links : bare }, init!.body!);
        const b = r.body as Uint8Array;
        sizes.push(b.length);
        return { ok: true, status: 200, arrayBuffer: async () => b.slice().buffer, json: async () => ({}) };
      };
      const reader = ohttpReader(route, fetchFn, undefined, { onGeneration: (g) => seen.push(g) });
      for (const n of [10, 900, 930, 950, 1_000, 3_000, 40_000]) {
        answer = JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'x'.repeat(n) });
        await reader(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSlot' }));
      }
      await reader(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'styxJobStatus', params: ['a'.repeat(32)] }));
      await reader(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'styxLinkGet', params: ['b'.repeat(32)] }));
      return { sizes, seen };
    };
    const without = await run(false);
    const withGen = await run(true);
    expect(withGen.sizes).toEqual(without.sizes);
    expect(without.seen).toEqual([]);
    // most answers carry it; one at the edge of its bucket goes without, at the same size
    expect(withGen.seen.length).toBeGreaterThanOrEqual(7);
    expect(withGen.seen.length).toBeLessThan(9);
    expect(new Set(withGen.seen)).toEqual(new Set([links.generation()]));
  });
});

describe('F16: a new short link for an address, never the old id put again', () => {
  it('counter 0 is the derivation links already had; counter n gives another id that shares nothing with the old link, even with its opening r', () => {
    const payload = shortLinkPayload('address', ADDRESS);
    const p = utf8(payload);
    const old = shortLinkSecrets(WALLET, payload);
    // links already shared keep opening: counter 0 is the derivation of before
    const r0 = hmac(sha256, WALLET, concat(utf8('P01/v2/short-link/r'), p));
    expect(toHex(old.r)).toBe(toHex(r0));
    expect(toHex(old.s)).toBe(toHex(sha256(concat(utf8('P01/v2/short-link/s'), r0, p))));
    expect(shortLinkSecrets(WALLET, payload, 0)).toEqual(old);
    const next = shortLinkSecrets(WALLET, payload, 1);
    const later = shortLinkSecrets(WALLET, payload, 2);
    const ids = [old, next, later].map((x) => toHex(shortLinkKeys(x.s).id));
    expect(new Set(ids).size).toBe(3);
    // what a holder of the old public link knows: s, the id, the key, r (in the blob) and the payload; none of it
    // gives the new link (it needs the wallet's key), and no 8-byte window is shared
    const known = [old.s, old.r, shortLinkKeys(old.s).id, shortLinkKeys(old.s).key, p];
    for (const x of [next, later]) {
      for (const secret of [x.s, x.r, x.owner, shortLinkKeys(x.s).id, shortLinkKeys(x.s).key]) for (const k of known) expect(holds(k, secret.subarray(0, 16)) || holds(secret, k.subarray(0, 16))).toBe(false);
      for (const l of ['s', 'r', 'owner', 'id', 'key', 'counter']) {
        const info = utf8(`P01/v2/short-link/${l}`);
        for (const k of [old.s, old.r]) expect(toHex(hmac(sha256, k, concat(info, p)))).not.toBe(toHex(x.s));
      }
    }
    expect(() => shortLinkSecrets(WALLET, payload, -1)).toThrow(/counter/);
  });
});
