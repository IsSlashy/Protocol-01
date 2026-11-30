/**
 * Test harness (not shipped): litesvm with the real zk_shielded and verifier v2
 * .so files (tools/litesvm-bridge), behind a local Solana JSON-RPC and
 * WebSocket endpoint, so pool-core's own Connection-based code (relayer runner,
 * mirror source, pool chain, wallet) runs unchanged against the real programs.
 * Signatures are not verified by the bridge; every program check runs for real.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { createInterface } from 'node:readline';
import type { AddressInfo } from 'node:net';
import WS from 'ws';
type WebSocket = { send(d: string): void; on(e: string, f: (m: unknown) => void): void; terminate(): void };
// ws 7 (hoisted here) has Server, newer ones WebSocketServer
const WebSocketServer = ((WS as unknown as { WebSocketServer?: unknown; Server?: unknown }).WebSocketServer ?? (WS as unknown as { Server: unknown }).Server) as new (o: { host: string; port: number }) => { on(e: 'connection', f: (ws: WebSocket) => void): void; clients: Set<WebSocket>; close(cb: () => void): void };
import bs58 from 'bs58';
import { ed25519Verify } from '../../src/relayer/claimSig.js';
import { getCompiledTransactionMessageDecoder, getTransactionDecoder } from '@solana/kit';
import { AddressLookupTableAccount, ComputeBudgetProgram, PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js';
import { appendFileSync } from 'node:fs';
import { expect } from 'vitest';
import { namedCuLimit, txKind, type IxLike } from '../../src/chain/cuLimits.js';
import { LOADER_V3, programDataAddress } from '../../src/chain/admin.js';

export interface BridgeIx { p: string; a: [string, boolean, boolean][]; d: string }
export interface ExecResult { ok: boolean; err?: string; logs: string[]; cu: number; slot: number; unix: number; preBalances?: number[]; postBalances?: number[] }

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

/**
 * S1/N1 (2026-11-30): litesvm's add_program writes the ProgramData account of an immutable program (no upgrade
 * authority), and the pool opens era 0 only under its upgrade authority: name `who` there (null: immutable again).
 * Bytes 12 to 45 of the account: the Option<Pubkey> of UpgradeableLoaderState::ProgramData.
 */
export async function setUpgradeAuthority(bridge: Bridge, program: PublicKey, who: PublicKey | null): Promise<void> {
  const pd = programDataAddress(program);
  const a = await bridge.get(pd);
  if (!a || a.owner !== LOADER_V3.toBase58() || a.data.length < 45) throw new Error(`no ProgramData account for ${program.toBase58()}`);
  const d = Uint8Array.from(a.data);
  d[12] = who ? 1 : 0;
  d.set(who ? who.toBytes() : new Uint8Array(32), 13);
  await bridge.call('set_account', { key: pd.toBase58(), lamports: a.lamports, owner: a.owner, data: Buffer.from(d).toString('base64') });
}

interface Landed extends Pick<ExecResult, 'preBalances' | 'postBalances'> { sig: string; slot: number; unix: number; ok: boolean; err?: string; logs: string[]; keys: string[]; legacy: unknown | null; fee: number; v1?: unknown | null; cu?: number; kind?: string; limit?: number | null; ixs?: BridgeIx[]; bytes?: number | null }

const SYSTEM = '11111111111111111111111111111111';

/**
 * merge-2026-11-08 repair (review): one instruction as an RPC node answers getTransaction with jsonParsed, for what the
 * mirror's first-funder read (fix 6, rpcSource.ts solSourceInto) looks at: a system transfer is parsed, any other
 * instruction comes as program id, accounts and data. Before, every encoding got the compiled message, so fix 6 read
 * no funder on litesvm.
 */
function parsedIx(ix: BridgeIx): Record<string, unknown> {
  const data = Buffer.from(ix.d, 'base64');
  if (ix.p === SYSTEM && data.length === 12 && data.readUInt32LE(0) === 2 && ix.a.length >= 2) {
    return { program: 'system', programId: SYSTEM, parsed: { type: 'transfer', info: { source: ix.a[0][0], destination: ix.a[1][0], lamports: Number(data.readBigUInt64LE(4)) } }, stackHeight: null };
  }
  return { programId: ix.p, accounts: ix.a.map((a) => a[0]), data: bs58.encode(data), stackHeight: null };
}

/**
 * privacy-2026-11 fix 8: every transaction the bridge ran, its kind (chain/cuLimits.ts txKind), the compute it used
 * (the bridge's compute_units_consumed, the whole transaction) and the limit it named. With P01_CU_OUT set, one JSON
 * line per transaction is appended there (scripts of the CU measurement).
 */
