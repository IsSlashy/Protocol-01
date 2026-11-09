/**
 * run2 lane relayer (2026-11-09), unit level: D25 (a restarted worker resumes a flow in its live lease) and task 6
 * (the runner never sends a transaction byte-identical to one it sent before). The flows on the real programs, with
 * the worker killed at each stage: test/litesvm/resume.test.ts and test/litesvm/dupChunks.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { Keypair, type TransactionInstruction } from '@solana/web3.js';
import { BUF_CHUNK_BITMAP, BUF_PROOF, CHUNKS_FULL, holdsPayload, isWritten, RCPT_STATE, RESUME_HOLD_MS, RESUME_MIN_SLOTS, verifiedOf, writtenChunks } from '../src/relayer/resume.js';
import { createOperatorPool } from '../src/relayer/operatorPool.js';
import { createChainRunner, FRESH_TRIES, type RpcLike } from '../src/relayer/runner.js';
import { NfModel } from '../src/chain/nft.js';
import { BUFFER_BYTES, CHUNK_BYTES, CHUNKS, PAYLOAD_BYTES, PROOF_BYTES_V61, RECORD_BYTES } from '../src/constants.js';
import { chunkBytes, disc, ZK_SHIELDED } from '../src/chain/ix.js';
import { platformCsprng, randomBytes, randomCanonicalLimbs } from '../src/rng.js';
import { MemoryStore } from '../src/vault.js';
import type { Submission } from '../src/relayer/submission.js';

const payloadOf = () => randomBytes(platformCsprng, PAYLOAD_BYTES);
/** an operator buffer's data with the chunks of `bitmap` written from `payload` */
function bufferWith(payload: Uint8Array, bitmap: bigint): Uint8Array {
  const d = new Uint8Array(BUFFER_BYTES);
  new DataView(d.buffer).setBigUint64(BUF_CHUNK_BITMAP, bitmap, true);
  for (let c = 0; c < CHUNKS; c++) if (isWritten(bitmap, c)) d.set(chunkBytes(payload, c), BUF_PROOF + CHUNK_BYTES * c);
  return d;
}

describe('D25: whose flow a live lease holds', () => {
  it('the layout constants are the envelope\'s (v2/compact-v2/src/envelope.rs) and 61 chunks fill the bitmap', () => {
    expect([BUF_CHUNK_BITMAP, BUF_PROOF, RCPT_STATE]).toEqual([40, 64, 41]);
    expect(CHUNKS_FULL).toBe((1n << 61n) - 1n);
    expect(BUF_PROOF + PAYLOAD_BYTES).toBe(BUFFER_BYTES);
    expect(RESUME_MIN_SLOTS).toBe(150);
    expect(RESUME_HOLD_MS).toBe(900_000); // the backstop only (review 2026-11-09): the hold ends with its job
  });

  it('a lease is the job\'s when every written chunk holds the job\'s bytes; none written names no job', () => {
    const p = payloadOf();
    const other = payloadOf();
    expect(holdsPayload(bufferWith(p, 0n), p)).toBe(false);
    for (const bm of [1n, (1n << 60n) | 1n | (1n << 33n), CHUNKS_FULL, (1n << 20n) - 1n]) {
      const d = bufferWith(p, bm);
      expect(writtenChunks(d)).toBe(bm);
      expect(holdsPayload(d, p)).toBe(true);
      expect(holdsPayload(d, other)).toBe(false);
    }
    // one byte off in a written chunk (the last byte of the last chunk too): not this job's
    const d = bufferWith(p, CHUNKS_FULL);
    d[BUF_PROOF + CHUNK_BYTES * 7 + 100] ^= 1;
    expect(holdsPayload(d, p)).toBe(false);
    const e = bufferWith(p, CHUNKS_FULL);
    e[BUF_PROOF + PAYLOAD_BYTES - 1] ^= 1;
    expect(holdsPayload(e, p)).toBe(false);
    // bytes of an earlier lease in a chunk the bitmap does not show do not count
    const f = bufferWith(p, 1n);
    f.set(chunkBytes(other, 5), BUF_PROOF + CHUNK_BYTES * 5);
    expect(holdsPayload(f, p)).toBe(true);
    // a bitmap past the 61 chunks is not a buffer this runner wrote
    const g = bufferWith(p, CHUNKS_FULL);
    new DataView(g.buffer).setBigUint64(BUF_CHUNK_BITMAP, CHUNKS_FULL + 1n, true);
    expect(holdsPayload(g, p)).toBe(false);
    expect(holdsPayload(bufferWith(p, 1n).subarray(0, BUF_PROOF + 10), p)).toBe(false);
  });

  it('verifiedOf: a receipt counts when its state byte is 1; a missing or short one does not', () => {
    const r = (s: number) => { const x = new Uint8Array(80); x[RCPT_STATE] = s; return x; };
    expect(verifiedOf([r(1), r(0), null, r(2), new Uint8Array(41)])).toEqual([true, false, false, false, false]);
  });
});

