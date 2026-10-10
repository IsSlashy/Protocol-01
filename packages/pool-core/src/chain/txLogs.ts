/**
 * fix-2026-10-11 D2 (verify F2): one transaction's slot, error and logs, whatever its version. getTransaction with
 * maxSupportedTransactionVersion 0 answers -32015 for a v1 transaction (SIMD-0385, active on devnet and mainnet), and
 * anyone can land a cheap one naming the pool program: the relayer's open-epoch tail read then failed until the epoch
 * ended, and the wallet's polled feed dropped the rest of its batch. web3.js 1.x cannot parse a v1 answer, so the read
 * is a raw JSON-RPC call through the connection's own transport (its fetch: the same read route), logs and slot only.
 * Browser-safe.
 */
import type { Connection } from '@solana/web3.js';

export interface TxLogs { slot: number; err: unknown; logMessages: string[] }

/** a raw JSON-RPC call: the result, or a throw carrying the RPC's error code */
export type RawRpcCall = (method: string, params: unknown[]) => Promise<unknown>;

/** the version read first: v1 is the newest one on devnet and mainnet (measured 2026-10-10, V/v05-v1probe-devnet.txt) */
export const TX_VERSION_READ = 1;
/** the RPC's answer to a transaction newer than the version asked for */
export const UNSUPPORTED_VERSION = -32015;

type RawResponse = { result?: unknown; error?: { code?: number; message?: string } };

/** the raw JSON-RPC of a web3.js Connection (its private _rpcRequest: the same client, fetch and headers), unparsed */
export function rawRpcOfConnection(conn: Pick<Connection, 'rpcEndpoint'>): RawRpcCall {
  return async (method, params) => {
    const req = (conn as unknown as { _rpcRequest?: (m: string, a: unknown[]) => Promise<RawResponse> })._rpcRequest;
    if (typeof req !== 'function') throw new Error('this connection has no raw JSON-RPC request');
    const r = await req.call(conn, method, params);
    if (r?.error) throw Object.assign(new Error(`${method}: ${r.error.message ?? 'rpc error'}`), { code: r.error.code });
    return r?.result ?? null;
  };
}

/**
 * The transaction's slot, error and logs, or null when the RPC does not serve it (yet). A transaction of a version
 * newer than v1 (none exists today) is asked again once at the version the RPC's -32015 names; any other failure
 * throws: the caller fails closed for that transaction.
 */
export async function readTxLogs(raw: RawRpcCall, sig: string, commitment: 'confirmed' | 'finalized'): Promise<TxLogs | null> {
  const ask = (v: number) => raw('getTransaction', [sig, { encoding: 'json', commitment, maxSupportedTransactionVersion: v }]) as Promise<{ slot: number; meta?: { err?: unknown; logMessages?: string[] | null } | null } | null>;
  let t;
  try {
    t = await ask(TX_VERSION_READ);
  } catch (e) {
    const named = (e as { code?: number }).code === UNSUPPORTED_VERSION ? /maxSupportedTransactionVersion\\?"?:\s*(\d+)/.exec((e as Error).message) : null;
    const v = named ? Number(named[1]) : NaN;
    if (!(v > TX_VERSION_READ && v <= 255)) throw e;
    t = await ask(v);
  }
  if (!t) return null;
  return { slot: t.slot, err: t.meta?.err ?? null, logMessages: t.meta?.logMessages ?? [] };
}
