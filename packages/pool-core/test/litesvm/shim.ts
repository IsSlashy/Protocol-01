/**
 * Test harness (not shipped): litesvm with the real zk_shielded and verifier v2
 * .so files (tools/litesvm-bridge), behind a local Solana JSON-RPC and
 * WebSocket endpoint, so pool-core's own Connection-based code (relayer runner,
 * mirror source, pool chain, wallet) runs unchanged against the real programs.
 * Signatures are not verified by the bridge; every program check runs for real.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { createInterface } from 'node:readline';
import type { AddressInfo } from 'node:net';
import WS from 'ws';
type WebSocket = { send(d: string): void; on(e: string, f: (m: unknown) => void): void; terminate(): void };
// ws 7 (hoisted here) has Server, newer ones WebSocketServer
const WebSocketServer = ((WS as unknown as { WebSocketServer?: unknown; Server?: unknown }).WebSocketServer ?? (WS as unknown as { Server: unknown }).Server) as new (o: { host: string; port: number }) => { on(e: 'connection', f: (ws: WebSocket) => void): void; clients: Set<WebSocket>; close(cb: () => void): void };
import bs58 from 'bs58';
import { getCompiledTransactionMessageDecoder, getTransactionDecoder } from '@solana/kit';
import { ComputeBudgetProgram, PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js';

export interface BridgeIx { p: string; a: [string, boolean, boolean][]; d: string }
export interface ExecResult { ok: boolean; err?: string; logs: string[]; cu: number; slot: number; unix: number }

export class Bridge {
  private proc: ChildProcessWithoutNullStreams;
  private waiting = new Map<number, (v: unknown) => void>();
  private next = 1;
  constructor(exe: string) {
    this.proc = spawn(exe, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    createInterface({ input: this.proc.stdout }).on('line', (l) => {
      const v = JSON.parse(l) as { id: number };
      this.waiting.get(v.id)?.(v);
      this.waiting.delete(v.id);
    });
    let err = '';
    this.proc.stderr.on('data', (c: Buffer) => { err = (err + c.toString()).slice(-4_000); });
    this.proc.on('exit', (code) => {
      this.dead = `bridge exited ${code}: ${err}`;
      for (const [, k] of this.waiting) k({ error: this.dead });
      this.waiting.clear();
    });
  }
  private dead: string | null = null;
  call<T = Record<string, unknown>>(op: string, args: Record<string, unknown> = {}): Promise<T> {
    const id = this.next++;
    if (this.dead) return Promise.reject(new Error(this.dead));
    return new Promise((ok, fail) => {
      this.waiting.set(id, (v: unknown) => { const e = (v as { error?: string } | null)?.error; if (e) fail(new Error(e)); else ok(v as T); });
      this.proc.stdin.write(JSON.stringify({ op, ...args, id }) + '\n');
    });
  }
  async get(key: PublicKey | string): Promise<{ lamports: number; owner: string; data: Uint8Array; executable: boolean } | null> {
    const r = await this.call<{ lamports: number; owner: string; data: string; executable: boolean } | null>('get', { key: key.toString() });
    if (!r || (r as { lamports?: number }).lamports === undefined) return null;
    return { ...r, data: Uint8Array.from(Buffer.from(r.data, 'base64')) };
  }
  close() { this.proc.kill(); }
}

interface Landed { sig: string; slot: number; unix: number; ok: boolean; err?: string; logs: string[]; keys: string[]; legacy: unknown | null; fee: number }

/** Decode any wire transaction (legacy, v0 without lookups, v1) into its fee payer and instructions. */
export function decodeWire(wire: Uint8Array): { sig: string; payer: string; ixs: BridgeIx[]; keys: string[]; header: { s: number; rs: number; ru: number }; legacy: unknown | null } {
  const tx = getTransactionDecoder().decode(wire);
  const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes) as unknown as {
    version: 'legacy' | 0 | 1; header: { numSignerAccounts: number; numReadonlySignerAccounts: number; numReadonlyNonSignerAccounts: number };
    staticAccounts: string[]; instructions: { programAddressIndex: number; accountIndices?: number[]; data?: Uint8Array }[];
    addressTableLookups?: unknown[]; lifetimeToken: string;
    instructionHeaders?: { programAccountIndex: number }[]; instructionPayloads?: { instructionAccountIndices: number[]; instructionData: Uint8Array }[];
    configMask?: number; configValues?: { kind: string; value: number | bigint }[];
  };
  if (msg.addressTableLookups && msg.addressTableLookups.length) throw new Error('lookup tables are not served by this harness');
  const h = msg.header;
  const n = msg.staticAccounts.length;
  const signer = (i: number) => i < h.numSignerAccounts;
  const writable = (i: number) => (i < h.numSignerAccounts ? i < h.numSignerAccounts - h.numReadonlySignerAccounts : i < n - h.numReadonlyNonSignerAccounts);
  // v1 (SIMD-0385) splits each instruction into a header and a payload; legacy and v0 keep one list
  const list = msg.version === 1
    ? msg.instructionHeaders!.map((hd, i) => ({ programAddressIndex: hd.programAccountIndex, accountIndices: msg.instructionPayloads![i].instructionAccountIndices, data: msg.instructionPayloads![i].instructionData }))
    : msg.instructions;
  msg.instructions = list;
  const ixs: BridgeIx[] = list.map((ix) => ({
    p: msg.staticAccounts[ix.programAddressIndex],
    a: (ix.accountIndices ?? []).map((i) => [msg.staticAccounts[i], signer(i), writable(i)] as [string, boolean, boolean]),
    d: Buffer.from(ix.data ?? new Uint8Array()).toString('base64'),
  }));
  // config values in mask order: bit 0 priority fee (u64), bit 1 compute unit limit (u32), bit 2 loaded accounts limit
  const cuLimit = msg.version === 1 && msg.configMask !== undefined && msg.configMask & 2 ? Number(msg.configValues![msg.configMask & 1 ? 1 : 0].value) : 0;
  if (cuLimit) {
    const cu = ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit });
    ixs.unshift({ p: cu.programId.toBase58(), a: [], d: Buffer.from(cu.data).toString('base64') });
  }
  const sigBytes = Object.values(tx.signatures)[0] as Uint8Array | null;
  const sig = bs58.encode(sigBytes ?? new Uint8Array(64));
  const legacy = msg.version === 1 ? null : {
    accountKeys: msg.staticAccounts, recentBlockhash: msg.lifetimeToken,
    header: { numRequiredSignatures: h.numSignerAccounts, numReadonlySignedAccounts: h.numReadonlySignerAccounts, numReadonlyUnsignedAccounts: h.numReadonlyNonSignerAccounts },
    instructions: msg.instructions.map((ix) => ({ programIdIndex: ix.programAddressIndex, accounts: ix.accountIndices ?? [], data: bs58.encode(ix.data ?? new Uint8Array()), stackHeight: null })),
  };
  return { sig, payer: msg.staticAccounts[0], ixs, keys: msg.staticAccounts, header: { s: h.numSignerAccounts, rs: h.numReadonlySignerAccounts, ru: h.numReadonlyNonSignerAccounts }, legacy };
}

