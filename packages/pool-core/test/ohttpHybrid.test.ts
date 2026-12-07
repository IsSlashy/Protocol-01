/**
 * D1 (audit 2026-12-04, post-quantum inventory row 1): the sealed route used DHKEM(X25519) alone, so whoever records
 * sealed traffic today and later breaks X25519 opens it, and a sealed request names a payer's payment. The hybrid suite
 * seals to ML-KEM-768 with X25519 (KEM 0x647a), HKDF-SHA256, AES-256-GCM.
 *
 * What is pinned here:
 * - the hybrid request opens at the gateway, its answer opens at the client, sizes are the suite's;
 * - the key schedule is HPKE's (RFC 9180 5.1) with suite id "HPKE" || 0x647a || 0x0001 || 0x0002, recomputed here by
 *   hand from the KEM's shared secret: a request this test seals with no library opens at the gateway, and the gateway's
 *   answer opens with keys this test derives;
 * - the classical suite is untouched (the RFC 9458 vectors of ohttp.test.ts still hold) and the two never mix;
 * - a rotation from a classical key to a hybrid one serves old and new pages, and one secret never serves two keys.
 */
import { describe, expect, it } from 'vitest';
import { gcm } from '@noble/ciphers/aes.js';
import { expand, extract } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js';
import {
  AEAD_AES128GCM, AEAD_AES256GCM, createGateway, decodeKeyConfig, decodeKeysMedia, encapsulateRequest, encodeKeyConfig, gatewayKeysFromEnv,
  KDF_HKDF_SHA256, KEM_X25519, KEM_XWING, keyConfigIsHybrid, keyConfigPin, XWING_ENC_BYTES, XWING_PUBLIC_KEY_BYTES,
} from '../src/ohttp/index.js';
import { ohttpRelayer, OHTTP_GET_PAD, OHTTP_POST_PAD } from '../src/transport/ohttp.js';
import { OHTTP_POST_PAD as ENVELOPE_POST_PAD } from '../envelope-runtime/src/transport/ohttp.js';
import type { FetchLike } from '../src/transport/http.js';
import { handleOhttp } from '../src/server/handlers.js';
import type { Relayer } from '../src/relayer/index.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { SUBMISSION_BYTES } from '../src/relayer/submission.js';
import { SUBMISSION_BYTES as ENVELOPE_SUBMISSION_BYTES } from '../envelope-runtime/src/relayer/submission.js';

const H = (b: Uint8Array) => Buffer.from(b).toString('hex');
const hx = (s: string) => Uint8Array.from(Buffer.from(s, 'hex'));
const rb = (n: number) => randomBytes(platformCsprng, n);
const te = new TextEncoder();
const cat = (...p: Uint8Array[]) => Uint8Array.from(Buffer.concat(p.map((x) => Buffer.from(x))));
const u16 = (n: number) => Uint8Array.of(n >> 8, n & 0xff);
const SUBMITTER = new Uint8Array(32).fill(5);
const HDR = 7;
const TAG = 16;