function cuRow(ixs: BridgeIx[], r: ExecResult, extra: Record<string, unknown>): { kind: string; limit: number | null } {
  const like: IxLike[] = ixs.map((ix) => ({ programId: ix.p, data: new Uint8Array(Buffer.from(ix.d, 'base64')) }));
  const kind = txKind(like);
  const limit = namedCuLimit(like);
  const out = process.env.P01_CU_OUT;
  if (out) {
    let file = '', test = '';
    try { const st = expect.getState(); file = (st.testPath ?? '').split(/[\/]/).pop() ?? ''; test = st.currentTestName ?? ''; } catch { /* outside a test */ }
    const ix = ixs.map((x, i) => ({ p: x.p, k: x.a.map((a) => a[0]), d: like[i].data.length <= 256 ? Buffer.from(like[i].data).toString('hex') : Buffer.from(like[i].data.subarray(0, 16)).toString('hex'), n: like[i].data.length }));
    appendFileSync(out, `${JSON.stringify({ file, test, kind, cu: r.cu, limit, ok: r.ok, err: r.err?.slice(0, 160) ?? null, ...extra, ix })}
`);
  }
  return { kind, limit };
}

const ED25519_PROGRAM = 'Ed25519SigVerify111111111111111111111111111';

/**
 * The Ed25519 precompile's check, on the host (as the WP8 Rust suite does): litesvm here runs no precompile, so the
 * shim verifies every Ed25519 instruction before sending (each offset in the instruction it names, u16::MAX =
 * itself) and a no-op stand-in runs at the precompile's address. Codes as the precompile's: 2 signature, 3 offsets, 4 size.
 */
export function hostEd25519(ixs: BridgeIx[]): { i: number; code: number } | null {
  const data = ixs.map((x) => Uint8Array.from(Buffer.from(x.d, 'base64')));
  for (let i = 0; i < ixs.length; i++) {
    if (ixs[i].p !== ED25519_PROGRAM) continue;
    const d = data[i];
    if (d.length < 2) return { i, code: 4 };
    for (let s = 0; s < d[0]; s++) {
      const o = 2 + 14 * s;
      if (d.length < o + 14) return { i, code: 4 };
      const u = (k: number) => d[o + k] | (d[o + k + 1] << 8);
      const at = (ixk: number, off: number, n: number) => { const src = ixk === 0xffff ? d : data[ixk]; return src && off + n <= src.length ? src.subarray(off, off + n) : null; };
      const sig = at(u(2), u(0), 64); const pk = at(u(6), u(4), 32); const msg = at(u(12), u(8), u(10));
      if (!sig || !pk || !msg) return { i, code: 3 };
      if (!ed25519Verify(pk, msg, sig)) return { i, code: 2 };
    }
  }
  return null;
}

/** The lookup tables a wire transaction loads (v0), so the shim can read them before decoding. */
export function lookupTablesOf(wire: Uint8Array): string[] {
  const tx = getTransactionDecoder().decode(wire);
  const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes) as unknown as { addressTableLookups?: { lookupTableAddress: string }[] };
  return (msg.addressTableLookups ?? []).map((l) => String(l.lookupTableAddress));
}

/** Decode any wire transaction (legacy, v0, v1) into its fee payer and instructions; a v0 lookup is resolved from
 * `tables` (address -> its addresses) into the full key list: static, then loaded writable, then loaded readonly. */
