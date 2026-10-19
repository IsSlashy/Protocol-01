/**
 * I2 (plan review 2026-10-19): the OHTTP gateway has had one X25519 key, id 1, since 2026-10-07. HPKE base mode gives
 * no forward secrecy against that key: whoever recorded sealed traffic and later obtains it opens what was recorded.
 * Rotation needs an overlap, since a page built with the old config keeps sealing to the old key until it reloads: the
 * gateway takes an optional previous key beside the current one, opens each request with the key whose id it names,
 * refuses an unknown id before any HPKE work, and lists both configs in the keys media (current first). With no
 * previous key nothing changes, byte for byte.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CipherSuite } from '@hpke/core';
import { createGateway, decodeKeyConfig, decodeKeysMedia, encapsulateRequest, gatewayKeysFromEnv, keyConfigPin } from '../src/ohttp/index.js';
import { encodeRequest } from '../src/ohttp/bhttp.js';
import { ohttpRelayer } from '../src/transport/ohttp.js';
import type { FetchLike } from '../src/transport/http.js';
import { handleOhttp, handleOhttpKeys } from '../src/server/handlers.js';
import type { Relayer } from '../src/relayer/index.js';
import { platformCsprng, randomBytes } from '../src/rng.js';

const hx = (s: string) => Uint8Array.from(Buffer.from(s, 'hex'));
const H = (b: Uint8Array) => Buffer.from(b).toString('hex');
const rb = (n: number) => randomBytes(platformCsprng, n);
// RFC 9458 Appendix A: the gateway key and its config (whose first suite, HKDF-SHA256 / AES-128-GCM, is the one served)
const RFC_SK = '3c168975674b2fa8e465970b79c8dcf09f1c741626480bd4c6162fc5b6a98e1a';
const RFC_PK = '31e1f05a740102115220e9af918f738674aec95f54db6e04eb705aae8e798155';
const SUBMITTER = new Uint8Array(32).fill(5);

/** the client side of an old or a new build: the relayer key read sealed to the pinned config, through the gateway */
function client(gw: Awaited<ReturnType<typeof createGateway>>, keyConfig: Uint8Array) {
  const fetchFn: FetchLike = async (_url, init) => {
    const r = await handleOhttp(gw, {} as Relayer, SUBMITTER, init!.body!);
    const b = r.body as Uint8Array;
    return { ok: r.status === 200, status: r.status, arrayBuffer: async () => b.slice().buffer, json: async () => ({}) };
  };
  return ohttpRelayer({ relayUrl: 'https://relay.example/ohttp', keyConfig, pin: keyConfigPin(keyConfig), authority: 'styx.example' }, fetchFn);
}

afterEach(() => { vi.restoreAllMocks(); });