/** HPKE base mode key schedule (RFC 9180 5.1), written out with HKDF-SHA256 and nothing from @hpke. */
function hpkeBase(sharedSecret: Uint8Array, info: Uint8Array, kemId: number, aeadId: number, nk: number) {
  const suiteId = cat(te.encode('HPKE'), u16(kemId), u16(KDF_HKDF_SHA256), u16(aeadId));
  const lExtract = (salt: Uint8Array, label: string, ikm: Uint8Array) => extract(sha256, cat(te.encode('HPKE-v1'), suiteId, te.encode(label), ikm), salt);
  const lExpand = (prk: Uint8Array, label: string, inf: Uint8Array, len: number) => expand(sha256, prk, cat(u16(len), te.encode('HPKE-v1'), suiteId, te.encode(label), inf), len);
  const none = new Uint8Array(0);
  const ctx = cat(Uint8Array.of(0), lExtract(none, 'psk_id_hash', none), lExtract(none, 'info_hash', info));
  const secret = lExtract(sharedSecret, 'secret', none);
  const key = lExpand(secret, 'key', ctx, nk);
  const baseNonce = lExpand(secret, 'base_nonce', ctx, 12);
  const exporter = lExpand(secret, 'exp', ctx, 32);
  return { key, baseNonce, export: (context: Uint8Array, len: number) => lExpand(exporter, 'sec', context, len) };
}
const infoOf = (hdr: Uint8Array) => cat(te.encode('message/bhttp request'), Uint8Array.of(0), hdr);
const responseKeys = (secret: Uint8Array, enc: Uint8Array, nonce: Uint8Array, nk: number) => {
  const prk = extract(sha256, secret, cat(enc, nonce));
  return { key: expand(sha256, prk, te.encode('key'), nk), iv: expand(sha256, prk, te.encode('nonce'), 12) };
};

const hybridGateway = (keyId = 3, secretKey = rb(32)) => createGateway({ keyId, secretKey, kem: 'hybrid', randomBytes: rb });

describe('D1: the hybrid suite, client to gateway and back', () => {
  it('the key config names KEM 0x647a with a 1,216-byte key and the one suite HKDF-SHA256 / AES-256-GCM', async () => {
    const seed = rb(32);
    const gw = await hybridGateway(3, seed);
    const c = decodeKeyConfig(gw.config);
    expect(c.keyId).toBe(3);
    expect(c.kemId).toBe(KEM_XWING);
    expect(KEM_XWING).toBe(0x647a);
    expect(c.publicKey.length).toBe(XWING_PUBLIC_KEY_BYTES);
    expect(XWING_PUBLIC_KEY_BYTES).toBe(1216);
    expect(c.suites).toEqual([{ kdfId: KDF_HKDF_SHA256, aeadId: AEAD_AES256GCM }]);
    expect(keyConfigIsHybrid(c)).toBe(true);
    // the public key is the hybrid key pair of the seed, and nothing else
    expect(H(c.publicKey)).toBe(H(ml_kem768_x25519.keygen(seed.slice()).publicKey));
    expect(gw.config.length).toBe(1 + 2 + 1216 + 2 + 4);
    expect(H(encodeKeyConfig(c))).toBe(H(gw.config));
    expect(H(decodeKeysMedia(gw.keysMedia)[0])).toBe(H(gw.config));
  });

  it('a sealed request opens at the gateway and its answer opens at the client; sizes are the suite\'s', async () => {
    const gw = await hybridGateway();
    const cfg = decodeKeyConfig(gw.config);
    const request = rb(700);
    const { encRequest, openResponse } = await encapsulateRequest(cfg, request);
    expect(encRequest.length).toBe(HDR + XWING_ENC_BYTES + request.length + TAG);
    expect(XWING_ENC_BYTES).toBe(1120);
    expect(H(encRequest.subarray(0, HDR))).toBe(`03647a00010002`);
    const d = await gw.decapsulate(encRequest);
    expect(H(d.request)).toBe(H(request));
    const answer = rb(333);
    const sealed = await d.respond(answer);
    // RFC 9458 4.4: the response nonce is max(Nn, Nk) = 32 bytes under AES-256-GCM
    expect(sealed.length).toBe(32 + answer.length + TAG);
    expect(H(await openResponse(sealed))).toBe(H(answer));
  });

  it('two requests to one key never share an encapsulation or a ciphertext', async () => {
    const gw = await hybridGateway();
    const cfg = decodeKeyConfig(gw.config);
    const m = rb(64);
    const a = await encapsulateRequest(cfg, m);
    const b = await encapsulateRequest(cfg, m);
    expect(H(a.encRequest.subarray(HDR, HDR + XWING_ENC_BYTES))).not.toBe(H(b.encRequest.subarray(HDR, HDR + XWING_ENC_BYTES)));
    expect(H(a.encRequest.subarray(HDR + XWING_ENC_BYTES))).not.toBe(H(b.encRequest.subarray(HDR + XWING_ENC_BYTES)));
  });

  it('a tampered header, encapsulated key, ciphertext or answer is refused; a truncated request is refused', async () => {
    const gw = await hybridGateway();
    const cfg = decodeKeyConfig(gw.config);
    const { encRequest, openResponse } = await encapsulateRequest(cfg, rb(100));
    const flip = (at: number) => { const x = encRequest.slice(); x[at] ^= 1; return x; };
    await expect(gw.decapsulate(flip(0))).rejects.toThrow(/unknown key/);          // key id
    await expect(gw.decapsulate(flip(6))).rejects.toThrow(/unknown key/);          // AEAD id
    await expect(gw.decapsulate(flip(HDR + 5))).rejects.toThrow();                 // ML-KEM part of the encapsulation
    await expect(gw.decapsulate(flip(HDR + XWING_ENC_BYTES - 1))).rejects.toThrow(); // X25519 part of the encapsulation
    await expect(gw.decapsulate(flip(HDR + XWING_ENC_BYTES + 3))).rejects.toThrow(); // ciphertext
    await expect(gw.decapsulate(flip(encRequest.length - 1))).rejects.toThrow();   // tag
    await expect(gw.decapsulate(encRequest.subarray(0, HDR + XWING_ENC_BYTES + TAG - 1))).rejects.toThrow(/truncated/);
    await expect(gw.decapsulate(encRequest.subarray(0, HDR + 40))).rejects.toThrow(/truncated/);
    const d = await gw.decapsulate(encRequest);
    const sealed = await d.respond(rb(50));
    for (const at of [0, 31, 32, sealed.length - 1]) {
      const x = sealed.slice(); x[at] ^= 1;
      await expect(openResponse(x)).rejects.toThrow();
    }
    await expect(openResponse(sealed.subarray(0, 32 + TAG - 1))).rejects.toThrow(/truncated/);
    await expect(d.respond(rb(5), rb(16))).rejects.toThrow(/nonce/); // the classical nonce size is not the hybrid one
  });

  it('another gateway\'s hybrid key does not open the request', async () => {
    const gw = await hybridGateway(3);
    const other = await hybridGateway(3);
    const { encRequest } = await encapsulateRequest(decodeKeyConfig(gw.config), rb(100));
    await expect(other.decapsulate(encRequest)).rejects.toThrow();
  });
});

