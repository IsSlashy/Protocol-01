import { describe, expect, it, vi } from 'vitest';
import { fundersOf } from './PayV2Live';

vi.unmock('@solana/web3.js');

const ME = '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU';
const F1 = '5ZyYaB8r29K1Mjm8nuEYy7AkNQREwyAsHpb8HSHLcoS9';
const F2 = 'BKUXbR9cwNearaMFmdGimgKv56XuSMMM2hfiYREpcbpr';
const OUT = '11111111111111111111111111111112';

type Tx = { sig: string; version: 'legacy' | 0 | 1 | 2; ixs: unknown[]; broken?: boolean };
const transfer = (source: string, destination: string) => ({ program: 'system', programId: '11111111111111111111111111111111', parsed: { type: 'transfer', info: { source, destination, lamports: 5 } } });
const JUNK = { programId: 'DpqfTShwGBKQVe21EDHpg6rxkWsMYVVmbMUuK33nnAJN', accounts: [ME], data: '3Bxs4' };

/**
 * A Connection whose batch transport answers like devnet (newest first; -32015 with the devnet message for a
 * transaction above maxSupportedTransactionVersion, V/v05-v1probe-devnet.txt), jsonParsed as the RPC serves it.
 */
function conn(txs: Tx[], unserved: string[] = []) {
  const batches: { sig: string; opts: Record<string, unknown> }[][] = [];
  const c = {
    rpcEndpoint: 'https://styx.example/api/v2/read',
    getSignaturesForAddress: vi.fn(async () => [...txs.map((t) => t.sig), ...unserved].map((signature) => ({ signature }))),
    _rpcBatchRequest: vi.fn(async (calls: { methodName: string; args: [string, Record<string, unknown>] }[]) => {
      batches.push(calls.map((x) => ({ sig: x.args[0], opts: x.args[1] })));
      return calls.map(({ methodName, args: [sig, opts] }) => {
        expect(methodName).toBe('getTransaction');
        const t = txs.find((x) => x.sig === sig);
        if (!t) return { jsonrpc: '2.0', id: 1, result: null };
        if (t.broken) return { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'Internal error' } };
        const max = opts.maxSupportedTransactionVersion as number;
        if (t.version !== 'legacy' && t.version > max) {
          return { jsonrpc: '2.0', id: 1, error: { code: -32015, message: `Transaction version (${t.version}) is not supported by the requesting client. Please try the request again with the following configuration parameter: "maxSupportedTransactionVersion": ${t.version}` } };
        }
        return { jsonrpc: '2.0', id: 1, result: { slot: 1, version: t.version, meta: { err: null }, transaction: { signatures: [sig], message: { instructions: t.ixs } } } };
      });
    }),
  };
  return { c, batches };
}

/** WP10d point 54: who funded a deposit wallet, read from that wallet's own history (system transfers into it). */
describe('fundersOf', () => {
  it('keeps the sources of system transfers into the wallet, never itself, never transfers out', async () => {
    const { PublicKey } = await import('@solana/web3.js');
    const me = new PublicKey(ME);
    // 'none': a signature the RPC does not serve (yet) is skipped, as before
    const { c } = conn(
      [
        { sig: 'a', version: 'legacy', ixs: [transfer(F1, ME)] },
        { sig: 'b', version: 0, ixs: [transfer(ME, OUT)] },
        { sig: 'c', version: 'legacy', ixs: [transfer(ME, ME)] },
      ],
      ['none'],
    );
    expect(await fundersOf(c as never, me)).toEqual([F1]);
    expect(c.getSignaturesForAddress).toHaveBeenCalledWith(me, { limit: 50 }, 'confirmed');
    // fix3: one batch through the connection, as getParsedTransactions made it, every transaction asked at v1
    expect(c._rpcBatchRequest).toHaveBeenCalledTimes(1);
    expect(c._rpcBatchRequest.mock.calls[0][0]).toEqual(['a', 'b', 'c', 'none'].map((s) => ({ methodName: 'getTransaction', args: [s, { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 1 }] })));
  });

  it('fix3: a junk v1 transaction among them is read, and the v0 funder is still found', async () => {
    const { PublicKey } = await import('@solana/web3.js');
    const { c, batches } = conn([
      { sig: 'junk', version: 1, ixs: [JUNK] },
      { sig: 'fund', version: 0, ixs: [transfer(F1, ME)] },
    ]);
    expect(await fundersOf(c as never, new PublicKey(ME))).toEqual([F1]);
    expect(batches.map((b) => b.map((x) => x.opts.maxSupportedTransactionVersion))).toEqual([[1, 1]]);
  });

  it('fix3: a funder that sent SOL in a v1 transaction is found', async () => {
    const { PublicKey } = await import('@solana/web3.js');
    const { c } = conn([
      { sig: 'fund-v1', version: 1, ixs: [transfer(F2, ME)] },
      { sig: 'fund', version: 'legacy', ixs: [transfer(F1, ME)] },
    ]);
    expect((await fundersOf(c as never, new PublicKey(ME))).sort()).toEqual([F1, F2].sort());
  });

  it('fix3: a version newer than v1 named by -32015: the whole list is asked once more at it', async () => {
    const { PublicKey } = await import('@solana/web3.js');
    const { c, batches } = conn([
      { sig: 'fund-v2', version: 2, ixs: [transfer(F2, ME)] },
      { sig: 'fund', version: 'legacy', ixs: [transfer(F1, ME)] },
    ]);
    expect((await fundersOf(c as never, new PublicKey(ME))).sort()).toEqual([F1, F2].sort());
    expect(batches.map((b) => b.map((x) => x.opts.maxSupportedTransactionVersion))).toEqual([[1, 1], [2, 2]]);
  });

  it('fix3: any other error throws (the core then records the funders as unknown, never as none)', async () => {
    const { PublicKey } = await import('@solana/web3.js');
    const { c } = conn([
      { sig: 'fund', version: 'legacy', ixs: [transfer(F1, ME)] },
      { sig: 'bad', version: 0, ixs: [], broken: true },
    ]);
    await expect(fundersOf(c as never, new PublicKey(ME))).rejects.toThrow(/Internal error/);
    // a batch answer that does not cover every call, or a transport failure, throws too
    const short = conn([{ sig: 'fund', version: 'legacy', ixs: [transfer(F1, ME)] }]);
    short.c._rpcBatchRequest.mockImplementationOnce(async () => []);
    await expect(fundersOf(short.c as never, new PublicKey(ME))).rejects.toThrow(/every call/);
    const down = conn([{ sig: 'fund', version: 'legacy', ixs: [transfer(F1, ME)] }]);
    down.c._rpcBatchRequest.mockImplementationOnce(async () => { throw new Error('400 Bad Request'); });
    await expect(fundersOf(down.c as never, new PublicKey(ME))).rejects.toThrow(/400/);
  });

  it('no history: no read at all', async () => {
    const { PublicKey } = await import('@solana/web3.js');
    const { c } = conn([]);
    expect(await fundersOf(c as never, new PublicKey(ME))).toEqual([]);
    expect(c._rpcBatchRequest).not.toHaveBeenCalled();
  });
});
