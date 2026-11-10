/**
 * run2 item 4 (2026-11-08): no shipped flow names a lease record in a full chunk.
 *
 * A write_chunk that names its buffer's lease record (a one-time key leasing a PUBLIC pool buffer: planFlow with a
 * lease that is not an operator lease, chain/flow.ts:57) is 4,110 bytes as a v1 transaction when its chunk is full
 * (3,840 bytes): over V1_MAX_WIRE_BYTES 4,096, so encodeV1 refuses it and no client can send it (T7 finding,
 * reports/t7.md, 2026-11-04 22:28). The runner's two flows never build one: a per-flow buffer has no lease, and an
 * operator lease (operator: true) names no record in its chunks. The first two tests drive both flows of the shipped
 * runner and fail if a chunk transaction names anything but its signer and its buffer, or passes 4,096 bytes. The third
 * one pins the arithmetic of the unused leased path, so a change to the chunk size, the encoder or the cap shows here.
 *
 * Review of 2026-11-09: those three drive the runner's two current modes only, and a NEW caller (a wallet flow that
 * leases a public pool buffer, which is what white paper claim W60 describes) would pass them and fail only on a
 * cluster, where encodeV1 refuses 4,110 bytes (the litesvm bridge has no wire-size check). The last test reads the
 * shipped sources (every package's src and the three apps, tests and builds left out): planFlow is called by the
 * runner alone, the runner hands it no lease but an operator one, and no other code builds a write_chunk.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Keypair, PublicKey, SystemProgram, type TransactionInstruction } from '@solana/web3.js';
import { createChainRunner, type RpcLike } from '../src/relayer/runner.js';
import { createOperatorPool } from '../src/relayer/operatorPool.js';
import { NfModel } from '../src/chain/nft.js';
import { planFlow } from '../src/chain/flow.js';
import { withCuLimit } from '../src/chain/cuLimits.js';
import { compileV1, encodeV1, V1_MAX_WIRE_BYTES } from '../src/chain/txv1.js';
import { CHUNK_BYTES, CHUNKS, LAST_CHUNK_BYTES, PROOF_BYTES_V61, RECORD_BYTES } from '../src/constants.js';
import { platformCsprng, randomBytes, randomCanonicalLimbs } from '../src/rng.js';
import { disc, pdas, VERIFIER_V2 } from '../src/chain/ix.js';
import { bufferPayload } from '../src/vjs.js';
import type { Submission } from '../src/relayer/submission.js';

type Sent = { ixs: TransactionInstruction[]; bytes: number };

function sub(): Submission {
  const statement = randomCanonicalLimbs(platformCsprng, 40);
  statement.fill(0, 21 * 8, 22 * 8); // v_out = 0: internal payment
  statement.fill(0, 28 * 8, 33 * 8); // PK = 0: not a claim
  return { mode: 'immediate', kind: 'real', statement, proof: randomBytes(platformCsprng, PROOF_BYTES_V61), records: [new Uint8Array(RECORD_BYTES), new Uint8Array(RECORD_BYTES)], recipient: new Uint8Array(32) };
}

const rpc = (): RpcLike => {
  let n = 0;
  return {
    name: 'a',
    latestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1_000 }),
    sendRaw: async () => `a-${n++}`,
    confirmed: async () => {},
  };
};
const pa = async () => ({ era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 });

const isChunk = (ix: TransactionInstruction) => ix.programId.equals(VERIFIER_V2) && Buffer.from(ix.data.subarray(0, 8)).equals(Buffer.from(disc('write_chunk')));
/** chunk length field of a write_chunk: discriminator 8, chunk index 1, then u32 LE */
const chunkLen = (ix: TransactionInstruction) => ix.data.readUInt32LE(9);

/** every chunk transaction of a run: one write_chunk naming exactly the signer and the buffer, within the v1 cap */
function checkChunks(log: Sent[], signer: PublicKey, buffer: PublicKey): Sent[] {
  const chunks = log.filter((l) => l.ixs.some(isChunk));
  expect(chunks.length).toBe(CHUNKS);
  for (const c of chunks) {
    const w = c.ixs.filter(isChunk);
    expect(w.length).toBe(1);
    expect(w[0].keys.map((k) => k.pubkey.toBase58()), 'a chunk names its signer and its buffer, nothing else').toEqual([signer.toBase58(), buffer.toBase58()]);
    expect(c.bytes, `chunk transaction of ${c.bytes} bytes`).toBeLessThanOrEqual(V1_MAX_WIRE_BYTES);
  }
  // not vacuous: the full chunks (3,840 bytes) and the short last one went through this check
  const lens = chunks.map((c) => chunkLen(c.ixs.find(isChunk)!)).sort((a, b) => a - b);
  expect(lens.filter((l) => l === CHUNK_BYTES).length).toBe(CHUNKS - 1);
  expect(lens[0]).toBe(LAST_CHUNK_BYTES);
  return chunks;
}

