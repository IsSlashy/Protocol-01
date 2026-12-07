/**
 * Oblivious HTTP (RFC 9458) for the submissions from the wallet to our relayer
 * (founder decision 2026-10-04 point 9). The client encapsulates each request
 * to the gateway's key with HPKE (RFC 9180) and posts it to an OHTTP relay,
 * which sees the client IP but not the content; our relayer runs the gateway
 * and sees the content but not the client IP.
 *
 * Two suites, chosen by the KEM the gateway's key config names:
 * - hybrid (audit 2026-12-04, PQ inventory row 1, plan step D1): KEM 0x647a,
 *   ML-KEM-768 with X25519 (`ml_kem768_x25519` of @noble/post-quantum, the
 *   primitive a Styx address already uses), HKDF-SHA256, AES-256-GCM. A
 *   recorded sealed request stays closed while either ML-KEM-768 or X25519
 *   holds.
 * - classical: DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, AES-128-GCM, as
 *   before, byte for byte. Kept for the rotation overlap and the RFC vectors.
 *
 * HPKE key schedule: @hpke/core 1.9.0 (browser and Node), with
 * @hpke/dhkem-x25519 1.8.0 for the classical KEM and the adapter below for
 * the hybrid one. The OHTTP framing and the response encapsulation (RFC 9458
 * 4.3, 4.4) are implemented here over @noble/hashes (HKDF) and @noble/ciphers
 * (AES-GCM), checked against the RFC 9458 Appendix A vectors and, for the
 * hybrid suite, against a key schedule recomputed by hand (test/ohttp.test.ts,
 * test/ohttpHybrid.test.ts).
 */
import { Aes128Gcm, Aes256Gcm, CipherSuite, HkdfSha256, type KemInterface, type RecipientContextParams, type SenderContextParams } from '@hpke/core';
import { DhkemX25519HkdfSha256 } from '@hpke/dhkem-x25519';
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js';
import { gcm } from '@noble/ciphers/aes.js';
import { expand, extract } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concat, fromHex, toHex } from '../felt';

export const KEM_X25519 = 0x0020;
/** the hybrid KEM (ML-KEM-768 with X25519), under the HPKE KEM id @hpke/common lists for X-Wing */
export const KEM_XWING = 0x647a;
export const KDF_HKDF_SHA256 = 0x0001;
export const AEAD_AES128GCM = 0x0001;
export const AEAD_AES256GCM = 0x0002;
const NN = 12;
const TAG = 16;
const HDR = 7;
const te = new TextEncoder();
export const MEDIA_REQ = 'message/ohttp-req';
export const MEDIA_RES = 'message/ohttp-res';
export const MEDIA_KEYS = 'application/ohttp-keys';

export interface KeyConfig { keyId: number; kemId: number; publicKey: Uint8Array; suites: { kdfId: number; aeadId: number }[] }

const u16 = (n: number) => Uint8Array.of(n >> 8, n & 0xff);
const rd16 = (b: Uint8Array, o: number) => (b[o] << 8) | b[o + 1];
const buf = (b: Uint8Array): ArrayBuffer => b.slice().buffer;
const bytesOf = (b: ArrayBufferLike | ArrayBufferView): Uint8Array =>
  ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b);

export const XWING_PUBLIC_KEY_BYTES = 1_216;
export const XWING_ENC_BYTES = 1_120;
const XWING_SEED = 32;
const XWING_ENC_SEED = 64;

/** A raw hybrid key in the place @hpke/core gives a CryptoKey: the library hands it back to the KEM untouched. */
class RawKey {
  readonly algorithm = { name: 'ML-KEM-768-X25519' };
  readonly extractable = true;
  readonly usages: KeyUsage[] = [];
  constructor(readonly key: Uint8Array, readonly type: 'public' | 'private') {}
}
function rawOf(k: unknown, type: 'public' | 'private', n: number): Uint8Array {
  if (!(k instanceof RawKey) || k.type !== type || k.key.length !== n) throw new Error(`ohttp: not a hybrid ${type} key`);
  return k.key;
}