describe('I2: one gateway, the current key and an optional previous one', () => {
  it('without a previous key, the config and the keys media are byte for byte what they were', async () => {
    const gw = await createGateway({ keyId: 1, secretKey: hx(RFC_SK), randomBytes: rb });
    const config = `010020${RFC_PK}000400010001`;
    expect(H(gw.config)).toBe(config);
    expect(H(gw.keysMedia)).toBe(`0029${config}`);
    expect(H(handleOhttpKeys(gw).body as Uint8Array)).toBe(`0029${config}`);
  });

  it('a request sealed to the previous key (id 1) opens, and so does one sealed to the current key (id 2): an old page and a new one both get their answer', async () => {
    const old = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
    const prevSecret = rb(32);
    const oldGw = await createGateway({ keyId: 1, secretKey: prevSecret, randomBytes: rb });
    const gw = await createGateway({ keyId: 2, secretKey: rb(32), randomBytes: rb, previous: { keyId: 1, secretKey: prevSecret } });
    expect(decodeKeyConfig(gw.config).keyId).toBe(2);
    expect(H((await client(gw, oldGw.config).submitter()))).toBe(H(SUBMITTER));
    expect(H((await client(gw, gw.config).submitter()))).toBe(H(SUBMITTER));
    // a page sealed to a key the gateway never held still fails
    await expect(client(gw, old.config).submitter()).rejects.toThrow();
  });

  it('the keys media lists both configs, the current one first', async () => {
    const prevSecret = rb(32);
    const prev = await createGateway({ keyId: 1, secretKey: prevSecret, randomBytes: rb });
    const gw = await createGateway({ keyId: 2, secretKey: rb(32), randomBytes: rb, previous: { keyId: 1, secretKey: prevSecret } });
    const listed = decodeKeysMedia(gw.keysMedia);
    expect(listed.map(H)).toEqual([H(gw.config), H(prev.config)]);
    expect(listed.map((c) => decodeKeyConfig(c).keyId)).toEqual([2, 1]);
  });

  it('a request naming an unknown key id, or a known id with another suite, is refused before any HPKE work', async () => {
    const prevSecret = rb(32);
    const gw = await createGateway({ keyId: 2, secretKey: rb(32), randomBytes: rb, previous: { keyId: 1, secretKey: prevSecret } });
    const stranger = await createGateway({ keyId: 3, secretKey: rb(32), randomBytes: rb });
    const { encRequest } = await encapsulateRequest(decodeKeyConfig(stranger.config), encodeRequest({ method: 'GET', scheme: 'https', authority: 'styx.example', path: '/api/v2/relay', headers: [], body: new Uint8Array(0) }));
    const spy = vi.spyOn(CipherSuite.prototype, 'createRecipientContext');
    await expect(gw.decapsulate(encRequest)).rejects.toThrow(/unknown key/);
    const otherSuite = encRequest.slice(); otherSuite[0] = 1; otherSuite[6] = 3; // id 1, AEAD ChaCha20-Poly1305
    await expect(gw.decapsulate(otherSuite)).rejects.toThrow(/unknown key/);
    expect(spy).not.toHaveBeenCalled();
    expect((await handleOhttp(gw, {} as Relayer, SUBMITTER, encRequest)).status).toBe(400);
  });

  it('the previous key needs an id of its own', async () => {
    await expect(createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb, previous: { keyId: 1, secretKey: rb(32) } })).rejects.toThrow(/id/);
  });
});

describe('I2: the worker environment', () => {
  const cur = H(rb(32));
  const prev = H(rb(32));
  it('no previous key: the current one alone, as before (id 1 by default)', () => {
    expect(gatewayKeysFromEnv({ P01_V2_OHTTP_SECRET_KEY: cur })).toEqual({ current: { keyId: 1, secretKey: hx(cur) }, notes: [] });
    expect(gatewayKeysFromEnv({})).toEqual({ notes: [] });
  });
  it('P01_V2_OHTTP_PREV_SECRET_KEY with P01_V2_OHTTP_PREV_KEY_ID: both keys', () => {
    const k = gatewayKeysFromEnv({ P01_V2_OHTTP_SECRET_KEY: cur, P01_V2_OHTTP_KEY_ID: '2', P01_V2_OHTTP_PREV_SECRET_KEY: ` ${prev}\n`, P01_V2_OHTTP_PREV_KEY_ID: '1' });
    expect(k).toEqual({ current: { keyId: 2, secretKey: hx(cur) }, previous: { keyId: 1, secretKey: hx(prev) }, notes: ['the OHTTP gateway opens key ids 2 (current) and 1 (previous)'] });
  });
  it('a previous key with no id, the current id, a bad id or bad hex is left out with a note that names no secret', () => {
    const cases: Record<string, string | undefined>[] = [
      { P01_V2_OHTTP_PREV_SECRET_KEY: prev },
      { P01_V2_OHTTP_PREV_SECRET_KEY: prev, P01_V2_OHTTP_PREV_KEY_ID: '2' },
      { P01_V2_OHTTP_PREV_SECRET_KEY: prev, P01_V2_OHTTP_PREV_KEY_ID: '256' },
      { P01_V2_OHTTP_PREV_SECRET_KEY: prev.slice(2), P01_V2_OHTTP_PREV_KEY_ID: '1' },
    ];
    for (const extra of cases) {
      const k = gatewayKeysFromEnv({ P01_V2_OHTTP_SECRET_KEY: cur, P01_V2_OHTTP_KEY_ID: '2', ...extra });
      expect(k.current).toEqual({ keyId: 2, secretKey: hx(cur) });
      expect(k.previous).toBeUndefined();
      expect(k.notes.length).toBe(1);
      expect(k.notes[0]).toMatch(/previous OHTTP key left out/);
      for (const n of k.notes) { expect(n.includes(prev)).toBe(false); expect(n.includes(prev.slice(2))).toBe(false); expect(n.includes(cur)).toBe(false); }
    }
  });
});