export function decodeWire(wire: Uint8Array, tables: Map<string, string[]> = new Map()): { sig: string; payer: string; ixs: BridgeIx[]; keys: string[]; header: { s: number; rs: number; ru: number }; legacy: unknown | null; v1?: unknown | null } {
  const tx = getTransactionDecoder().decode(wire);
  const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes) as unknown as {
    version: 'legacy' | 0 | 1; header: { numSignerAccounts: number; numReadonlySignerAccounts: number; numReadonlyNonSignerAccounts: number };
    staticAccounts: string[]; instructions: { programAddressIndex: number; accountIndices?: number[]; data?: Uint8Array }[];
    addressTableLookups?: { lookupTableAddress: string; writableIndexes?: number[]; readonlyIndexes?: number[]; writableIndices?: number[]; readonlyIndices?: number[] }[]; lifetimeToken: string;
    instructionHeaders?: { programAccountIndex: number }[]; instructionPayloads?: { instructionAccountIndices: number[]; instructionData: Uint8Array }[];
    configMask?: number; configValues?: { kind: string; value: number | bigint }[];
  };
  const loadedW: string[] = [];
  const loadedR: string[] = [];
  for (const l of msg.addressTableLookups ?? []) {
    const t = tables.get(String(l.lookupTableAddress));
    if (!t) throw new Error(`lookup table ${String(l.lookupTableAddress)} not loaded`);
    for (const i of l.writableIndexes ?? l.writableIndices ?? []) loadedW.push(t[i]);
    for (const i of l.readonlyIndexes ?? l.readonlyIndices ?? []) loadedR.push(t[i]);
  }
  const h = msg.header;
  const n = msg.staticAccounts.length;
  msg.staticAccounts = [...msg.staticAccounts, ...loadedW, ...loadedR];
  const signer = (i: number) => i < h.numSignerAccounts;
  const writable = (i: number) => (i >= n ? i < n + loadedW.length : i < h.numSignerAccounts ? i < h.numSignerAccounts - h.numReadonlySignerAccounts : i < n - h.numReadonlyNonSignerAccounts);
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
  const message = {
    accountKeys: msg.staticAccounts, recentBlockhash: msg.lifetimeToken,
    header: { numRequiredSignatures: h.numSignerAccounts, numReadonlySignedAccounts: h.numReadonlySignerAccounts, numReadonlyUnsignedAccounts: h.numReadonlyNonSignerAccounts },
    instructions: msg.instructions.map((ix) => ({ programIdIndex: ix.programAddressIndex, accounts: ix.accountIndices ?? [], data: bs58.encode(ix.data ?? new Uint8Array()), stackHeight: null })),
  };
  // fix-2026-10-11 D2: a v1 transaction is served as devnet serves it (version 1 asked for), -32015 otherwise
  const legacy = msg.version === 1 ? null : message;
  return { sig, payer: msg.staticAccounts[0], ixs, keys: msg.staticAccounts, header: { s: h.numSignerAccounts, rs: h.numReadonlySignerAccounts, ru: h.numReadonlyNonSignerAccounts }, legacy, v1: msg.version === 1 ? message : null };
}

const ZERO_SIG = bs58.encode(new Uint8Array(64));

export interface Shim {
  url: string; wsUrl: string; bridge: Bridge; landed: Landed[]; close(): Promise<void>; exec(payer: string, ixs: BridgeIx[]): Promise<ExecResult & { sig: string }>;
  /**
   * run2 relayer review (2026-11-09): a block height the test moves. Unset (the default, every other suite): a
   * blockhash never expires (lastValidBlockHeight 1,000,000,000) and getBlockHeight is the slot, as before. Set: a
   * blockhash read at height h is valid through h + 150, as on a cluster, so a test can let a signed transaction that
   * never landed expire (the journal of pool transactions, relayer/runner.ts priorPool).
   */
  blockHeight: (() => number) | null;
}