/**
 * The hybrid KEM as @hpke/core expects one. HPKE takes a KEM's shared secret as it is (RFC 9180 5.1), so this is
 * the whole binding: encap and decap are @noble/post-quantum's, a private key is its 32-byte seed. Only what the
 * OHTTP code calls is served; key generation stays with the caller (the gateway's seed comes from its environment).
 */
class HybridKem implements KemInterface {
  readonly id = KEM_XWING as KemInterface['id'];
  readonly secretSize = 32;
  readonly encSize = XWING_ENC_BYTES;
  readonly publicKeySize = XWING_PUBLIC_KEY_BYTES;
  readonly privateKeySize = XWING_SEED;
  async serializePublicKey(key: CryptoKey): Promise<ArrayBuffer> { return buf(rawOf(key, 'public', XWING_PUBLIC_KEY_BYTES)); }
  async deserializePublicKey(key: ArrayBufferLike | ArrayBufferView): Promise<CryptoKey> { return this.importKey('raw', buf(bytesOf(key)), true); }
  async serializePrivateKey(key: CryptoKey): Promise<ArrayBuffer> { return buf(rawOf(key, 'private', XWING_SEED)); }
  async deserializePrivateKey(key: ArrayBufferLike | ArrayBufferView): Promise<CryptoKey> { return this.importKey('raw', buf(bytesOf(key)), false); }
  async importKey(format: 'raw' | 'jwk', key: ArrayBuffer | JsonWebKey, isPublic = true): Promise<CryptoKey> {
    if (format !== 'raw' || !(key instanceof ArrayBuffer)) throw new Error('ohttp: a hybrid key is imported raw');
    const b = new Uint8Array(key.slice(0));
    if (b.length !== (isPublic ? XWING_PUBLIC_KEY_BYTES : XWING_SEED)) throw new Error(`ohttp: hybrid ${isPublic ? 'public key is 1,216' : 'secret key is 32'} bytes`);
    return new RawKey(b, isPublic ? 'public' : 'private') as unknown as CryptoKey;
  }
  async generateKeyPair(): Promise<CryptoKeyPair> { throw new Error('ohttp: hybrid key generation is the caller\'s'); }
  async deriveKeyPair(): Promise<CryptoKeyPair> { throw new Error('ohttp: hybrid key derivation is the caller\'s'); }
  async encap(params: SenderContextParams): Promise<{ sharedSecret: ArrayBuffer; enc: ArrayBuffer }> {
    const pk = rawOf(params.recipientPublicKey, 'public', XWING_PUBLIC_KEY_BYTES);
    // `ekm` is the test hook only (a fixed 64-byte encapsulation seed); a live request draws its own from the platform
    let seed: Uint8Array | undefined;
    if (params.ekm !== undefined) {
      if (!(params.ekm instanceof ArrayBuffer) && !ArrayBuffer.isView(params.ekm)) throw new Error('ohttp: hybrid encapsulation seed');
      seed = bytesOf(params.ekm as ArrayBufferLike | ArrayBufferView).slice();
      if (seed.length !== XWING_ENC_SEED) throw new Error('ohttp: hybrid encapsulation seed is 64 bytes');
    }
    const { cipherText, sharedSecret } = seed ? ml_kem768_x25519.encapsulate(pk, seed) : ml_kem768_x25519.encapsulate(pk);
    if (cipherText.length !== XWING_ENC_BYTES || sharedSecret.length !== 32) throw new Error('ohttp: hybrid encapsulation size');
    return { sharedSecret: buf(sharedSecret), enc: buf(cipherText) };
  }
  async decap(params: RecipientContextParams): Promise<ArrayBuffer> {
    const sk = rawOf(params.recipientKey, 'private', XWING_SEED);
    const enc = bytesOf(params.enc);
    if (enc.length !== XWING_ENC_BYTES) throw new Error('ohttp: hybrid encapsulated key is 1,120 bytes');
    return buf(ml_kem768_x25519.decapsulate(enc.slice(), sk));
  }
}

