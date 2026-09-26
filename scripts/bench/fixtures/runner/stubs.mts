/**
 * Local stand-ins for run.integration.test.mts: a JSON-RPC server that answers
 * like a devnet endpoint for the read methods run.mts uses before it spends,
 * and an API server for the two GETs of the purchase preflight. Both record
 * every request they receive, so a test can prove that nothing was sent
 * (no sendTransaction, no requestAirdrop, no POST).
 *
 * Nothing here reaches the network: both listen on 127.0.0.1 on a free port.
 * The keypair written by tempKeypair() is a throwaway, generated for the test,
 * written outside the repository and never printed.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Keypair } from '@solana/web3.js';

/** Devnet's genesis hash (live.mts DEVNET_GENESIS_HASH). */
export const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';

export interface Stub {
  url: string;
  /** JSON-RPC: the method names, in order. API: 'GET /path' or 'POST /path'. */
  received: string[];
  close: () => Promise<void>;
}

function body(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', (d) => { s += d; });
    req.on('end', () => resolve(s));
  });
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

function closer(server: Server): () => Promise<void> {
  return () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); });
}

/**
 * getGenesisHash -> devnet's hash; getSlot -> 1000; getBalance -> `balance`;
 * getAccountInfo -> null. Any other method is recorded and answered with a
 * JSON-RPC error, so a send can never look like it succeeded.
 */
export async function startRpcStub(o: { balance: number; echoUrlWith500?: boolean }): Promise<Stub> {
  const received: string[] = [];
  if (o.echoUrlWith500) {
    // A provider that answers every call HTTP 500 and echoes the request URL
    // (query string included) in its body, as some error pages do.
    const server = createServer(async (req, res) => {
      const text = await body(req);
      try { received.push(String((JSON.parse(text) as { method?: unknown }).method)); } catch { received.push('?'); }
      res.writeHead(500, { 'content-type': 'text/plain' }).end(`upstream error for ${req.url}`);
    });
    return { url: await listen(server), received, close: closer(server) };
  }
  const answer = (m: { id?: unknown; method?: unknown }) => {
    const method = String(m.method);
    received.push(method);
    const ctx = { context: { slot: 1000, apiVersion: '2.0.0' } };
    switch (method) {
      case 'getGenesisHash': return { jsonrpc: '2.0', id: m.id, result: DEVNET_GENESIS };
      case 'getSlot': return { jsonrpc: '2.0', id: m.id, result: 1000 };
      case 'getBalance': return { jsonrpc: '2.0', id: m.id, result: { ...ctx, value: o.balance } };
      case 'getAccountInfo': return { jsonrpc: '2.0', id: m.id, result: { ...ctx, value: null } };
      default: return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `stub: ${method} is not served` } };
    }
  };
  const server = createServer(async (req, res) => {
    const text = await body(req);
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { res.writeHead(400).end(); return; }
    const out = Array.isArray(parsed) ? parsed.map(answer) : answer(parsed as { id?: unknown; method?: unknown });
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
  });
  return { url: await listen(server), received, close: closer(server) };
}

/**
 * GET /api/claim-for-payment and GET /api/issue-note with the shapes of
 * apps/web/app/api/{claim-for-payment,issue-note}/route.ts. `exchange` is what
 * the claim route reports (false on master since close-v1 F70). Every other
 * request, and every POST, is recorded and answered 405.
 */
export async function startApiStub(o: { exchange: boolean }): Promise<Stub> {
  const received: string[] = [];
  const till = Keypair.generate().publicKey.toBase58();
  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    received.push(`${req.method} ${u.pathname}`);
    await body(req);
    const json = (v: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    if (req.method === 'GET' && u.pathname === '/api/claim-for-payment') {
      json({ ok: true, configured: true, till, priceLamports: 1_000_000_000, withdrawalFloorLamports: 995_000_000, exchange: o.exchange, exchangeLegacyCutoff: null, reasons: [] });
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/issue-note') {
      json({ ok: true, configured: true, inventorySize: 100, issuableNow: true, denomination: 1, token: 'SOL', reasons: [] });
      return;
    }
    res.writeHead(405).end();
  });
  return { url: await listen(server), received, close: closer(server) };
}

/** A throwaway devnet keypair file in a new temp directory (outside the repository). */
export function tempKeypair(): { file: string; dir: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'styx-bench-runner-key-'));
  const file = path.join(dir, 'throwaway.json');
  writeFileSync(file, JSON.stringify(Array.from(Keypair.generate().secretKey)));
  return { file, dir };
}