/** Start the JSON-RPC (port p) and WebSocket (port p + 1) endpoints over the bridge. */
export async function startShim(bridge: Bridge): Promise<Shim> {
  const landed: Landed[] = [];
  const bySig = new Map<string, Landed>();
  const inFlight = new Set<string>();
  const subs = new Map<number, { ws: WebSocket; kind: 'logs' | 'sig'; key: string }>();
  let subId = 1;
  let counter = 0;
  // run2 relayer review (2026-11-09): the test's block height, when it sets one (Shim.blockHeight)
  const hook: { blockHeight: (() => number) | null } = { blockHeight: null };

  async function record(d: ReturnType<typeof decodeWire> & { bytes?: number }, r: ExecResult, sigOverride?: string): Promise<Landed> {
    const sig = sigOverride ?? (d.sig === bs58.encode(new Uint8Array(64)) ? bs58.encode(Buffer.from(`synthetic-${++counter}`.padEnd(64, '.'))) : d.sig);
    const k = cuRow(d.ixs, r, { env: d.v1 ? 'v1' : d.legacy ? 'legacy' : 'other', bytes: d.bytes ?? null });
    const l: Landed = { sig, slot: r.slot, unix: r.unix, ok: r.ok, err: r.err, logs: r.logs, keys: d.keys, legacy: d.legacy, fee: 5_000 * d.header.s, v1: d.v1 ?? null, cu: r.cu, kind: k.kind, limit: k.limit, ixs: d.ixs, bytes: d.bytes ?? null };
    l.preBalances = r.preBalances;
    l.postBalances = r.postBalances;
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
    // the same message compiled as a legacy transaction, so getTransaction serves it to the mirror like any other
    const m = new Transaction({ feePayer: new PublicKey(payer), blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 0 })
      .add(...ixs.map((ix) => new TransactionInstruction({ programId: new PublicKey(ix.p), keys: ix.a.map(([k, sg, wr]) => ({ pubkey: new PublicKey(k), isSigner: sg, isWritable: wr })), data: Buffer.from(ix.d, 'base64') })))
      .compileMessage();
    const keys = m.accountKeys.map((k) => k.toBase58());
    const r = await bridge.call<ExecResult>('exec', { payer, ixs, balanceKeys: keys });
    const legacy = { accountKeys: keys, recentBlockhash: m.recentBlockhash, header: m.header, instructions: m.instructions.map((i) => ({ ...i, stackHeight: null })) };
    const l = await record({ sig: bs58.encode(new Uint8Array(64)), payer, ixs, keys, header: { s: m.header.numRequiredSignatures, rs: 0, ru: 0 }, legacy }, r);
    return { ...r, sig: l.sig };
  }
  const ctx = async () => ({ slot: (await bridge.call<{ slot: number }>('clock')).slot });
  const acct = (a: Awaited<ReturnType<Bridge['get']>>) => a && { data: [Buffer.from(a.data).toString('base64'), 'base64'], executable: a.executable, lamports: a.lamports, owner: a.owner, rentEpoch: 0, space: a.data.length };

  async function rpc(method: string, params: unknown[]): Promise<unknown> {
    switch (method) {
      case 'getLatestBlockhash': {
        // lane ext4-2 (D14): a new blockhash at every read, as a cluster has a new one every slot, so a transaction
        // signed again (a restarted worker, a re-signed send) gets a new signature, as it would there. The bridge does
        // not check blockhashes; litesvm's own stays fixed.
        return { context: await ctx(), value: { blockhash: bs58.encode(randomBytes(32)), lastValidBlockHeight: hook.blockHeight ? hook.blockHeight() + 150 : 1_000_000_000 } };
      }
      case 'getSlot': return (await ctx()).slot;
      case 'getBlockHeight': return hook.blockHeight ? hook.blockHeight() : (await ctx()).slot;
      case 'getMinimumBalanceForRentExemption': return (await bridge.call<{ lamports: number }>('rent', { len: params[0] })).lamports;
      case 'getBalance': return { context: await ctx(), value: (await bridge.get(String(params[0])))?.lamports ?? 0 };
      case 'getAccountInfo': return { context: await ctx(), value: acct(await bridge.get(String(params[0]))) };
      case 'getMultipleAccounts': return { context: await ctx(), value: await Promise.all((params[0] as string[]).map(async (k) => acct(await bridge.get(k)))) };
      case 'sendTransaction': {
        const wire = Uint8Array.from(Buffer.from(String(params[0]), 'base64'));
        const tables = new Map<string, string[]>();
        for (const a of lookupTablesOf(wire)) {
          const acc = await bridge.get(a);
          if (!acc) throw new Error(`lookup table ${a} missing`);
          tables.set(a, AddressLookupTableAccount.deserialize(acc.data).addresses.map((k) => k.toBase58()));
        }
        const d = { ...decodeWire(wire, tables), bytes: wire.length };
        // lane ext4-2 (D14): a cluster refuses a signature it has already processed, and charges nothing for it; the
        // bridge would run a rebroadcast of a landed transaction again and charge it. Answer with the signature, as an
        // RPC node does for a send it then drops.
        // A send still on its way through the bridge counts as processed too (the leader dedupes within a block).
        const real = d.sig !== ZERO_SIG;
        if (real && (bySig.has(d.sig) || inFlight.has(d.sig))) return d.sig;
        if (real) inFlight.add(d.sig);
        try {
          const bad = hostEd25519(d.ixs);
          if (bad) {
            const c = await bridge.call<{ slot: number; unix: number }>('clock');
            return (await record(d, { ok: false, err: `InstructionError(${bad.i}, Custom(${bad.code}))`, logs: [`host Ed25519 precompile check: instruction ${bad.i} refused with ${bad.code}`], cu: 0, slot: c.slot, unix: c.unix })).sig;
          }
          const r = await bridge.call<ExecResult>('exec', { payer: d.payer, ixs: d.ixs, balanceKeys: d.keys });
          return (await record(d, r)).sig;
        } finally {
          if (real) inFlight.delete(d.sig);
        }
      }
      case 'getSignatureStatuses': {
        const c = await ctx();
        return { context: c, value: (params[0] as string[]).map((s) => { const l = bySig.get(s); return l ? { slot: l.slot, confirmations: null, err: l.ok ? null : { InstructionError: l.err }, confirmationStatus: 'finalized' } : null; }) };
      }
      case 'getSignaturesForAddress': {
        const [addr, o] = params as [string, { before?: string; until?: string; limit?: number } | undefined];
        let all = landed.filter((l) => l.keys.includes(addr)).reverse();
        if (o?.until) { const u = all.findIndex((l) => l.sig === o.until); if (u >= 0) all = all.slice(0, u); }
        let start = 0;
        if (o?.before) start = all.findIndex((l) => l.sig === o.before) + 1;
        return all.slice(start, start + (o?.limit ?? 1_000)).map((l) => ({ signature: l.sig, slot: l.slot, err: l.ok ? null : { InstructionError: l.err }, memo: null, blockTime: l.unix, confirmationStatus: 'finalized' }));
      }
      case 'getTransaction': {
        const l = bySig.get(String(params[0]));
        if (!l || (!l.legacy && !l.v1)) return null;
        const max = (params[1] as { maxSupportedTransactionVersion?: number } | undefined)?.maxSupportedTransactionVersion;
        if (l.v1 && !(max !== undefined && max >= 1)) {
          throw Object.assign(new Error('Transaction version (1) is not supported by the requesting client. Please try the request again with the following configuration parameter: "maxSupportedTransactionVersion": 1'), { code: -32015 });
        }
        const parsed = (params[1] as { encoding?: string } | undefined)?.encoding === 'jsonParsed';
        return {
          slot: l.slot, blockTime: l.unix, version: l.v1 ? 1 : 'legacy',
          transaction: { signatures: [l.sig], message: parsed ? { accountKeys: l.keys.map((k, i) => ({ pubkey: k, signer: i === 0, writable: true, source: 'transaction' })), instructions: (l.ixs ?? []).map(parsedIx) } : l.v1 ?? l.legacy },
          meta: { err: l.ok ? null : { InstructionError: l.err }, fee: l.fee, logMessages: l.logs, preBalances: l.preBalances ?? l.keys.map(() => 0), postBalances: l.postBalances ?? l.keys.map(() => 0), innerInstructions: [], loadedAddresses: { writable: [], readonly: [] }, preTokenBalances: [], postTokenBalances: [], rewards: [], status: l.ok ? { Ok: null } : { Err: l.err }, computeUnitsConsumed: 0 },
        };
      }
      case 'getVersion': return { 'solana-core': 'litesvm-bridge', 'feature-set': 0 };
      case 'getGenesisHash': return '11111111111111111111111111111111';
      default: throw new Error(`method ${method} not served by the litesvm shim`);
    }
  }

  // run2 relayer repair (2026-11-10): what is still asked once close() began (a client that keeps polling holds its
  // keep-alive socket open, and server.close() then never ends: the afterAll hook of resumeRepair timed out at 300 s)
  let closing: Map<string, number> | null = null;
  const server: Server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', async () => {
      const body = JSON.parse(Buffer.concat(parts).toString('utf8')) as { id: unknown; method: string; params?: unknown[] } | { id: unknown; method: string; params?: unknown[] }[];
      const one = async (q: { id: unknown; method: string; params?: unknown[] }) => {
        if (closing) closing.set(q.method, (closing.get(q.method) ?? 0) + 1);
        try { return { jsonrpc: '2.0', id: q.id, result: await rpc(q.method, q.params ?? []) }; } catch (e) { if (process.env.P01_LITESVM_VERBOSE) console.log(`[shim] ${q.method}: ${(e as Error).stack}`); return { jsonrpc: '2.0', id: q.id, error: { code: (e as { code?: number }).code ?? -32601, message: (e as Error).message } }; }
      };
      const out = Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  // The wasm prover runs on this process's event loop: a V61 proof blocks it for longer than node's 5 s keep-alive
  // timeout, and the client's next request on the idle socket then met the socket the server was closing
  // ("fetch failed", lane ext4, logs 28 and 28b). Keep idle sockets open well past one proof.
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;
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
  const out: Shim = {
    url: `http://127.0.0.1:${port}`, wsUrl: `ws://127.0.0.1:${port + 1}`, bridge, landed, exec,
    get blockHeight() { return hook.blockHeight; }, set blockHeight(f) { hook.blockHeight = f; },
    async close() {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
      closing = new Map();
      await new Promise<void>((r) => {
        // 5 s for the requests in flight, then the sockets still open are closed and what kept them open is logged
        const t = setTimeout(() => {
          console.log(`[shim] close: sockets still open after 5 s, closed now; asked meanwhile: ${[...closing!].map(([m, n]) => `${m} ${n}`).join(', ') || 'nothing'}`);
          (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
        }, 5_000);
        server.close(() => { clearTimeout(t); r(); });
      });
      bridge.close();
    },
  };
  return out;
}

export const pk = (b: Uint8Array | string) => new PublicKey(b);
