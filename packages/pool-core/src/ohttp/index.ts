/**
 * Oblivious HTTP (RFC 9458) for the submissions from the wallet to our relayer
 * (founder decision 2026-10-04 point 9). The client encapsulates each request
 * to the gateway's key with HPKE (RFC 9180: DHKEM(X25519, HKDF-SHA256),
 * HKDF-SHA256, AES-128-GCM) and posts it to a third-party OHTTP relay, which
 * sees the client IP but not the content; our relayer runs the gateway and
 * sees the content but not the client IP.
 *
 * HPKE: @hpke/core 1.9.0 with @hpke/dhkem-x25519 1.8.0 (browser and Node).
 * The OHTTP framing and the response encapsulation (RFC 9458 4.3, 4.4) are
 * implemented here over @noble/hashes (HKDF) and @noble/ciphers (AES-GCM),
 * checked against the RFC 9458 Appendix A vectors (test/ohttp.test.ts).
 */
import { Aes128Gcm, CipherSuite, HkdfSha256 } from '@hpke/core';
import { DhkemX25519HkdfSha256 } from '@hpke/dhkem-x25519';
import { gcm } from '@noble/ciphers/aes.js';
import { expand, extract } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concat, fromHex, toHex } from '../felt';

export const KEM_X25519 = 0x0020;
export const KDF_HKDF_SHA256 = 0x0001;
export const AEAD_AES128GCM = 0x0001;
const NPK = 32;
const NK = 16;
const NN = 12;
const RESPONSE_NONCE = Math.max(NK, NN);
const te = new TextEncoder();
export const MEDIA_REQ = 'message/ohttp-req';
export const MEDIA_RES = 'message/ohttp-res';
export const MEDIA_KEYS = 'application/ohttp-keys';

export interface KeyConfig { keyId: number; kemId: number; publicKey: Uint8Array; suites: { kdfId: number; aeadId: number }[] }

let suiteP: CipherSuite | null = null;
function suite(): CipherSuite {
  suiteP ??= new CipherSuite({ kem: new DhkemX25519HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes128Gcm() });
  return suiteP;
}

const u16 = (n: number) => Uint8Array.of(n >> 8, n & 0xff);
const rd16 = (b: Uint8Array, o: number) => (b[o] << 8) | b[o + 1];
const buf = (b: Uint8Array): ArrayBuffer => b.slice().buffer;

export function encodeKeyConfig(c: KeyConfig): Uint8Array {
  if (c.publicKey.length !== NPK) throw new Error('ohttp: X25519 public key is 32 bytes');
  const algs = concat(...c.suites.map((s) => concat(u16(s.kdfId), u16(s.aeadId))));
  return concat(Uint8Array.of(c.keyId), u16(c.kemId), c.publicKey, u16(algs.length), algs);
}