/** One suite the code serves: its ids, its sizes, and its HPKE instance (built on first use). */
interface SuiteDef { kemId: number; aeadId: number; npk: number; nenc: number; nk: number; cipher(): CipherSuite }
function suiteDef(kemId: number, aeadId: number, npk: number, nenc: number, nk: number, make: () => CipherSuite): SuiteDef {
  let c: CipherSuite | null = null;
  return { kemId, aeadId, npk, nenc, nk, cipher: () => (c ??= make()) };
}
const CLASSICAL = suiteDef(KEM_X25519, AEAD_AES128GCM, 32, 32, 16, () => new CipherSuite({ kem: new DhkemX25519HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes128Gcm() }));
const HYBRID = suiteDef(KEM_XWING, AEAD_AES256GCM, XWING_PUBLIC_KEY_BYTES, XWING_ENC_BYTES, 32, () => new CipherSuite({ kem: new HybridKem(), kdf: new HkdfSha256(), aead: new Aes256Gcm() }));
function suiteOf(kemId: number): SuiteDef {
  if (kemId === KEM_X25519) return CLASSICAL;
  if (kemId === KEM_XWING) return HYBRID;
  throw new Error(`ohttp: unsupported KEM ${kemId}`);
}
/** RFC 9458 4.4: the response nonce is max(Nn, Nk) bytes. */
const responseNonceBytes = (d: SuiteDef) => Math.max(NN, d.nk);

/** True when a key config names the hybrid (post-quantum) KEM. */
export function keyConfigIsHybrid(c: KeyConfig): boolean { return c.kemId === KEM_XWING; }

export function encodeKeyConfig(c: KeyConfig): Uint8Array {
  const npk = suiteOf(c.kemId).npk;
  if (c.publicKey.length !== npk) throw new Error(c.kemId === KEM_X25519 ? 'ohttp: X25519 public key is 32 bytes' : `ohttp: hybrid public key is ${npk} bytes`);
  const algs = concat(...c.suites.map((s) => concat(u16(s.kdfId), u16(s.aeadId))));
  return concat(Uint8Array.of(c.keyId), u16(c.kemId), c.publicKey, u16(algs.length), algs);
}

export function decodeKeyConfig(b: Uint8Array): KeyConfig {
  if (b.length < 3) throw new Error('ohttp: key config truncated');
  const kemId = rd16(b, 1);
  const NPK = suiteOf(kemId).npk;
  if (b.length < 3 + NPK + 2) throw new Error('ohttp: key config truncated');
  const n = rd16(b, 3 + NPK);
  if (n % 4 !== 0 || b.length !== 5 + NPK + n) throw new Error('ohttp: key config length');
  const suites: KeyConfig['suites'] = [];
  for (let o = 5 + NPK; o < b.length; o += 4) suites.push({ kdfId: rd16(b, o), aeadId: rd16(b, o + 2) });
  return { keyId: b[0], kemId, publicKey: b.slice(3, 3 + NPK), suites };
}

/** application/ohttp-keys: each config with a 2-byte length (RFC 9458 3.2). */
export function encodeKeysMedia(configs: Uint8Array[]): Uint8Array {
  return concat(...configs.map((c) => concat(u16(c.length), c)));
}

export function decodeKeysMedia(b: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let o = 0; o < b.length;) {
    if (o + 2 > b.length) throw new Error('ohttp: keys truncated');
    const n = rd16(b, o);
    if (o + 2 + n > b.length) throw new Error('ohttp: keys truncated');
    out.push(b.slice(o + 2, o + 2 + n));
    o += 2 + n;
  }
  return out;
}

/** The pin a client checks: SHA-256 of the key config bytes, hex. */
export function keyConfigPin(config: Uint8Array): string {
  return toHex(sha256(config));
}

/** The encapsulation header of a key config: the one suite this code runs for its KEM, never a weaker one it lists. */
function header(c: KeyConfig): Uint8Array {
  const d = suiteOf(c.kemId);
  if (!c.suites.some((s) => s.kdfId === KDF_HKDF_SHA256 && s.aeadId === d.aeadId)) {
    throw new Error(d === CLASSICAL ? 'ohttp: the gateway offers no HKDF-SHA256 / AES-128-GCM suite' : 'ohttp: the gateway offers no HKDF-SHA256 / AES-256-GCM suite');
  }
  const h = concat(Uint8Array.of(c.keyId), u16(d.kemId), u16(KDF_HKDF_SHA256), u16(d.aeadId));
  if (h.length !== HDR) throw new Error('ohttp: header length');
  return h;
}