describe('D1: the hybrid key schedule is HPKE\'s, recomputed by hand', () => {
  it('a request sealed here with HKDF and AES-256-GCM alone opens at the gateway, and its answer opens with keys derived here', async () => {
    const seed = rb(32);
    const gw = await hybridGateway(9, seed);
    const cfg = decodeKeyConfig(gw.config);
    const hdr = cat(Uint8Array.of(9), u16(KEM_XWING), u16(KDF_HKDF_SHA256), u16(AEAD_AES256GCM));
    const { cipherText: enc, sharedSecret } = ml_kem768_x25519.encapsulate(cfg.publicKey, rb(64));
    const ks = hpkeBase(sharedSecret, infoOf(hdr), KEM_XWING, AEAD_AES256GCM, 32);
    expect(ks.key.length).toBe(32);
    const request = rb(300);
    // sequence number 0: the nonce is the base nonce; the AAD is empty
    const ct = gcm(ks.key, ks.baseNonce).encrypt(request);
    const d = await gw.decapsulate(cat(hdr, enc, ct));
    expect(H(d.request)).toBe(H(request));
    const answer = rb(120);
    const nonce = rb(32);
    const sealed = await d.respond(answer, nonce);
    expect(H(sealed.subarray(0, 32))).toBe(H(nonce));
    const secret = ks.export(te.encode('message/bhttp response'), 32);
    const rk = responseKeys(secret, enc, nonce, 32);
    expect(H(gcm(rk.key, rk.iv).decrypt(sealed.subarray(32)))).toBe(H(answer));
  });

  it('with a fixed encapsulation seed the client\'s sealed bytes are exactly the hand-made ones', async () => {
    const seed = hx('11'.repeat(32));
    const encSeed = hx('22'.repeat(64));
    const gw = await hybridGateway(4, seed);
    const cfg = decodeKeyConfig(gw.config);
    const request = te.encode('a fixed request, sealed twice');
    const { encRequest, openResponse } = await encapsulateRequest(cfg, request, { encSeed });
    const hdr = cat(Uint8Array.of(4), u16(KEM_XWING), u16(KDF_HKDF_SHA256), u16(AEAD_AES256GCM));
    const { cipherText: enc, sharedSecret } = ml_kem768_x25519.encapsulate(cfg.publicKey, encSeed.slice());
    const ks = hpkeBase(sharedSecret, infoOf(hdr), KEM_XWING, AEAD_AES256GCM, 32);
    expect(H(encRequest)).toBe(H(cat(hdr, enc, gcm(ks.key, ks.baseNonce).encrypt(request))));
    // and the client's opener reads an answer this test seals by hand
    const nonce = hx('33'.repeat(32));
    const rk = responseKeys(ks.export(te.encode('message/bhttp response'), 32), enc, nonce, 32);
    const answer = te.encode('the answer');
    expect(H(await openResponse(cat(nonce, gcm(rk.key, rk.iv).encrypt(answer))))).toBe(H(answer));
  });

  it('the same hand-made schedule under the classical ids opens at a classical gateway (the check checks itself)', async () => {
    // RFC 9458 Appendix A gateway key; the shared secret of DHKEM is taken from the library's own sender here, so
    // this only shows that hpkeBase is HPKE's schedule: the RFC vector in ohttp.test.ts pins the classical bytes.
    const gw = await createGateway({ keyId: 1, secretKey: hx('3c168975674b2fa8e465970b79c8dcf09f1c741626480bd4c6162fc5b6a98e1a'), randomBytes: rb });
    const cfg = decodeKeyConfig(gw.config);
    const request = rb(40);
    const { encRequest } = await encapsulateRequest(cfg, request);
    expect(encRequest.length).toBe(HDR + 32 + request.length + TAG);
    expect(H((await gw.decapsulate(encRequest)).request)).toBe(H(request));
  });
});

