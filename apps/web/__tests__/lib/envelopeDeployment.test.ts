import { afterEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET, POST } from '@/app/envelope-service/api/v2/[resource]/route';
import { ZK_SHIELDED as envelopes, VERIFIER_V2 as verifier } from '@protocol-01/pool-core/envelope/chain';
import { ZK_SHIELDED as previous } from '@protocol-01/pool-core/chain';

vi.unmock('@solana/web3.js');
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it('uses the pool program and the verifier of the isolated envelope deployment', () => {
  expect(envelopes.toBase58()).toBe('5oHDafYpAwjBszmUompHeZSh3BEXJfLdSxu9M2kfQcUR');
  expect(verifier.toBase58()).toBe('EPxd3hsCPTbyXf5LoDxTz9sd7Tky32oAfP3dgJJUFcmu');
  expect(previous.equals(envelopes)).toBe(false);
});

it('leaves the previous worker out of envelope reads and rejects unsealed submissions', async () => {
  vi.stubEnv('P01_V2_WORKER_URL', 'https://previous.example');
  vi.stubEnv('STYX_ENVELOPE_WORKER_URL', '');
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const mirror = await GET(new NextRequest('https://styx.cash/envelope-service/api/v2/mirror?last=1'), { params: Promise.resolve({ resource: 'mirror' }) });
  expect(mirror.status).toBe(503);
  const relay = await POST(new NextRequest('https://styx.cash/envelope-service/api/v2/relay', { method: 'POST' }), { params: Promise.resolve({ resource: 'relay' }) });
  expect(relay.status).toBe(404);
  expect(fetch).not.toHaveBeenCalled();
});
