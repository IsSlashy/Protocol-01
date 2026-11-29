import { afterEach, expect, it, vi } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { NextRequest } from 'next/server';
import { GET, POST } from '@/app/envelope-service/api/v2/[resource]/route';
import { pdas, ZK_SHIELDED as envelopes, VERIFIER_V2 as verifier } from '@protocol-01/pool-core/envelope/chain';
import { ZK_SHIELDED as previous } from '@protocol-01/pool-core/chain';

vi.unmock('@solana/web3.js');
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('uses the pool program and the verifier of the isolated envelope deployment', () => {
  expect(envelopes.toBase58()).toBe('5oHDafYpAwjBszmUompHeZSh3BEXJfLdSxu9M2kfQcUR');
  expect(verifier.toBase58()).toBe('EPxd3hsCPTbyXf5LoDxTz9sd7Tky32oAfP3dgJJUFcmu');
  expect(previous.equals(envelopes)).toBe(false);
});

it('leaves the previous worker out of envelope reads and rejects unsealed submissions', async () => {
  vi.stubEnv('P01_V2_WORKER_URL', 'https://previous.example');
  vi.stubEnv('STYX_ENVELOPE_WORKER_URL', '');
  vi.stubEnv('P01_V2_RPC_URLS', '');
  vi.stubEnv('P01_FUNDER_RPC', '');
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const mirror = await GET(new NextRequest('https://styx.cash/envelope-service/api/v2/mirror?last=1'), { params: Promise.resolve({ resource: 'mirror' }) });
  expect(mirror.status).toBe(503);
  const relay = await POST(new NextRequest('https://styx.cash/envelope-service/api/v2/relay', { method: 'POST' }), { params: Promise.resolve({ resource: 'relay' }) });
  expect(relay.status).toBe(404);
  expect(fetch).not.toHaveBeenCalled();
});

it('serves finalized envelope history without a relayer and rejects wallet-specific reads', async () => {
  vi.stubEnv('STYX_ENVELOPE_WORKER_URL', '');
  vi.stubEnv('P01_V2_RPC_URLS', 'https://archive.example');
  vi.spyOn(pdas, 'config').mockReturnValue(new PublicKey('2yA5BvjDvAotYxG2MtbhNW19GwgktGyBLBztHpyCtux5'));
  const config = Buffer.alloc(960);
  config.write('P1V2CFG');
  config.writeBigUInt64LE(750n, 136);
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const { method } = JSON.parse(String(init.body));
    const replies: Record<string, unknown> = {
      getGenesisHash: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
      getAccountInfo: { value: { owner: envelopes.toBase58(), data: [config.toString('base64'), 'base64'] } },
      getSlot: 527429030 + 35 * 750,
      getSignaturesForAddress: [],
    };
    if (!(method in replies)) throw new Error('Unexpected RPC method');
    return Response.json({ result: replies[method] });
  });
  vi.stubGlobal('fetch', fetch);
  const get = (query: string) => GET(new NextRequest('https://styx.cash/envelope-service/api/v2/mirror?' + query), { params: Promise.resolve({ resource: 'mirror' }) });
  expect((await get('address=example')).status).toBe(400);
  expect(fetch).not.toHaveBeenCalled();
  expect(await (await get('last=1')).json()).toEqual({ epoch: '34' });
  const range = await get('range=0-15');
  expect(range.status).toBe(200);
  expect((await range.arrayBuffer()).byteLength).toBeGreaterThan(0);
  expect((await get('epoch=35')).status).toBe(404);
});