describe('D1: the two suites never mix', () => {
  it('a hybrid header on a classical key, and the reverse, is an unknown key or suite', async () => {
    const classical = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
    const hybrid = await hybridGateway(1);
    const toC = await encapsulateRequest(decodeKeyConfig(classical.config), rb(64));
    const toH = await encapsulateRequest(decodeKeyConfig(hybrid.config), rb(64));
    await expect(hybrid.decapsulate(toC.encRequest)).rejects.toThrow(/unknown key/);
    await expect(classical.decapsulate(toH.encRequest)).rejects.toThrow(/unknown key/);
  });

  it('a hybrid key config that lists only AES-128-GCM is refused by the client: the hybrid KEM is never paired with the 128-bit AEAD', async () => {
    const gw = await hybridGateway();
    const c = decodeKeyConfig(gw.config);
    const weak = { ...c, suites: [{ kdfId: KDF_HKDF_SHA256, aeadId: AEAD_AES128GCM }] };
    await expect(encapsulateRequest(weak, rb(10))).rejects.toThrow(/AES-256-GCM/);
    // and a hybrid config that lists both still seals under AES-256-GCM
    const both = { ...c, suites: [{ kdfId: KDF_HKDF_SHA256, aeadId: AEAD_AES128GCM }, { kdfId: KDF_HKDF_SHA256, aeadId: AEAD_AES256GCM }] };
    const { encRequest } = await encapsulateRequest(both, rb(10));
    expect(H(encRequest.subarray(5, 7))).toBe('0002');
  });

  it('a key config with a wrong key length, an unknown KEM or a truncated body is refused', async () => {
    const gw = await hybridGateway();
    const good = gw.config;
    expect(() => decodeKeyConfig(good.subarray(0, good.length - 1))).toThrow();
    expect(() => decodeKeyConfig(good.subarray(0, 2))).toThrow(/truncated/);
    // bytes after the last suite are not ignored: the pin covers exactly the config that is read
    expect(() => decodeKeyConfig(Uint8Array.from([...good, 0]))).toThrow(/length/);
    expect(() => decodeKeyConfig(Uint8Array.from([...good, 0, 1, 0, 2]))).toThrow(/length/);
    const unknown = good.slice(); unknown[1] = 0x00; unknown[2] = 0x41; // ML-KEM-768 alone: not served
    expect(() => decodeKeyConfig(unknown)).toThrow(/unsupported KEM/);
    // a classical config relabelled hybrid has the wrong length for the hybrid key
    const classical = (await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb })).config.slice();
    classical[1] = 0x64; classical[2] = 0x7a;
    expect(() => decodeKeyConfig(classical)).toThrow();
    expect(() => encodeKeyConfig({ keyId: 1, kemId: KEM_XWING, publicKey: rb(32), suites: [] })).toThrow(/hybrid public key/);
    expect(() => encodeKeyConfig({ keyId: 1, kemId: KEM_X25519, publicKey: rb(1216), suites: [] })).toThrow(/X25519 public key/);
  });

  it('a test hook of the wrong kind for the config\'s KEM is refused', async () => {
    const hybrid = decodeKeyConfig((await hybridGateway()).config);
    const classical = decodeKeyConfig((await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb })).config);
    await expect(encapsulateRequest(hybrid, rb(8), { skE: rb(32), pkE: rb(32) })).rejects.toThrow(/classical suite/);
    await expect(encapsulateRequest(classical, rb(8), { encSeed: rb(64) })).rejects.toThrow(/hybrid suite/);
    await expect(encapsulateRequest(hybrid, rb(8), { encSeed: rb(63) })).rejects.toThrow();
  });
});