describe('D25: the operator pool keeps a held buffer for its job', () => {
  const [b0, b1] = [Keypair.generate().publicKey, Keypair.generate().publicKey];
  it('the held buffer goes only to its job; the others take the rest or wait', async () => {
    const pool = createOperatorPool([b0, b1]);
    expect(pool.hold(b0, 'J', 60_000, async () => {})).toBe(true);
    expect(pool.hold(b0, 'K', 60_000, async () => {})).toBe(false); // not free any more
    expect(pool.held()).toBe(1);
    const x = await pool.acquire('X');
    expect(x.buffer.equals(b1)).toBe(true);
    let yGot: string | null = null;
    void pool.acquire('Y').then((l) => { yGot = l.buffer.toBase58(); });
    await Promise.resolve();
    expect(yGot).toBeNull(); // b0 is held for J
    const j = await pool.acquire('J');
    expect(j.buffer.equals(b0)).toBe(true);
    expect(pool.held()).toBe(0);
    j.release();
    await new Promise((r) => setTimeout(r, 0));
    expect(yGot).toBe(b0.toBase58());
  });

  it('a hold not taken in time runs its release, then the buffer serves the queue', async () => {
    const pool = createOperatorPool([b0]);
    const order: string[] = [];
    expect(pool.hold(b0, 'J', 30, async () => { order.push('released'); })).toBe(true);
    const w = pool.acquire('X').then((l) => { order.push(`X ${l.buffer.equals(b0)}`); });
    await w;
    expect(order).toEqual(['released', 'X true']);
    expect(pool.held()).toBe(0);
  });

  it('a held buffer whose release fails is still given back', async () => {
    const pool = createOperatorPool([b0]);
    pool.hold(b0, 'J', 10, async () => { throw new Error('rpc down'); });
    const l = await pool.acquire('X');
    expect(l.buffer.equals(b0)).toBe(true);
  });
});

/** a submission with random bytes (internal payment, not a claim) */
function sub(): Submission {
  const statement = randomCanonicalLimbs(platformCsprng, 40);
  statement.fill(0, 21 * 8, 22 * 8);
  statement.fill(0, 28 * 8, 33 * 8);
  return { mode: 'immediate', kind: 'real', statement, proof: randomBytes(platformCsprng, PROOF_BYTES_V61), records: [new Uint8Array(RECORD_BYTES), new Uint8Array(RECORD_BYTES)], recipient: new Uint8Array(32) };
}
const isVjs = (ixs: TransactionInstruction[]) => ixs.some((ix) => ix.programId.equals(ZK_SHIELDED) && Buffer.from(ix.data.subarray(0, 8)).equals(Buffer.from(disc('vp_vjs'))));

describe('D25: the pool-transaction journal', () => {
  function runnerWith(status: (sig: string) => Promise<'ok' | 'err' | null>, journal: MemoryStore, height: () => number, sent: TransactionInstruction[][]) {
    let n = 0;
    const rpc: RpcLike = {
      name: 'a',
      latestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: height() + 150 }),
      sendRaw: async () => `sig-${n++}`,
      confirmed: async () => {},
      status,
    };
    return createChainRunner({
      rpcs: [rpc], signer: Keypair.generate(), bufferRentLamports: 1, digest: () => new Uint8Array(32), rowOf: async () => 3n, nfModel: async () => new NfModel(),
      pa: async () => ({ era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 }),
      journal, onSend: (_n, ixs) => sent.push(ixs),
    });
  }
  const put = (j: MemoryStore, id: string, sigs: string[], lvbh: number) => j.put(`pool:${id}`, new TextEncoder().encode(JSON.stringify({ sigs, lvbh })));

  it('every pool transaction is in the journal before it is sent; a landed flow leaves none', async () => {
    const j = new MemoryStore();
    const sent: TransactionInstruction[][] = [];
    let seen: string | undefined;
    const r = runnerWith(async () => null, j, () => 10, sent);
    const orig = j.put.bind(j);
    j.put = async (k, v) => { seen = new TextDecoder().decode(v); expect(sent.some(isVjs)).toBe(false); return orig(k, v); };
    await r.runFlow(sub(), { openNextTree: false, endpoints: [], jobId: 'J1' });
    expect(JSON.parse(seen!).sigs.length).toBe(1);
    expect(sent.filter(isVjs).length).toBe(1);
    expect(await j.keys()).toEqual([]);
  });

  it('an earlier run\'s pool transaction that landed: the job ends with its signature, nothing is sent', async () => {
    const j = new MemoryStore();
    await put(j, 'J2', ['old-a', 'old-b'], 500);
    const sent: TransactionInstruction[][] = [];
    const r = runnerWith(async (s) => (s === 'old-b' ? 'ok' : null), j, () => 10, sent);
    expect(await r.runFlow(sub(), { openNextTree: false, endpoints: [], jobId: 'J2' })).toBe('old-b');
    expect(sent.length).toBe(0);
    expect(await j.keys()).toEqual([]);
  });

  it('one still unknown: the runner waits for it; it lands a poll later and nothing is sent', async () => {
    const j = new MemoryStore();
    await put(j, 'J3', ['old'], 500);
    let polls = 0;
    const sent: TransactionInstruction[][] = [];
    const r = runnerWith(async () => (++polls >= 2 ? 'ok' : null), j, () => 10, sent);
    expect(await r.runFlow(sub(), { openNextTree: false, endpoints: [], jobId: 'J3' })).toBe('old');
    expect(sent.length).toBe(0);
  });

  it('failed, or expired unknown (block height past its last valid one and the margin of 10): the job runs as new', async () => {
    for (const [st, h] of [['err', 10], [null, 511]] as const) {
      const j = new MemoryStore();
      await put(j, 'J4', ['old'], 500);
      const sent: TransactionInstruction[][] = [];
      const r = runnerWith(async () => st, j, () => h, sent);
      const sig = await r.runFlow(sub(), { openNextTree: false, endpoints: [], jobId: 'J4' });
      expect(sig).toMatch(/^sig-/);
      expect(sent.filter(isVjs).length).toBe(1);
      expect(await j.keys()).toEqual([]);
    }
  });

  it('a flow that fails after its pool transaction keeps the entry for the next run', async () => {
    const j = new MemoryStore();
    let n = 0;
    const rpc: RpcLike = {
      name: 'a', latestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 160 }),
      sendRaw: async () => `s-${n++}`, confirmed: async () => {}, status: async () => null,
    };
    const r = createChainRunner({
      rpcs: [{ ...rpc, sendRaw: async (w) => { const s = await rpc.sendRaw(w); return s; }, confirmed: async (s) => { if (pendingVjs) { pendingVjs = false; throw new Error('{"InstructionError":[1,{"Custom":9140}]}'); } return rpc.confirmed(s); } }],
      signer: Keypair.generate(), bufferRentLamports: 1, digest: () => new Uint8Array(32), rowOf: async () => 3n, nfModel: async () => new NfModel(),
      pa: async () => ({ era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 }),
      journal: j, onSend: (_n, ixs) => { if (isVjs(ixs)) pendingVjs = true; },
    });
    let pendingVjs = false;
    await expect(r.runFlow(sub(), { openNextTree: false, endpoints: [], jobId: 'J5' })).rejects.toThrow(/9140/);
    expect(await j.keys()).toEqual(['pool:J5']);
  });
});