export interface Shim { url: string; wsUrl: string; bridge: Bridge; landed: Landed[]; close(): Promise<void>; exec(payer: string, ixs: BridgeIx[]): Promise<ExecResult & { sig: string }> }

/** Start the JSON-RPC (port p) and WebSocket (port p + 1) endpoints over the bridge. */
export async function startShim(bridge: Bridge): Promise<Shim> {
  const landed: Landed[] = [];
  const bySig = new Map<string, Landed>();
  const subs = new Map<number, { ws: WebSocket; kind: 'logs' | 'sig'; key: string }>();
  let subId = 1;
  let counter = 0;

  async function record(d: ReturnType<typeof decodeWire>, r: ExecResult, sigOverride?: string): Promise<Landed> {
    const sig = sigOverride ?? (d.sig === bs58.encode(new Uint8Array(64)) ? bs58.encode(Buffer.from(`synthetic-${++counter}`.padEnd(64, '.'))) : d.sig);
    const l: Landed = { sig, slot: r.slot, unix: r.unix, ok: r.ok, err: r.err, logs: r.logs, keys: d.keys, legacy: d.legacy, fee: 5_000 * d.header.s };
    landed.push(l); bySig.set(sig, l);
    for (const [id, s] of subs) {
      if (s.kind === 'sig' && s.key === sig) {
        s.ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'signatureNotification', params: { result: { context: { slot: r.slot }, value: { err: r.ok ? null : { InstructionError: r.err } } }, subscription: id } }));
        subs.delete(id);
      }
      if (s.kind === 'logs' && d.keys.includes(s.key)) {
        s.ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'logsNotification', params: { result: { context: { slot: r.slot }, value: { signature: sig, err: r.ok ? null : { InstructionError: r.err }, logs: r.logs } }, subscription: id } }));
      }
    }
    return l;
  }
  async function exec(payer: string, ixs: BridgeIx[]) {
    const r = await bridge.call<ExecResult>('exec', { payer, ixs });
    // the same message compiled as a legacy transaction, so getTransaction serves it to the mirror like any other
    const m = new Transaction({ feePayer: new PublicKey(payer), blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 0 })
      .add(...ixs.map((ix) => new TransactionInstruction({ programId: new PublicKey(ix.p), keys: ix.a.map(([k, sg, wr]) => ({ pubkey: new PublicKey(k), isSigner: sg, isWritable: wr })), data: Buffer.from(ix.d, 'base64') })))
      .compileMessage();
    const keys = m.accountKeys.map((k) => k.toBase58());
    const legacy = { accountKeys: keys, recentBlockhash: m.recentBlockhash, header: m.header, instructions: m.instructions.map((i) => ({ ...i, stackHeight: null })) };
    const l = await record({ sig: bs58.encode(new Uint8Array(64)), payer, ixs, keys, header: { s: m.header.numRequiredSignatures, rs: 0, ru: 0 }, legacy }, r);
    return { ...r, sig: l.sig };
  }
  const ctx = async () => ({ slot: (await bridge.call<{ slot: number }>('clock')).slot });
  const acct = (a: Awaited<ReturnType<Bridge['get']>>) => a && { data: [Buffer.from(a.data).toString('base64'), 'base64'], executable: a.executable, lamports: a.lamports, owner: a.owner, rentEpoch: 0, space: a.data.length };

  async function rpc(method: string, params: unknown[]): Promise<unknown> {
    switch (method) {
      case 'getLatestBlockhash': {
        const b = await bridge.call<{ blockhash: string }>('blockhash');
        return { context: await ctx(), value: { blockhash: b.blockhash, lastValidBlockHeight: 1_000_000_000 } };
      }
      case 'getSlot': case 'getBlockHeight': return (await ctx()).slot;
      case 'getMinimumBalanceForRentExemption': return (await bridge.call<{ lamports: number }>('rent', { len: params[0] })).lamports;
      case 'getBalance': return { context: await ctx(), value: (await bridge.get(String(params[0])))?.lamports ?? 0 };
      case 'getAccountInfo': return { context: await ctx(), value: acct(await bridge.get(String(params[0]))) };
      case 'getMultipleAccounts': return { context: await ctx(), value: await Promise.all((params[0] as string[]).map(async (k) => acct(await bridge.get(k)))) };
      case 'sendTransaction': {
        const wire = Uint8Array.from(Buffer.from(String(params[0]), 'base64'));
        const d = decodeWire(wire);
        const r = await bridge.call<ExecResult>('exec', { payer: d.payer, ixs: d.ixs });
        return (await record(d, r)).sig;
      }
      case 'getSignatureStatuses': {
        const c = await ctx();
        return { context: c, value: (params[0] as string[]).map((s) => { const l = bySig.get(s); return l ? { slot: l.slot, confirmations: null, err: l.ok ? null : { InstructionError: l.err }, confirmationStatus: 'finalized' } : null; }) };
      }
      case 'getSignaturesForAddress': {
        const [addr, o] = params as [string, { before?: string; limit?: number } | undefined];
        const all = landed.filter((l) => l.keys.includes(addr)).reverse();
        let start = 0;
        if (o?.before) start = all.findIndex((l) => l.sig === o.before) + 1;
        return all.slice(start, start + (o?.limit ?? 1_000)).map((l) => ({ signature: l.sig, slot: l.slot, err: l.ok ? null : { InstructionError: l.err }, memo: null, blockTime: l.unix, confirmationStatus: 'finalized' }));
      }
      case 'getTransaction': {
        const l = bySig.get(String(params[0]));
        if (!l || !l.legacy) return null;
        return {
          slot: l.slot, blockTime: l.unix, version: 'legacy',
          transaction: { signatures: [l.sig], message: l.legacy },
          meta: { err: l.ok ? null : { InstructionError: l.err }, fee: l.fee, logMessages: l.logs, preBalances: l.keys.map(() => 0), postBalances: l.keys.map(() => 0), innerInstructions: [], loadedAddresses: { writable: [], readonly: [] }, preTokenBalances: [], postTokenBalances: [], rewards: [], status: l.ok ? { Ok: null } : { Err: l.err }, computeUnitsConsumed: 0 },
        };
      }
      case 'getVersion': return { 'solana-core': 'litesvm-bridge', 'feature-set': 0 };
      case 'getGenesisHash': return '11111111111111111111111111111111';
      default: throw new Error(`method ${method} not served by the litesvm shim`);
    }
  }

  const server: Server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', async () => {
      const body = JSON.parse(Buffer.concat(parts).toString('utf8')) as { id: unknown; method: string; params?: unknown[] } | { id: unknown; method: string; params?: unknown[] }[];
      const one = async (q: { id: unknown; method: string; params?: unknown[] }) => {
        try { return { jsonrpc: '2.0', id: q.id, result: await rpc(q.method, q.params ?? []) }; } catch (e) { if (process.env.P01_LITESVM_VERBOSE) console.log(`[shim] ${q.method}: ${(e as Error).stack}`); return { jsonrpc: '2.0', id: q.id, error: { code: -32601, message: (e as Error).message } }; }
      };
      const out = Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  // web3.js derives the WebSocket endpoint as the HTTP port + 1: take a pair of free ports, retrying when another
  // process already holds port + 1 (gate r1: EADDRINUSE, then a foreign server answered the client's upgrade with 403)
  let port = 0;
  let wss!: InstanceType<typeof WebSocketServer>;
  for (let tries = 0; ; tries++) {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    port = (server.address() as AddressInfo).port;
    const cand = new WebSocketServer({ host: '127.0.0.1', port: port + 1 }) as InstanceType<typeof WebSocketServer> & { once(e: string, f: (x?: unknown) => void): void };
    const ok = await new Promise<boolean>((r) => { cand.once('listening', () => r(true)); cand.once('error', () => r(false)); });
    if (ok) { wss = cand; break; }
    await new Promise<void>((r) => server.close(() => r()));
    if (tries >= 30) throw new Error('litesvm shim: no free port pair for HTTP and WebSocket');
  }
  wss.on('connection', (ws) => {
    ws.on('message', (m) => {
      const q = JSON.parse(String(m)) as { id: number; method: string; params: unknown[] };
      if (q.method === 'logsSubscribe') {
        const f = q.params[0] as { mentions?: string[] } | string;
        const key = typeof f === 'object' && f.mentions ? f.mentions[0] : '*';
        const id = subId++;
        subs.set(id, { ws, kind: 'logs', key });
        ws.send(JSON.stringify({ jsonrpc: '2.0', result: id, id: q.id }));
      } else if (q.method === 'signatureSubscribe') {
        const id = subId++;
        subs.set(id, { ws, kind: 'sig', key: String(q.params[0]) });
        ws.send(JSON.stringify({ jsonrpc: '2.0', result: id, id: q.id }));
      } else if (/Unsubscribe$/.test(q.method)) {
        subs.delete(Number(q.params[0]));
        ws.send(JSON.stringify({ jsonrpc: '2.0', result: true, id: q.id }));
      } else ws.send(JSON.stringify({ jsonrpc: '2.0', error: { code: -32601, message: 'no' }, id: q.id }));
    });
  });
  return {
    url: `http://127.0.0.1:${port}`, wsUrl: `ws://127.0.0.1:${port + 1}`, bridge, landed, exec,
    async close() { for (const c of wss.clients) c.terminate(); await new Promise<void>((r) => wss.close(() => r())); await new Promise<void>((r) => server.close(() => r())); bridge.close(); },
  };
}

export const pk = (b: Uint8Array | string) => new PublicKey(b);