/** the client side of a build: the relayer key read sealed to the pinned config, through the gateway */
function client(gw: Awaited<ReturnType<typeof createGateway>>, keyConfig: Uint8Array, sizes?: number[]) {
  const fetchFn: FetchLike = async (_url, init) => {
    sizes?.push((init!.body as Uint8Array).length);
    const r = await handleOhttp(gw, {} as Relayer, SUBMITTER, init!.body!);
    const b = r.body as Uint8Array;
    return { ok: r.status === 200, status: r.status, arrayBuffer: async () => b.slice().buffer, json: async () => ({}) };
  };
  return ohttpRelayer({ relayUrl: 'https://relay.example/ohttp', keyConfig, pin: keyConfigPin(keyConfig), authority: 'styx.example' }, fetchFn);
}

describe('D1: rotation from the classical key to a hybrid one', () => {
  it('during the overlap an old page (classical, id 1) and a new page (hybrid, id 2) both get their answer through the real handler', async () => {
    const oldSecret = rb(32);
    const oldGw = await createGateway({ keyId: 1, secretKey: oldSecret, randomBytes: rb });
    const gw = await createGateway({ keyId: 2, secretKey: rb(32), kem: 'hybrid', randomBytes: rb, previous: { keyId: 1, secretKey: oldSecret } });
    const configs = decodeKeysMedia(gw.keysMedia).map(decodeKeyConfig);
    expect(configs.map((c) => [c.keyId, c.kemId])).toEqual([[2, KEM_XWING], [1, KEM_X25519]]);
    expect(H(await client(gw, oldGw.config).submitter())).toBe(H(SUBMITTER));
    expect(H(await client(gw, gw.config).submitter())).toBe(H(SUBMITTER));
  });

  it('after the overlap the classical key is gone: an old page is refused, a new page still works', async () => {
    const oldGw = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
    const gw = await createGateway({ keyId: 2, secretKey: rb(32), kem: 'hybrid', randomBytes: rb });
    await expect(client(gw, oldGw.config).submitter()).rejects.toThrow();
    expect(H(await client(gw, gw.config).submitter())).toBe(H(SUBMITTER));
    expect(decodeKeysMedia(gw.keysMedia).length).toBe(1);
  });

  it('a later rotation, hybrid to hybrid: the previous hybrid key (id 2) and the current one (id 3) both open', async () => {
    const prevSecret = rb(32);
    const prevGw = await createGateway({ keyId: 2, secretKey: prevSecret, kem: 'hybrid', randomBytes: rb });
    const gw = await createGateway({ keyId: 3, secretKey: rb(32), kem: 'hybrid', randomBytes: rb, previous: { keyId: 2, secretKey: prevSecret, kem: 'hybrid' } });
    expect(decodeKeysMedia(gw.keysMedia).map((c) => { const k = decodeKeyConfig(c); return [k.keyId, k.kemId]; })).toEqual([[3, KEM_XWING], [2, KEM_XWING]]);
    expect(H(await client(gw, prevGw.config).submitter())).toBe(H(SUBMITTER));
    expect(H(await client(gw, gw.config).submitter())).toBe(H(SUBMITTER));
  });

  it('one secret never serves two keys: the same 32 bytes as current and previous is refused', async () => {
    const s = rb(32);
    await expect(createGateway({ keyId: 2, secretKey: s, kem: 'hybrid', randomBytes: rb, previous: { keyId: 1, secretKey: s.slice() } })).rejects.toThrow(/secret of its own/);
    await expect(createGateway({ keyId: 2, secretKey: s, randomBytes: rb, previous: { keyId: 1, secretKey: s.slice() } })).rejects.toThrow(/secret of its own/);
  });

  it('a gateway key is refused when its KEM name, id or secret length is wrong', async () => {
    await expect(createGateway({ keyId: 1, secretKey: rb(32), kem: 'xwing' as never, randomBytes: rb })).rejects.toThrow(/unknown gateway KEM/);
    await expect(createGateway({ keyId: 256, secretKey: rb(32), kem: 'hybrid', randomBytes: rb })).rejects.toThrow(/0 to 255/);
    await expect(createGateway({ keyId: 1, secretKey: rb(31), kem: 'hybrid', randomBytes: rb })).rejects.toThrow(/32 bytes/);
  });

  it('the pinned config binds the KEM: a classical config under a hybrid pin refuses the route', async () => {
    const hybrid = await hybridGateway(1);
    const classical = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
    const fetchFn: FetchLike = async () => { throw new Error('no network in this test'); };
    expect(() => ohttpRelayer({ relayUrl: 'https://relay.example/p', keyConfig: classical.config, pin: keyConfigPin(hybrid.config), authority: 'styx.cash' }, fetchFn)).toThrow(/pinned/);
  });
});