describe('task 6: never the same transaction twice', () => {
  it('a rebuild within the blockhash cache gives the same bytes: the runner takes a newer blockhash (here the 9123 resend of vp_vjs)', async () => {
    // the endpoint serves one blockhash until it is read FRESH_TRIES / 2 times more, as a slow-moving slot would
    let reads = 0; let fixed = Keypair.generate().publicKey.toBase58();
    const sigs: string[] = []; let failNext = false; let n = 0;
    const rpc: RpcLike = {
      name: 'a',
      latestBlockhash: async () => { reads++; if (reads === 4) fixed = Keypair.generate().publicKey.toBase58(); return { blockhash: fixed, lastValidBlockHeight: 1_000 }; },
      sendRaw: async () => { if (failNext) { failNext = false; throw new Error('{"InstructionError":[1,{"Custom":9123}]}'); } return `s-${n++}`; },
      confirmed: async () => {},
    };
    const logs: string[] = [];
    const r = createChainRunner({
      rpcs: [rpc], signer: Keypair.generate(), bufferRentLamports: 1, digest: () => new Uint8Array(32), rowOf: async () => 3n, nfModel: async () => new NfModel(),
      pa: async () => ({ era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 }),
      onSend: (_n, ixs) => { if (isVjs(ixs) && sigs.length === 0) { sigs.push('first'); failNext = true; } },
      log: (l) => logs.push(l),
    });
    expect(await r.runFlow(sub(), { openNextTree: false, endpoints: [] })).toMatch(/^s-/);
    // the resent vp_vjs (and its re-stage) could not reuse the first one's bytes
    expect(logs.filter((l) => /the same transaction was sent before/.test(l)).length).toBeGreaterThanOrEqual(1);
  });

  it('an endpoint that never moves its blockhash: the runner gives up after FRESH_TRIES reads instead of sending the same bytes', async () => {
    const fixed = Keypair.generate().publicKey.toBase58();
    let failNext = false; let n = 0; let vjsSends = 0;
    const rpc: RpcLike = {
      name: 'a',
      latestBlockhash: async () => ({ blockhash: fixed, lastValidBlockHeight: 1_000 }),
      sendRaw: async () => { if (failNext) { failNext = false; throw new Error('{"InstructionError":[1,{"Custom":9123}]}'); } return `s-${n++}`; },
      confirmed: async () => {},
    };
    const r = createChainRunner({
      rpcs: [rpc], signer: Keypair.generate(), bufferRentLamports: 1, digest: () => new Uint8Array(32), rowOf: async () => 3n, nfModel: async () => new NfModel(),
      pa: async () => ({ era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 }),
      onSend: (_n, ixs) => { if (isVjs(ixs)) { vjsSends++; if (vjsSends === 1) failNext = true; } },
    });
    expect(FRESH_TRIES).toBe(10);
    await expect(r.runFlow(sub(), { openNextTree: false, endpoints: [] })).rejects.toThrow(/no fresh blockhash/);
    expect(vjsSends).toBe(1);
  }, 20_000);
});