export function decodeKeyConfig(b: Uint8Array): KeyConfig {
  if (b.length < 3 + NPK + 2) throw new Error('ohttp: key config truncated');
  const kemId = rd16(b, 1);
  if (kemId !== KEM_X25519) throw new Error(`ohttp: unsupported KEM ${kemId}`);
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

function header(c: KeyConfig): Uint8Array {
  if (!c.suites.some((s) => s.kdfId === KDF_HKDF_SHA256 && s.aeadId === AEAD_AES128GCM)) throw new Error('ohttp: the gateway offers no HKDF-SHA256 / AES-128-GCM suite');
  return concat(Uint8Array.of(c.keyId), u16(KEM_X25519), u16(KDF_HKDF_SHA256), u16(AEAD_AES128GCM));
}

const infoOf = (hdr: Uint8Array) => concat(te.encode('message/bhttp request'), Uint8Array.of(0), hdr);

function responseKeys(secret: Uint8Array, enc: Uint8Array, nonce: Uint8Array) {
  const prk = extract(sha256, secret, concat(enc, nonce));
  return { key: expand(sha256, prk, te.encode('key'), NK), iv: expand(sha256, prk, te.encode('nonce'), NN) };
}

/** Test hook only: the RFC vector's fixed ephemeral key and response nonce. */
export interface FixedForTest { skE: Uint8Array; pkE: Uint8Array }

export async function importX25519Pair(sk: Uint8Array, pk: Uint8Array): Promise<CryptoKeyPair> {
  const s = suite();
  return { privateKey: await s.kem.importKey('raw', buf(sk), false), publicKey: await s.kem.importKey('raw', buf(pk), true) };
}

/** Client: encapsulate one request (RFC 9458 4.3); the returned opener decapsulates its response (4.4). */
export async function encapsulateRequest(cfg: KeyConfig, request: Uint8Array, fixed?: FixedForTest): Promise<{ encRequest: Uint8Array; openResponse(r: Uint8Array): Promise<Uint8Array> }> {
  const s = suite();
  const hdr = header(cfg);
  const ekm = fixed ? await importX25519Pair(fixed.skE, fixed.pkE) : undefined;
  const ctx = await s.createSenderContext({ recipientPublicKey: await s.kem.importKey('raw', buf(cfg.publicKey), true), info: buf(infoOf(hdr)), ekm });
  const enc = new Uint8Array(ctx.enc);
  const ct = new Uint8Array(await ctx.seal(buf(request)));
  const secret = new Uint8Array(await ctx.export(buf(te.encode('message/bhttp response')), NK));
  return {
    encRequest: concat(hdr, enc, ct),
    async openResponse(r: Uint8Array) {
      if (r.length < RESPONSE_NONCE + 16) throw new Error('ohttp: response truncated');
      const { key, iv } = responseKeys(secret, enc, r.subarray(0, RESPONSE_NONCE));
      return gcm(key, iv).decrypt(r.subarray(RESPONSE_NONCE));
    },
  };
}

export interface Gateway {
  config: Uint8Array;
  keysMedia: Uint8Array;
  /** Decapsulate one request; `respond` encapsulates the answer to it. Throws on any malformed or foreign request. */
  decapsulate(encRequest: Uint8Array): Promise<{ request: Uint8Array; respond(response: Uint8Array, nonce?: Uint8Array): Promise<Uint8Array> }>;
}

/** One gateway key: its id, X25519 KEM, the one suite served (HKDF-SHA256 / AES-128-GCM), the encapsulation header it expects. */
async function gatewayKey(keyId: number, secretKey: Uint8Array) {
  const s = suite();
  if (secretKey.length !== 32) throw new Error('ohttp: gateway secret key is 32 bytes');
  const sk = await s.kem.importKey('raw', buf(secretKey), false);
  // the X25519 primitive behind the KEM derives the public key (pinned by the RFC vector test)
  const prim = (s.kem as unknown as { _prim: { derivePublicKey(k: CryptoKey): Promise<CryptoKey> } })._prim;
  const pk = new Uint8Array(await s.kem.serializePublicKey(await prim.derivePublicKey(sk)));
  const cfg: KeyConfig = { keyId, kemId: KEM_X25519, publicKey: pk, suites: [{ kdfId: KDF_HKDF_SHA256, aeadId: AEAD_AES128GCM }] };
  return { sk, config: encodeKeyConfig(cfg), hdr: header(cfg) };
}

/**
 * Gateway (our relayer): its X25519 key, the key config published at /api/v2/ohttp-keys. I2 2026-10-19 (rotation): an
 * optional previous key, with an id of its own, stays open during an overlap, for pages built with the old config; a
 * request is opened with the key whose id (and suite) its header names, and the keys media lists the current config
 * first, then the previous one. Without a previous key, everything is as before.
 */
export async function createGateway(o: { keyId: number; secretKey: Uint8Array; randomBytes: (n: number) => Uint8Array; previous?: { keyId: number; secretKey: Uint8Array } }): Promise<Gateway> {
  const s = suite();
  if (o.previous && o.previous.keyId === o.keyId) throw new Error('ohttp: the previous gateway key needs an id of its own');
  const keys = [await gatewayKey(o.keyId, o.secretKey), ...(o.previous ? [await gatewayKey(o.previous.keyId, o.previous.secretKey)] : [])];
  const hdrLen = keys[0].hdr.length;
  return {
    config: keys[0].config,
    keysMedia: encodeKeysMedia(keys.map((k) => k.config)),
    async decapsulate(encRequest) {
      if (encRequest.length < hdrLen + NPK + 16) throw new Error('ohttp: request truncated');
      // the key id and the suite are read before any HPKE work: an unknown one costs a comparison
      const head = toHex(encRequest.subarray(0, hdrLen));
      const key = keys.find((k) => toHex(k.hdr) === head);
      if (!key) throw new Error('ohttp: unknown key or suite');
      const { sk, hdr } = key;
      const enc = encRequest.slice(hdr.length, hdr.length + NPK);
      const ctx = await s.createRecipientContext({ recipientKey: sk, enc: buf(enc), info: buf(infoOf(hdr)) });
      const request = new Uint8Array(await ctx.open(buf(encRequest.subarray(hdr.length + NPK))));
      const secret = new Uint8Array(await ctx.export(buf(te.encode('message/bhttp response')), NK));
      return {
        request,
        async respond(response, nonce) {
          const n = nonce ?? o.randomBytes(RESPONSE_NONCE);
          if (n.length !== RESPONSE_NONCE) throw new Error('ohttp: response nonce');
          const { key, iv } = responseKeys(secret, enc, n);
          return concat(n, gcm(key, iv).encrypt(response));
        },
      };
    },
  };
}

const HEX32 = /^[0-9a-fA-F]{64}$/;

/**
 * The gateway keys of a worker's environment (server/main.ts): P01_V2_OHTTP_SECRET_KEY and P01_V2_OHTTP_KEY_ID (1 by
 * default), read as before; I2 rotation: P01_V2_OHTTP_PREV_SECRET_KEY with P01_V2_OHTTP_PREV_KEY_ID (required, 0 to
 * 255, not the current id). A previous key that does not hold is left out with a note; a note never carries a key.
 */
export function gatewayKeysFromEnv(env: Record<string, string | undefined>): { current?: { keyId: number; secretKey: Uint8Array }; previous?: { keyId: number; secretKey: Uint8Array }; notes: string[] } {
  const hex = env.P01_V2_OHTTP_SECRET_KEY?.trim() ?? '';
  if (!HEX32.test(hex)) return { notes: [] };
  const id = env.P01_V2_OHTTP_KEY_ID?.trim();
  const current = { keyId: (id ? Number(id) : 1) & 0xff, secretKey: fromHex(hex) };
  const prevHex = env.P01_V2_OHTTP_PREV_SECRET_KEY?.trim() ?? '';
  if (!prevHex) return { current, notes: [] };
  const prevId = env.P01_V2_OHTTP_PREV_KEY_ID?.trim() ?? '';
  const why = !HEX32.test(prevHex) ? 'P01_V2_OHTTP_PREV_SECRET_KEY is not 64 hex digits'
    : !/^\d{1,3}$/.test(prevId) || Number(prevId) > 255 ? 'P01_V2_OHTTP_PREV_KEY_ID must be a key id from 0 to 255'
      : Number(prevId) === current.keyId ? 'P01_V2_OHTTP_PREV_KEY_ID is the current key id' : null;
  if (why) return { current, notes: [`previous OHTTP key left out: ${why}`] };
  const previous = { keyId: Number(prevId), secretKey: fromHex(prevHex) };
  return { current, previous, notes: [`the OHTTP gateway opens key ids ${current.keyId} (current) and ${previous.keyId} (previous)`] };
}