describe('no shipped flow names a lease record in a full chunk (run2 item 4)', () => {
  it('a per-flow buffer: 61 chunk transactions name the signer and the buffer only, the largest within 4,096 bytes', async () => {
    const log: Sent[] = [];
    const signer = Keypair.generate();
    const runner = createChainRunner({
      rpcs: [rpc()], signer, bufferRentLamports: 1_228_000_000, digest: () => new Uint8Array(32), rowOf: async () => 3n,
      nfModel: async () => new NfModel(), pa,
      onSend: (_n, ixs, bytes) => log.push({ ixs, bytes }),
      rebroadcastMs: 0,
    });
    await runner.runFlow(sub(), { openNextTree: false, endpoints: [] });
    // the per-flow buffer is the account tx A creates
    const buffer = log[0].ixs.find((ix) => ix.programId.equals(SystemProgram.programId))!.keys[1].pubkey;
    const chunks = checkChunks(log, signer.publicKey, buffer);
    expect(log.some((l) => l.ixs.some((ix) => ix.keys.some((k) => k.pubkey.equals(pdas.lease(buffer)))))).toBe(false);
    console.log(`per-flow chunk transactions: largest ${Math.max(...chunks.map((c) => c.bytes))} B (cap ${V1_MAX_WIRE_BYTES})`);
  });

  it('an operator lease: the chunks name no lease record, the other stages of the same flow do', async () => {
    const log: Sent[] = [];
    const signer = Keypair.generate();
    const buf = Keypair.generate().publicKey;
    // a live operator lease record (verifier lease layout: discriminator, lessee at 40, nonce at 72, leased at 96)
    const lease = new Uint8Array(104);
    lease.set(new TextEncoder().encode('P1V2LSE'), 0);
    let leased = false;
    const runner = createChainRunner({
      rpcs: [rpc()], signer, bufferRentLamports: 1_228_000_000, digest: () => new Uint8Array(32), rowOf: async () => 3n,
      nfModel: async () => new NfModel(), pa,
      operatorPool: createOperatorPool([buf]),
      account: async (k) => {
        if (!k.equals(pdas.lease(buf))) return null;
        const d = lease.slice();
        d.set(signer.publicKey.toBytes(), 40);
        new DataView(d.buffer).setBigUint64(72, leased ? 6n : 5n, true);
        d[96] = leased ? 1 : 0;
        return d;
      },
      slot: async () => 100n,
      precheck: async () => null,
      onSend: (_n, ixs, bytes) => { leased = true; log.push({ ixs, bytes }); },
      rebroadcastMs: 0,
      era: 0n,
    });
    await runner.runFlow(sub(), { openNextTree: false, endpoints: [] });
    const record = pdas.lease(buf);
    const chunks = checkChunks(log, signer.publicKey, buf);
    // the flow is a leased one: its verify, aggregation and pool transactions name the record
    const others = log.filter((l) => !chunks.includes(l));
    expect(others.filter((l) => l.ixs.some((ix) => ix.keys.some((k) => k.pubkey.equals(record)))).length).toBeGreaterThan(0);
    console.log(`operator-lease chunk transactions: largest ${Math.max(...chunks.map((c) => c.bytes))} B (cap ${V1_MAX_WIRE_BYTES})`);
  });

  it('the unused leased path, pinned: a full chunk naming its lease record is 4,110 bytes and refused; 4,077 without it', () => {
    const signer = Keypair.generate().publicKey;
    const buffer = Keypair.generate().publicKey;
    const s = sub();
    const life = { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1_000 };
    const plan = (lease?: { record: PublicKey; nonce: bigint; operator?: boolean }) => planFlow({
      submitter: signer, buffer, lease, payload: bufferPayload(s.proof, s.records), statement: s.statement, digest: new Uint8Array(32),
      pa: { era: 0n, queue: buffer, cptable: buffer, nfTree: () => buffer, currentTree: 0 }, g: 0, recipient: signer, stage: new Uint8Array(0),
    });
    // the runner's encoding of a transaction that does not fit a legacy one (relayer/runner.ts wireOf)
    const wire = (ixs: TransactionInstruction[]): number => {
      const { messageBytes, signers } = compileV1(withCuLimit(ixs), signer, life);
      try {
        return encodeV1(messageBytes, signers, () => new Uint8Array(64)).length;
      } catch (e) {
        const m = /v1 transaction: (\d+) bytes > (\d+)/.exec((e as Error).message);
        if (!m) throw e;
        return -Number(m[1]);
      }
    };
    const record = pdas.lease(buffer);
    const leased = plan({ record, nonce: 6n });
    const operator = plan({ record, nonce: 6n, operator: true });
    const perFlow = plan();
    expect(leased.chunks[0][0].keys.map((k) => k.pubkey.toBase58())).toEqual([signer, buffer, record].map((k) => k.toBase58()));
    // 4,110 = 4,077 + 32 (the record's address in the message) + 1 (its index in the instruction): 14 bytes over the cap
    expect(wire(leased.chunks[0])).toBe(-4_110);
    expect(wire(operator.chunks[0])).toBe(4_077);
    expect(wire(perFlow.chunks[0])).toBe(4_077);
    // the short last chunk (2,432 bytes) fits even with the record
    expect(wire(leased.chunks[CHUNKS - 1])).toBe(2_702);
    expect(V1_MAX_WIRE_BYTES).toBe(4_096);
  });

  it('the shipped sources: planFlow has one caller, the runner, which hands it no lease but an operator one', () => {
    const files = shippedSources();
    console.log(`shipped source files read: ${files.length}`);
    // not vacuous: the scan reaches the runner, the wallet and the web client
    for (const f of ['packages/pool-core/src/relayer/runner.ts', 'packages/pool-core/src/wallet/core.ts', 'apps/web/lib/v2/live/PayV2Live.tsx']) {
      expect(files.map((x) => x.rel), `the scan reads ${f}`).toContain(f);
    }
    const where = (re: RegExp) => files.filter((x) => re.test(x.text)).map((x) => x.rel).sort();
    // the identifiers, so an aliased import counts too
    expect(where(/\bplanFlow\b/), 'files naming planFlow').toEqual(['packages/pool-core/src/chain/flow.ts', 'packages/pool-core/src/relayer/runner.ts']);
    expect(where(/\bwriteChunk\b/), 'files naming writeChunk').toEqual(['packages/pool-core/src/chain/flow.ts', 'packages/pool-core/src/chain/ix.ts']);
    expect(where(/\bafterTxA\b/), 'files naming afterTxA').toEqual(['packages/pool-core/src/relayer/runner.ts']);
    // no write_chunk built by hand: its discriminator is computed by the builder in ix.ts and, to READ chunk data, by
    // the mirror
    expect(where(/disc\(\s*['"`]write_chunk['"`]\s*\)/), 'files building a write_chunk').toEqual(['packages/pool-core/src/chain/ix.ts']);
    expect(where(/global:write_chunk/), 'files hashing the write_chunk discriminator').toEqual(['packages/pool-core/src/mirror/rpcSource.ts']);
    const runner = files.find((x) => x.rel === 'packages/pool-core/src/relayer/runner.ts')!.text;
    expect(callArgs(runner, 'planFlow').length, 'planFlow calls in the runner').toBe(1);
    const leases = callArgs(runner, 'afterTxA').map((a) => (a[1] ?? '').replace(/\s+/g, ' ').trim());
    // today: the per-flow buffer (no lease) and the operator buffer (operator: true)
    expect(leases.length, `afterTxA calls: ${JSON.stringify(leases)}`).toBe(2);
    for (const l of leases) {
      expect(l === 'undefined' || (/^\{.*\}$/.test(l) && /\boperator: true\b/.test(l)), `afterTxA lease argument: ${l}`).toBe(true);
    }
  });
});

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
/** folders that hold no shipped code: tests, builds, dependencies, native projects, static assets */
const SKIP_DIRS = new Set(['node_modules', '.next', 'dist', 'build', 'out', 'coverage', 'public', 'android', 'ios', '.expo', '.turbo', '__tests__', '__mocks__', 'test', 'tests', 'test-timing', 'e2e']);
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

/** every source file of every package's src and of the three apps, with its text and its path from the repo root */
function shippedSources(): { rel: string; text: string }[] {
  const out: { rel: string; text: string }[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(join(dir, e.name));
      } else if (SOURCE.test(e.name) && !TEST_FILE.test(e.name)) {
        const p = join(dir, e.name);
        out.push({ rel: relative(ROOT, p).split('\\').join('/'), text: readFileSync(p, 'utf8') });
      }
    }
  };
  for (const pkg of readdirSync(join(ROOT, 'packages'), { withFileTypes: true })) {
    if (pkg.isDirectory()) {
      try {
        walk(join(ROOT, 'packages', pkg.name, 'src'));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
    }
  }
  for (const app of ['web', 'extension', 'mobile']) walk(join(ROOT, 'apps', app));
  return out;
}

/** the top-level arguments of every call `name(...)` in `text` (a declaration `function name(` is not a call) */
function callArgs(text: string, name: string): string[][] {
  const calls: string[][] = [];
  const re = new RegExp(`(function\\s+)?\\b${name}\\s*\\(`, 'g');
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m[1]) continue;
    const args: string[] = [];
    let depth = 0;
    let quote = '';
    let cur = '';
    for (let i = m.index + m[0].length; i < text.length; i++) {
      const c = text[i];
      if (quote) {
        cur += c;
        if (c === '\\') cur += text[++i];
        else if (c === quote) quote = '';
        continue;
      }
      if (c === "'" || c === '"' || c === '`') quote = c;
      if (c === '(' || c === '{' || c === '[') depth++;
      if (c === ')' || c === '}' || c === ']') {
        if (depth === 0) break;
        depth--;
      }
      if (c === ',' && depth === 0) {
        args.push(cur);
        cur = '';
        continue;
      }
      cur += c;
    }
    args.push(cur);
    calls.push(args);
  }
  return calls;
}
