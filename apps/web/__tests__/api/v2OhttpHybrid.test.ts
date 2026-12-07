/**
 * D1 (audit 2026-12-04, post-quantum inventory row 1) on the site's side:
 * - the site's own gateway (lib/v2/service.ts v2Gateway) runs the KEM that P01_V2_OHTTP_KEM names; an unknown name
 *   leaves the gateway off instead of falling back to the classical KEM in silence;
 * - the sealed read relay lets through the largest inner request it always did (32 units of 2 KiB), now that the
 *   encapsulated key in front of it is 1,120 bytes where X25519's was 32.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeKeyConfig, encapsulateRequest, KEM_X25519, KEM_XWING } from '../../../../packages/pool-core/src/ohttp/index';

const SECRET = '5c'.repeat(32);
const ENV = ['P01_V2_OHTTP_SECRET_KEY', 'P01_V2_OHTTP_KEY_ID', 'P01_V2_OHTTP_KEM', 'P01_V2_WORKER_URL', 'P01_V2_POW_SECRET', 'P01_V2_READ_PER_IP_MINUTE'];

describe('the site gateway and its KEM (P01_V2_OHTTP_KEM)', () => {
  beforeEach(() => { vi.resetModules(); process.env.P01_V2_OHTTP_SECRET_KEY = SECRET; });
  afterEach(() => { for (const k of ENV) delete process.env[k]; });
  const gateway = async () => (await import('@/lib/v2/service')).v2Gateway();

  it('unset: the classical key, as before', async () => {
    const gw = await gateway();
    expect(decodeKeyConfig(gw!.config).kemId).toBe(KEM_X25519);
    expect(gw!.config.length).toBe(41);
  });

  it('hybrid: the key config names KEM 0x647a and a sealed request opens', async () => {
    process.env.P01_V2_OHTTP_KEM = 'hybrid';
    process.env.P01_V2_OHTTP_KEY_ID = '2';
    const gw = await gateway();
    const cfg = decodeKeyConfig(gw!.config);
    expect([cfg.keyId, cfg.kemId, cfg.publicKey.length]).toEqual([2, KEM_XWING, 1216]);
    const request = new Uint8Array(512).fill(3);
    const { encRequest } = await encapsulateRequest(cfg, request);
    expect(Buffer.from((await gw!.decapsulate(encRequest)).request).equals(Buffer.from(request))).toBe(true);
  });

  it('an unknown name leaves the gateway off: never a silent classical fallback', async () => {
    for (const bad of ['xwing', 'hybride', 'pq', '1']) {
      vi.resetModules();
      process.env.P01_V2_OHTTP_KEM = bad;
      expect(await gateway()).toBeNull();
    }
  });

  it('the name is read without its case or its spaces', async () => {
    const { v2GatewayKem } = await import('@/lib/v2/service');
    expect([v2GatewayKem(undefined), v2GatewayKem(''), v2GatewayKem(' X25519 '), v2GatewayKem(' Hybrid'), v2GatewayKem('hybrid2')]).toEqual(['x25519', 'x25519', 'x25519', 'hybrid', null]);
  });
});

describe('the sealed read relay keeps its largest inner request under the hybrid suite', () => {
  const calls: number[] = [];
  beforeEach(() => {
    vi.resetModules();
    process.env.P01_V2_WORKER_URL = 'https://worker.example';
    process.env.P01_V2_POW_SECRET = 'ab'.repeat(32);
    process.env.P01_V2_READ_PER_IP_MINUTE = '100';
    calls.length = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      calls.push((init.body as ArrayBuffer).byteLength);
      return new Response(new Uint8Array(1_056).fill(5), { status: 200, headers: { 'content-type': 'message/ohttp-res' } });
    }));
  });
  afterEach(() => { for (const k of ENV) delete process.env[k]; vi.unstubAllGlobals(); });
  const post = async (n: number) => {
    const m = (await import('@/app/api/v2/ohttp-read/route')) as { POST: (r: never) => Promise<Response> };
    return m.POST(new Request('https://x.example/api/v2/ohttp-read', { method: 'POST', body: new Uint8Array(n) as BodyInit, headers: { 'x-forwarded-for': '203.0.113.7', 'content-type': 'message/ohttp-req' } }) as never);
  };

  it('32 units of 2 KiB sealed under either suite pass; one byte over the bound is refused before any forward', async () => {
    const UNIT = 2_048;
    const classical = 7 + 32 + 32 * UNIT + 16;
    const hybrid = 7 + 1_120 + 32 * UNIT + 16;
    expect((await post(classical)).status).toBe(200);
    expect((await post(hybrid)).status).toBe(200);
    expect((await post(67_088)).status).toBe(200);
    expect(calls).toEqual([classical, hybrid, 67_088]);
    expect((await post(67_089)).status).toBe(413);
    // 33 units do not pass, under the hybrid suite as under the classical one before
    expect((await post(7 + 1_120 + 33 * UNIT + 16)).status).toBe(413);
    expect(calls.length).toBe(3);
  });
});