const infoOf = (hdr: Uint8Array) => concat(te.encode('message/bhttp request'), Uint8Array.of(0), hdr);

function responseKeys(d: SuiteDef, secret: Uint8Array, enc: Uint8Array, nonce: Uint8Array) {
  const prk = extract(sha256, secret, concat(enc, nonce));
  return { key: expand(sha256, prk, te.encode('key'), d.nk), iv: expand(sha256, prk, te.encode('nonce'), NN) };
}

/**
 * Test hook only. Classical suite: the RFC vector's fixed ephemeral key. Hybrid suite: a fixed 64-byte
 * encapsulation seed. A hook of the wrong kind for the config's KEM is refused.
 */
export type FixedForTest = { skE: Uint8Array; pkE: Uint8Array } | { encSeed: Uint8Array };

export async function importX25519Pair(sk: Uint8Array, pk: Uint8Array): Promise<CryptoKeyPair> {
  const s = CLASSICAL.cipher();
  return { privateKey: await s.kem.importKey('raw', buf(sk), false), publicKey: await s.kem.importKey('raw', buf(pk), true) };
}

async function fixedEkm(d: SuiteDef, fixed?: FixedForTest): Promise<CryptoKeyPair | Uint8Array | undefined> {
  if (!fixed) return undefined;
  if ('encSeed' in fixed) {
    if (d !== HYBRID) throw new Error('ohttp: an encapsulation seed is for the hybrid suite');
    return fixed.encSeed;
  }
  if (d !== CLASSICAL) throw new Error('ohttp: a fixed X25519 pair is for the classical suite');
  return importX25519Pair(fixed.skE, fixed.pkE);
}

/** Client: encapsulate one request (RFC 9458 4.3); the returned opener decapsulates its response (4.4). */
export async function encapsulateRequest(cfg: KeyConfig, request: Uint8Array, fixed?: FixedForTest): Promise<{ encRequest: Uint8Array; openResponse(r: Uint8Array): Promise<Uint8Array> }> {
  const d = suiteOf(cfg.kemId);
  const s = d.cipher();
  const hdr = header(cfg);
  if (cfg.publicKey.length !== d.npk) throw new Error('ohttp: public key length');
  const ekm = await fixedEkm(d, fixed);
  const ctx = await s.createSenderContext({ recipientPublicKey: await s.kem.importKey('raw', buf(cfg.publicKey), true), info: buf(infoOf(hdr)), ekm });
  const enc = new Uint8Array(ctx.enc);
  if (enc.length !== d.nenc) throw new Error('ohttp: encapsulated key length');
  const ct = new Uint8Array(await ctx.seal(buf(request)));
  const secret = new Uint8Array(await ctx.export(buf(te.encode('message/bhttp response')), d.nk));
  const nonceBytes = responseNonceBytes(d);
  return {
    encRequest: concat(hdr, enc, ct),
    async openResponse(r: Uint8Array) {
      if (r.length < nonceBytes + TAG) throw new Error('ohttp: response truncated');
      const { key, iv } = responseKeys(d, secret, enc, r.subarray(0, nonceBytes));
      return gcm(key, iv).decrypt(r.subarray(nonceBytes));
    },
  };
}

export interface Gateway {
  config: Uint8Array;
  keysMedia: Uint8Array;
  /** Decapsulate one request; `respond` encapsulates the answer to it. Throws on any malformed or foreign request. */
  decapsulate(encRequest: Uint8Array): Promise<{ request: Uint8Array; respond(response: Uint8Array, nonce?: Uint8Array): Promise<Uint8Array> }>;
}

/** Which KEM a gateway key runs: 'x25519' (classical, the default: what every deployment ran before D1) or 'hybrid'. */
export type GatewayKem = 'x25519' | 'hybrid';
export interface GatewayKeySpec { keyId: number; secretKey: Uint8Array; kem?: GatewayKem }

/**
 * One gateway key: its id, its KEM, the one suite served for that KEM, the encapsulation header it expects.
 * Either way the secret is 32 bytes: an X25519 scalar, or the seed the hybrid key pair is derived from.
 */
