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

const rpcError = (method: string, e: NonNullable<RawResponse['error']>) => Object.assign(new Error(`${method}: ${e.message ?? 'rpc error'}`), { code: e.code });

/** the raw JSON-RPC of a web3.js Connection (its private _rpcRequest: the same client, fetch and headers), unparsed */
export function rawRpcOfConnection(conn: Pick<Connection, 'rpcEndpoint'>): RawRpcCall {
  return async (method, params) => {
    const req = (conn as unknown as { _rpcRequest?: (m: string, a: unknown[]) => Promise<RawResponse> })._rpcRequest;
    if (typeof req !== 'function') throw new Error('this connection has no raw JSON-RPC request');
    const r = await req.call(conn, method, params);
    if (r?.error) throw rpcError(method, r.error);
    return r?.result ?? null;
  };
}

/** the version a -32015 answer names when it is newer than TX_VERSION_READ (none exists today), else null */
export function namedVersion(e: unknown): number | null {
  const named = (e as { code?: number } | null)?.code === UNSUPPORTED_VERSION ? /maxSupportedTransactionVersion\\?"?:\s*(\d+)/.exec(String((e as Error).message)) : null;
  const v = named ? Number(named[1]) : NaN;
  return v > TX_VERSION_READ && v <= 255 ? v : null;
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
    const v = namedVersion(e);
    if (v === null) throw e;
    t = await ask(v);
  }
  if (!t) return null;
  return { slot: t.slot, err: t.meta?.err ?? null, logMessages: t.meta?.logMessages ?? [] };
}

/** a raw JSON-RPC batch: one answer per call, in order */
export type RawRpcBatch = (calls: { method: string; params: unknown[] }[]) => Promise<RawResponse[]>;

/**
 * fix3: the raw JSON-RPC batch of a web3.js Connection (its private _rpcBatchRequest, the request getParsedTransactions
 * makes: the same client, fetch and route), unparsed. An answer that is not one entry per call throws.
 */
export function rawBatchOfConnection(conn: Pick<Connection, 'rpcEndpoint'>): RawRpcBatch {
  return async (calls) => {
    const req = (conn as unknown as { _rpcBatchRequest?: (r: { methodName: string; args: unknown[] }[]) => Promise<RawResponse[]> })._rpcBatchRequest;
    if (typeof req !== 'function') throw new Error('this connection has no raw JSON-RPC batch');
    const r = await req.call(conn, calls.map((c) => ({ methodName: c.method, args: c.params })));
    if (!Array.isArray(r) || r.length !== calls.length) throw new Error('the JSON-RPC batch did not answer every call');
    return r;
  };
}

/**
 * fix3: several transactions in one batch, whatever their version (the wallet guard's funders read: web3.js
 * getParsedTransactions asks version 0, and one v1 transaction made the whole read throw). Every one is asked at v1;
 * when one answers -32015 naming a newer version (none exists today), the whole list is asked once more at it; any
 * other error of any call throws. null where the RPC does not serve one (yet).
 */
export async function readTxsAnyVersion(batch: RawRpcBatch, sigs: readonly string[], o: { encoding: 'json' | 'jsonParsed'; commitment: 'confirmed' | 'finalized' }): Promise<unknown[]> {
  if (sigs.length === 0) return [];
  const ask = (v: number) => batch(sigs.map((s) => ({ method: 'getTransaction', params: [s, { encoding: o.encoding, commitment: o.commitment, maxSupportedTransactionVersion: v }] })));
  let rs = await ask(TX_VERSION_READ);
  let bad = rs.find((r) => r?.error);
  if (bad) {
    const v = namedVersion(rpcError('getTransaction', bad.error!));
    if (v === null) throw rpcError('getTransaction', bad.error!);
    rs = await ask(v);
    bad = rs.find((r) => r?.error);
    if (bad) throw rpcError('getTransaction', bad.error!);
  }
  return rs.map((r) => r?.result ?? null);
}
