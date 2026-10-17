/**
 * WP10 devnet finding (2026-10-04): the relayer sends its 3,840-byte chunk writes as version-1 transactions
 * (SIMD-0385, chain/txv1.ts), and getTransaction with maxSupportedTransactionVersion 0 refuses them on devnet
 * ("Transaction version (1) is not supported by the requesting client"), so the mirror could not rebuild the records.
 * The mirror reads transactions by raw JSON-RPC with version 1 accepted.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { getBase58Decoder } from '@solana/kit';
import { connectionMirrorRpc } from '../src/mirror/rpcSource.js';
import { VERIFIER_V2 } from '../src/chain/ix.js';
import { CHUNKS } from '../src/constants.js';

const disc = createHash('sha256').update('global:write_chunk').digest().subarray(0, 8);
const b58 = (b: Uint8Array) => getBase58Decoder().decode(b);

describe('mirror over RPC: version-1 chunk transactions', () => {
  it('reads the chunk data of a version-1 write_chunk transaction', async () => {
    const payload = new Uint8Array(40).fill(7); payload[0] = CHUNKS - 1;
    const data = new Uint8Array([...disc, ...payload]);
    const conn = {
      rpcEndpoint: 'http://unused',
      getTransaction: async () => { throw new Error('failed to get transaction: Transaction version (1) is not supported by the requesting client'); },
    };
    // w1fix-2026-10-17: the signatures are read by raw JSON-RPC too (one timeout and retry path for every mirror read)
    const raw = async (method: string, params: unknown[]) => {
      if (method === 'getSignaturesForAddress') return [{ signature: 'S1', slot: 5, err: null }];
      expect(method).toBe('getTransaction');
      expect((params[1] as { maxSupportedTransactionVersion: number }).maxSupportedTransactionVersion).toBe(1);
      return {
        slot: 5, blockTime: 1, version: 1,
        meta: { err: null, logMessages: [], preBalances: [], postBalances: [] },
        transaction: { signatures: ['S1'], message: { accountKeys: ['relayer', 'buffer', VERIFIER_V2.toBase58()], instructions: [{ programIdIndex: 2, accounts: [0, 1], data: b58(data) }] } },
      };
    };
    const rpc = connectionMirrorRpc(conn as never, raw);
    const out = await rpc.chunkData!('11111111111111111111111111111111', '', 10);
    expect(out).toHaveLength(1);
    expect(Array.from(out[0])).toEqual(Array.from(payload));
  });
});