async function gatewayKey(keyId: number, secretKey: Uint8Array, kem: GatewayKem = 'x25519') {
  if (kem !== 'x25519' && kem !== 'hybrid') throw new Error('ohttp: unknown gateway KEM');
  if (!Number.isInteger(keyId) || keyId < 0 || keyId > 255) throw new Error('ohttp: gateway key id is 0 to 255');
  if (secretKey.length !== 32) throw new Error('ohttp: gateway secret key is 32 bytes');
  const d = kem === 'hybrid' ? HYBRID : CLASSICAL;
  const s = d.cipher();
  const sk = await s.kem.importKey('raw', buf(secretKey), false);
  let pk: Uint8Array;
  if (d === HYBRID) {
    pk = ml_kem768_x25519.keygen(secretKey.slice()).publicKey;
  } else {
    // the X25519 primitive behind the KEM derives the public key (pinned by the RFC vector test)
    const prim = (s.kem as unknown as { _prim: { derivePublicKey(k: CryptoKey): Promise<CryptoKey> } })._prim;
    pk = new Uint8Array(await s.kem.serializePublicKey(await prim.derivePublicKey(sk)));
  }
  const cfg: KeyConfig = { keyId, kemId: d.kemId, publicKey: pk, suites: [{ kdfId: KDF_HKDF_SHA256, aeadId: d.aeadId }] };
  return { d, sk, config: encodeKeyConfig(cfg), hdr: header(cfg) };
}

/**
 * Gateway (our relayer): its key (classical or hybrid, `kem`), the key config published at /api/v2/ohttp-keys. I2 2026-10-19 (rotation): an
 * optional previous key, with an id of its own, stays open during an overlap, for pages built with the old config; a
 * request is opened with the key whose id (and suite) its header names, and the keys media lists the current config
 * first, then the previous one. Without a previous key, everything is as before.
 */
export async function createGateway(o: GatewayKeySpec & { randomBytes: (n: number) => Uint8Array; previous?: GatewayKeySpec }): Promise<Gateway> {
  if (o.previous && o.previous.keyId === o.keyId) throw new Error('ohttp: the previous gateway key needs an id of its own');
  // D1: one secret never serves two keys. A rotation, and above all the move from the classical KEM to the hybrid
  // one, draws a new secret: the hybrid key derived from an old X25519 scalar would fall with that scalar.
  if (o.previous && toHex(o.previous.secretKey) === toHex(o.secretKey)) throw new Error('ohttp: the previous gateway key needs a secret of its own');
  const keys = [await gatewayKey(o.keyId, o.secretKey, o.kem), ...(o.previous ? [await gatewayKey(o.previous.keyId, o.previous.secretKey, o.previous.kem)] : [])];
  return {
    config: keys[0].config,
    keysMedia: encodeKeysMedia(keys.map((k) => k.config)),
    async decapsulate(encRequest) {
      if (encRequest.length < HDR + TAG) throw new Error('ohttp: request truncated');
      // the key id and the suite are read before any HPKE work: an unknown one costs a comparison
      const head = toHex(encRequest.subarray(0, HDR));
      const key = keys.find((k) => toHex(k.hdr) === head);
      if (!key) throw new Error('ohttp: unknown key or suite');
      const { d, sk, hdr } = key;
      if (encRequest.length < HDR + d.nenc + TAG) throw new Error('ohttp: request truncated');
      const enc = encRequest.slice(HDR, HDR + d.nenc);
      const ctx = await d.cipher().createRecipientContext({ recipientKey: sk, enc: buf(enc), info: buf(infoOf(hdr)) });
      const request = new Uint8Array(await ctx.open(buf(encRequest.subarray(HDR + d.nenc))));
      const secret = new Uint8Array(await ctx.export(buf(te.encode('message/bhttp response')), d.nk));
      const nonceBytes = responseNonceBytes(d);
      return {
        request,
        async respond(response, nonce) {
          const n = nonce ?? o.randomBytes(nonceBytes);
          if (n.length !== nonceBytes) throw new Error('ohttp: response nonce');
          const { key, iv } = responseKeys(d, secret, enc, n);
          return concat(n, gcm(key, iv).encrypt(response));
        },
      };
    },
  };
}