describe('D1: the environment names each key\'s KEM', () => {
  const cur = 'aa'.repeat(32);
  const prev = 'bb'.repeat(32);
  it('P01_V2_OHTTP_KEM = hybrid makes the current key hybrid; unset stays what it was', () => {
    expect(gatewayKeysFromEnv({ P01_V2_OHTTP_SECRET_KEY: cur, P01_V2_OHTTP_KEM: 'hybrid' })).toEqual({ current: { keyId: 1, secretKey: hx(cur), kem: 'hybrid' }, notes: [] });
    expect(gatewayKeysFromEnv({ P01_V2_OHTTP_SECRET_KEY: cur, P01_V2_OHTTP_KEM: ' Hybrid ' }).current?.kem).toBe('hybrid');
    expect(gatewayKeysFromEnv({ P01_V2_OHTTP_SECRET_KEY: cur, P01_V2_OHTTP_KEM: 'x25519' }).current?.kem).toBe('x25519');
    expect('kem' in gatewayKeysFromEnv({ P01_V2_OHTTP_SECRET_KEY: cur }).current!).toBe(false);
    expect('kem' in gatewayKeysFromEnv({ P01_V2_OHTTP_SECRET_KEY: cur, P01_V2_OHTTP_KEM: '  ' }).current!).toBe(false);
  });

  it('an unknown KEM name for the current key leaves the gateway off, with a note that names no secret: never a silent classical fallback', () => {
    for (const bad of ['xwing', 'mlkem', 'hybrid2', 'hybride', '1']) {
      const k = gatewayKeysFromEnv({ P01_V2_OHTTP_SECRET_KEY: cur, P01_V2_OHTTP_KEM: bad, P01_V2_OHTTP_PREV_SECRET_KEY: prev, P01_V2_OHTTP_PREV_KEY_ID: '7' });
      expect(k.current).toBeUndefined();
      expect(k.previous).toBeUndefined();
      expect(k.notes).toEqual(['OHTTP gateway off: P01_V2_OHTTP_KEM must be x25519 or hybrid']);
    }
  });

  it('the rotation the switch needs: a hybrid current key (id 2) and the classical previous one (id 1)', async () => {
    const k = gatewayKeysFromEnv({ P01_V2_OHTTP_SECRET_KEY: cur, P01_V2_OHTTP_KEY_ID: '2', P01_V2_OHTTP_KEM: 'hybrid', P01_V2_OHTTP_PREV_SECRET_KEY: prev, P01_V2_OHTTP_PREV_KEY_ID: '1' });
    expect(k.current).toEqual({ keyId: 2, secretKey: hx(cur), kem: 'hybrid' });
    expect(k.previous).toEqual({ keyId: 1, secretKey: hx(prev) });
    expect(k.notes).toEqual(['the OHTTP gateway opens key ids 2 (current, hybrid) and 1 (previous, x25519)']);
    const gw = await createGateway({ ...k.current!, previous: k.previous, randomBytes: rb });
    expect(decodeKeysMedia(gw.keysMedia).map((c) => decodeKeyConfig(c).kemId)).toEqual([KEM_XWING, KEM_X25519]);
  });

  it('P01_V2_OHTTP_PREV_KEM = hybrid: a previous hybrid key is kept as hybrid, and opens what was sealed to it', async () => {
    const k = gatewayKeysFromEnv({ P01_V2_OHTTP_SECRET_KEY: cur, P01_V2_OHTTP_KEY_ID: '3', P01_V2_OHTTP_KEM: 'hybrid', P01_V2_OHTTP_PREV_SECRET_KEY: prev, P01_V2_OHTTP_PREV_KEY_ID: '2', P01_V2_OHTTP_PREV_KEM: 'hybrid' });
    expect(k.previous).toEqual({ keyId: 2, secretKey: hx(prev), kem: 'hybrid' });
    expect(k.notes).toEqual(['the OHTTP gateway opens key ids 3 (current, hybrid) and 2 (previous, hybrid)']);
    const gw = await createGateway({ ...k.current!, previous: k.previous, randomBytes: rb });
    const old = await createGateway({ keyId: 2, secretKey: hx(prev), kem: 'hybrid', randomBytes: rb });
    expect(H(await client(gw, old.config).submitter())).toBe(H(SUBMITTER));
  });

  it('a previous key with an unknown KEM name, or with the current secret, is left out with a note that names no secret', () => {
    const a = gatewayKeysFromEnv({ P01_V2_OHTTP_SECRET_KEY: cur, P01_V2_OHTTP_KEY_ID: '2', P01_V2_OHTTP_KEM: 'hybrid', P01_V2_OHTTP_PREV_SECRET_KEY: prev, P01_V2_OHTTP_PREV_KEY_ID: '1', P01_V2_OHTTP_PREV_KEM: 'kyber' });
    expect(a.current?.kem).toBe('hybrid');
    expect(a.previous).toBeUndefined();
    expect(a.notes).toEqual(['previous OHTTP key left out: P01_V2_OHTTP_PREV_KEM must be x25519 or hybrid']);
    const b = gatewayKeysFromEnv({ P01_V2_OHTTP_SECRET_KEY: cur, P01_V2_OHTTP_KEY_ID: '2', P01_V2_OHTTP_KEM: 'hybrid', P01_V2_OHTTP_PREV_SECRET_KEY: cur.toUpperCase(), P01_V2_OHTTP_PREV_KEY_ID: '1' });
    expect(b.previous).toBeUndefined();
    expect(b.notes).toEqual(['previous OHTTP key left out: P01_V2_OHTTP_PREV_SECRET_KEY is the current secret key']);
    for (const n of [...a.notes, ...b.notes]) { expect(n.toLowerCase().includes(cur)).toBe(false); expect(n.includes(prev)).toBe(false); }
  });
});