const HEX32 = /^[0-9a-fA-F]{64}$/;

/** A KEM name from the environment: unset or empty is the classical default; anything unknown is refused, never guessed. */
function kemFromEnv(v: string | undefined): GatewayKem | null {
  const t = v?.trim().toLowerCase() ?? '';
  return t === '' || t === 'x25519' ? 'x25519' : t === 'hybrid' ? 'hybrid' : null;
}

/**
 * The gateway keys of a worker's environment (server/main.ts): P01_V2_OHTTP_SECRET_KEY and P01_V2_OHTTP_KEY_ID (1 by
 * default), read as before; I2 rotation: P01_V2_OHTTP_PREV_SECRET_KEY with P01_V2_OHTTP_PREV_KEY_ID (required, 0 to
 * 255, not the current id). A previous key that does not hold is left out with a note; a note never carries a key.
 *
 * D1 (2026-12-07): P01_V2_OHTTP_KEM and P01_V2_OHTTP_PREV_KEM name each key's KEM, `x25519` (the default, what ran
 * before) or `hybrid`. An unknown name for the current key leaves the gateway OFF, with a note: a typing mistake
 * must not fall back to the classical KEM in silence. An unknown name for the previous key leaves that key out. A
 * previous key with the current key's secret is left out too (one secret never serves two keys).
 */
export function gatewayKeysFromEnv(env: Record<string, string | undefined>): { current?: GatewayKeySpec; previous?: GatewayKeySpec; notes: string[] } {
  const hex = env.P01_V2_OHTTP_SECRET_KEY?.trim() ?? '';
  if (!HEX32.test(hex)) return { notes: [] };
  const kem = kemFromEnv(env.P01_V2_OHTTP_KEM);
  if (!kem) return { notes: ['OHTTP gateway off: P01_V2_OHTTP_KEM must be x25519 or hybrid'] };
  const id = env.P01_V2_OHTTP_KEY_ID?.trim();
  // a key whose KEM the environment does not name keeps the shape it always had (no `kem` field: the classical default)
  const named = (v: string | undefined) => (v?.trim() ?? '') !== '';
  const current: GatewayKeySpec = { keyId: (id ? Number(id) : 1) & 0xff, secretKey: fromHex(hex), ...(named(env.P01_V2_OHTTP_KEM) ? { kem } : {}) };
  const prevHex = env.P01_V2_OHTTP_PREV_SECRET_KEY?.trim() ?? '';
  if (!prevHex) return { current, notes: [] };
  const prevId = env.P01_V2_OHTTP_PREV_KEY_ID?.trim() ?? '';
  const prevKem = kemFromEnv(env.P01_V2_OHTTP_PREV_KEM);
  const why = !HEX32.test(prevHex) ? 'P01_V2_OHTTP_PREV_SECRET_KEY is not 64 hex digits'
    : !/^\d{1,3}$/.test(prevId) || Number(prevId) > 255 ? 'P01_V2_OHTTP_PREV_KEY_ID must be a key id from 0 to 255'
      : Number(prevId) === current.keyId ? 'P01_V2_OHTTP_PREV_KEY_ID is the current key id'
        : !prevKem ? 'P01_V2_OHTTP_PREV_KEM must be x25519 or hybrid'
          : prevHex.toLowerCase() === hex.toLowerCase() ? 'P01_V2_OHTTP_PREV_SECRET_KEY is the current secret key' : null;
  if (why) return { current, notes: [`previous OHTTP key left out: ${why}`] };
  const previous: GatewayKeySpec = { keyId: Number(prevId), secretKey: fromHex(prevHex), ...(named(env.P01_V2_OHTTP_PREV_KEM) ? { kem: prevKem! } : {}) };
  const say = named(env.P01_V2_OHTTP_KEM) || named(env.P01_V2_OHTTP_PREV_KEM);
  return { current, previous, notes: [`the OHTTP gateway opens key ids ${current.keyId} (current${say ? `, ${kem}` : ''}) and ${previous.keyId} (previous${say ? `, ${prevKem}` : ''})`] };
}