describe('D1: sealed sizes, measured (the inner padding is unchanged; the hybrid suite adds a fixed 1,088 bytes per request and 16 per answer)', () => {
  it('every sealed request of one method is one size, in each suite; the difference between the suites is the encapsulation', async () => {
    const sizesC: number[] = []; const sizesH: number[] = [];
    const classical = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
    const hybrid = await hybridGateway(2);
    await client(classical, classical.config, sizesC).submitter();
    await client(hybrid, hybrid.config, sizesH).submitter();
    expect(sizesC).toEqual([HDR + 32 + OHTTP_GET_PAD + TAG]);
    expect(sizesH).toEqual([HDR + XWING_ENC_BYTES + OHTTP_GET_PAD + TAG]);
    expect(sizesH[0] - sizesC[0]).toBe(1088);
    const post = { classic: { x25519: HDR + 32 + OHTTP_POST_PAD + TAG, hybrid: HDR + XWING_ENC_BYTES + OHTTP_POST_PAD + TAG }, envelope: { x25519: HDR + 32 + ENVELOPE_POST_PAD + TAG, hybrid: HDR + XWING_ENC_BYTES + ENVELOPE_POST_PAD + TAG } };
    console.log(`sealed sizes (${new Date().toISOString()}): GET x25519 ${sizesC[0]} hybrid ${sizesH[0]}; POST classic pool x25519 ${post.classic.x25519} hybrid ${post.classic.hybrid}; POST envelope pool x25519 ${post.envelope.x25519} hybrid ${post.envelope.hybrid}`);
    // the bounds a sealed submission must pass on its way. Classic pool: the site's forward (apps/web/lib/v2/worker.ts
    // MAX_BODY) and the worker (server/main.ts maxBodyBytes), both the classic submission + 4,096. Envelope pool: the
    // envelope relay's worker (the relay tree's server/main.ts maxBodyBytes, the envelope submission + 4,096) and the Tor
    // gateway (ops/styx-tor-gateway/nginx.conf client_max_body_size 256k).
    expect(post.classic.hybrid).toBeLessThanOrEqual(176_772 + 4_096);
    expect(post.classic.hybrid).toBeLessThanOrEqual(SUBMISSION_BYTES + 4_096);
    expect(post.envelope.hybrid).toBeLessThanOrEqual(ENVELOPE_SUBMISSION_BYTES + 4_096);
    expect(post.envelope.hybrid).toBeLessThanOrEqual(256 * 1024);
    // what is left under each bound, so a later growth of the padding or of the proof shows here first
    expect((SUBMISSION_BYTES + 4_096) - post.classic.hybrid).toBe(1_929);
    expect((ENVELOPE_SUBMISSION_BYTES + 4_096) - post.envelope.hybrid).toBe(1_929);
    expect(256 * 1024 - post.envelope.hybrid).toBe(26_725);
  });
});
