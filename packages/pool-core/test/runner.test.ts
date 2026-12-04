/** Chain runner: fan-out over endpoints (lever 1), stage order, one signer, WebSocket-style confirmations. */
import { describe, expect, it } from 'vitest';
import { AddressLookupTableAccount, Keypair, PublicKey, SystemProgram, type TransactionInstruction } from '@solana/web3.js';
import { createChainRunner, type RpcLike } from '../src/relayer/runner.js';
import { NfModel } from '../src/chain/nft.js';
import { CHUNKS, FRAGMENTS, PROOF_BYTES_V61, RECORD_BYTES } from '../src/constants.js';
import { platformCsprng, randomBytes, randomCanonicalLimbs } from '../src/rng.js';
import { disc, ED25519_PROGRAM, PHASE2_PARTS, pdas, poolLookupAddresses, receiptsOf, VERIFIER_V2, ZK_SHIELDED } from '../src/chain/ix.js';
import { pkLimbs } from '../src/vjs.js';
import type { Submission } from '../src/relayer/submission.js';

type Sent = { name: string; ixs: TransactionInstruction[]; bytes: number; at: number };
function fakeRpc(name: string, clock: { t: number }): RpcLike {
  let n = 0;
  return {
    name,
    latestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1_000 }),
    sendRaw: async () => `${name}-${n++}`,
    confirmed: async () => { clock.t += 1; },
  };
}

describe('chain runner', () => {
  it('tx A, then 61 chunks fanned out, then 20 verify txs, then the pool tx; one signer throughout', async () => {
    const log: Sent[] = [];
    const clock = { t: 0 };
    const signer = Keypair.generate();
    const rpcs = ['helius', 'provider-b', 'provider-c'].map((n) => fakeRpc(n, clock));
    const stages: string[] = [];
    const runner = createChainRunner({
      rpcs, signer, bufferRentLamports: 1_228_000_000, digest: () => new Uint8Array(32), rowOf: async () => 3n,
      nfModel: async () => new NfModel(),
      pa: async () => ({ era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 }),
      onStage: (s) => stages.push(s),
      onSend: (name, ixs, bytes) => log.push({ name, ixs, bytes, at: clock.t }),
    });
    const statement = randomCanonicalLimbs(platformCsprng, 40);
    statement.fill(0, 21 * 8, 22 * 8); // v_out = 0: internal payment
    statement.fill(0, 28 * 8, 33 * 8); // PK = 0: not a claim
    const sub: Submission = { mode: 'immediate', kind: 'real', statement, proof: randomBytes(platformCsprng, PROOF_BYTES_V61), records: [new Uint8Array(RECORD_BYTES), new Uint8Array(RECORD_BYTES)], recipient: new Uint8Array(32) };
    const sig = await runner.runFlow(sub, { openNextTree: false, endpoints: [] });
    expect(sig.length).toBeGreaterThan(0);
    expect(stages).toEqual(['txA', 'chunks', 'verify', 'aggregate', 'pool']);
    const prog = (l: Sent) => l.ixs[l.ixs.length - 1].programId;
    const isAgg = (l: Sent) => prog(l).equals(VERIFIER_V2) && Buffer.from(l.ixs[l.ixs.length - 1].data.subarray(0, 8)).equals(Buffer.from(disc('aggregate_receipts')));
    const chunkTxs = log.filter((l) => prog(l).equals(VERIFIER_V2) && l.ixs.length === 1 && !isAgg(l));
    expect(chunkTxs.length).toBe(CHUNKS);
    const per = new Map<string, number>();
    for (const c of chunkTxs) per.set(c.name, (per.get(c.name) ?? 0) + 1);
    expect([...per.values()].sort()).toEqual([20, 20, 21]);
    const verifyTxs = log.filter((l) => prog(l).equals(VERIFIER_V2) && l.ixs.length === 2 && l !== log[0]);
    expect(verifyTxs.length).toBe(FRAGMENTS + PHASE2_PARTS);
    // WP10c: tx A carries vp_reserve (the two nullifier reservations) after init_buffer
    expect(prog(log[0]).equals(ZK_SHIELDED) && Buffer.from(log[0].ixs[log[0].ixs.length - 1].data.subarray(0, 8)).equals(Buffer.from(disc('vp_reserve')))).toBe(true);
    const poolTxs = log.filter((l) => prog(l).equals(ZK_SHIELDED) && l !== log[0]);
    expect(poolTxs.length).toBeGreaterThanOrEqual(2);
    // order: every chunk after tx A confirmed, every verify after the last chunk, the pool txs last
    const lastChunk = Math.max(...chunkTxs.map((c) => c.at));
    expect(Math.min(...chunkTxs.map((c) => c.at))).toBeGreaterThanOrEqual(1);
    expect(Math.min(...verifyTxs.map((c) => c.at))).toBeGreaterThanOrEqual(lastChunk);
    expect(log[log.length - 1].ixs.some((ix) => ix.programId.equals(ZK_SHIELDED) && ix.keys[0].pubkey.equals(signer.publicKey) && ix.keys[0].isSigner)).toBe(true);
    // the submitter key signs every transaction and pays its fee
    for (const l of log) { expect(l.bytes).toBeLessThanOrEqual(4_096); expect(l.ixs.every((ix) => ix.keys.filter((k) => k.isSigner).every((k) => k.pubkey.equals(signer.publicKey) || l === log[0]))).toBe(true); }
    expect(runner.sent.size).toBe(3);
    // wp6-interface 22:50, profile V61: tx A + 61 write_chunk + 16 verify_fragment + 4 verify_phase2_part + the
    // aggregation (D12) + the pool txs (stage writes, vp_vjs)
    expect(log.length).toBe(1 + CHUNKS + FRAGMENTS + PHASE2_PARTS + 1 + poolTxs.length);
    // D12: one aggregation, sent once every verify transaction is confirmed and before vp_vjs; signed by the buffer
    // authority (the relayer key); it names the buffer, the aggregate, the System program and the 20 receipts in order
    const aggs = log.filter(isAgg);
    expect(aggs.length).toBe(1);
    const agg = aggs[0];
    expect(agg.at).toBeGreaterThanOrEqual(Math.max(...verifyTxs.map((v) => v.at)) + 1);
    expect(log.indexOf(agg)).toBeLessThan(log.indexOf(poolTxs[poolTxs.length - 1]));
    const buffer = log[0].ixs.find((ix) => ix.programId.equals(SystemProgram.programId))!.keys[1].pubkey;
    const aggIx = agg.ixs[0];
    expect(agg.ixs.length).toBe(1);
    expect(aggIx.keys[0].pubkey.equals(signer.publicKey) && aggIx.keys[0].isSigner).toBe(true);
    expect(aggIx.keys[1].pubkey.equals(buffer) && !aggIx.keys[1].isWritable).toBe(true);
    expect(aggIx.keys[2].pubkey.equals(pdas.aggregate(buffer)) && aggIx.keys[2].isWritable).toBe(true);
    expect(aggIx.keys[3].pubkey.equals(SystemProgram.programId)).toBe(true);
    expect(aggIx.keys.slice(4).map((k) => k.pubkey.toBase58())).toEqual(receiptsOf(buffer).map((k) => k.toBase58()));
    expect(aggIx.keys.length).toBe(4 + FRAGMENTS + PHASE2_PARTS);
    expect(agg.bytes).toBeLessThanOrEqual(1_232);
    const parts = verifyTxs.filter((v) => Buffer.from(v.ixs[1].data.subarray(0, 8)).equals(Buffer.from(disc('verify_phase2_part'))));
    expect(parts.length).toBe(PHASE2_PARTS);
    for (const [k, v] of parts.entries()) {
      const ix = v.ixs[1];
      // payer = the buffer authority (the relayer key), receipt f = FRAGMENTS + part, submitter = the pool tx signer
      expect(ix.keys[0].pubkey.equals(signer.publicKey) && ix.keys[0].isSigner).toBe(true);
      expect(ix.data[ix.data.length - 1]).toBe(k);
      expect(Buffer.from(ix.data.subarray(8 + 320, 8 + 352)).equals(Buffer.from(signer.publicKey.toBytes()))).toBe(true);
      expect(ix.data.length).toBe(8 + 320 + 32 + 1);
    }
    // D12: the pool tx names the one aggregate (it named the 20 receipts), right after the consumer PDA
    const vjsIx = poolTxs[poolTxs.length - 1].ixs.find((ix) => ix.programId.equals(ZK_SHIELDED))!;
    expect(vjsIx.keys.length).toBe(18 + 1 + 2);
    expect(vjsIx.keys[18].pubkey.equals(pdas.aggregate(buffer)) && vjsIx.keys[18].isWritable).toBe(true);
    // WP10c: the two reservations of tx A, last
    const reserveIx = log[0].ixs[log[0].ixs.length - 1];
    expect(vjsIx.keys.slice(-2).map((k) => k.pubkey.toBase58())).toEqual([reserveIx.keys[4].pubkey.toBase58(), reserveIx.keys[5].pubkey.toBase58()]);
    // the pool transactions travel as legacy transactions (the mirror reads them with the stock decoders)
    for (const p of poolTxs) expect(p.bytes, `pool tx ${p.bytes} B`).toBeLessThanOrEqual(1_232);
    console.log(`WIRE vp_vjs ${poolTxs[poolTxs.length - 1].bytes} B (legacy, payment), aggregate_receipts ${agg.bytes} B (legacy), chunk max ${Math.max(...chunkTxs.map((c) => c.bytes))} B`);
  });

  it('a claim: the pool transaction carries the Ed25519 instruction and goes as v0 through the lookup table; without the table it is refused', async () => {
    const clock = { t: 0 };
    const signer = Keypair.generate();
    const sentWire: { ixs: TransactionInstruction[]; bytes: number }[] = [];
    const pa = { era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 };
    const nfTree = Keypair.generate().publicKey;
    const paFixed = { ...pa, nfTree: () => nfTree };
    const alt = new AddressLookupTableAccount({ key: Keypair.generate().publicKey, state: { deactivationSlot: BigInt('18446744073709551615'), lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: signer.publicKey, addresses: poolLookupAddresses(paFixed) } });
    const mk = (withAlt: boolean) => createChainRunner({
      rpcs: [fakeRpc('a', clock)], signer, bufferRentLamports: 1, digest: () => new Uint8Array(32).fill(5), rowOf: async () => 3n,
      nfModel: async () => new NfModel(), pa: async () => paFixed, alt: withAlt ? async () => alt : undefined,
      onSend: (_n, ixs, bytes) => sentWire.push({ ixs, bytes }),
    });
    const statement = randomCanonicalLimbs(platformCsprng, 40);
    statement.fill(0, 21 * 8, 22 * 8);
    const pkB = Keypair.generate().publicKey.toBytes();
    statement.set(pkLimbs(pkB), 28 * 8);
    const sub: Submission = { mode: 'immediate', kind: 'real', statement, proof: randomBytes(platformCsprng, PROOF_BYTES_V61), records: [new Uint8Array(RECORD_BYTES), new Uint8Array(RECORD_BYTES)], recipient: new Uint8Array(32), claimSig: randomBytes(platformCsprng, 64) };
    await expect(mk(false).runFlow(sub, { openNextTree: false, endpoints: [] })).rejects.toThrow(/lookup table/);
    sentWire.length = 0;
    await mk(true).runFlow(sub, { openNextTree: false, endpoints: [] });
    const last = sentWire[sentWire.length - 1];
    const ed = last.ixs.find((ix) => ix.programId.equals(ED25519_PROGRAM))!;
    expect(Buffer.from(ed.data.subarray(16, 48)).equals(Buffer.from(pkB))).toBe(true);
    expect(Buffer.from(ed.data.subarray(48, 112)).equals(Buffer.from(sub.claimSig!))).toBe(true);
    expect(Buffer.from(ed.data.subarray(112, 144)).equals(Buffer.alloc(32, 5))).toBe(true);
    expect(last.bytes).toBeLessThanOrEqual(1_232);
    // a claim without its signature never reaches the chain
    await expect(mk(true).runFlow({ ...sub, claimSig: undefined }, { openNextTree: false, endpoints: [] })).rejects.toThrow(/signature/);
  });
});


describe('chain runner: opening the next tree (SD 8 check 5)', () => {
  // audit 2026-12-04 (P-3), founder go 2026-12-04: the creation and vp_open_tree(g + 1) travel in ONE transaction, so no
  // zeroed account the pool owns waits between two transactions (the old shape sent them apart)
  it('with openNextTree the relayer creates the next nullifier tree and sends vp_open_tree(g + 1) in the same transaction, before tx A; without it, nothing extra', async () => {
    const run = async (open: boolean) => {
      const log: Sent[] = [];
      const clock = { t: 0 };
      const signer = Keypair.generate();
      const runner = createChainRunner({
        rpcs: ['a', 'b'].map((n) => fakeRpc(n, clock)), signer, bufferRentLamports: 1, digest: () => new Uint8Array(32), rowOf: async () => 3n,
        nfModel: async () => new NfModel(), nftRentLamports: 1_560_000_000,
        pa: async () => ({ era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 4 }),
        onSend: (name, ixs, bytes) => log.push({ name, ixs, bytes, at: clock.t }),
      });
      const statement = randomCanonicalLimbs(platformCsprng, 40);
      statement.fill(0, 21 * 8, 22 * 8); statement.fill(0, 28 * 8, 33 * 8);
      const sub: Submission = { mode: 'immediate', kind: 'real', statement, proof: randomBytes(platformCsprng, PROOF_BYTES_V61), records: [new Uint8Array(RECORD_BYTES), new Uint8Array(RECORD_BYTES)], recipient: new Uint8Array(32) };
      await runner.runFlow(sub, { openNextTree: open, endpoints: [] });
      return log;
    };
    const plain = await run(false);
    const opened = await run(true);
    expect(opened.length).toBe(plain.length + 1);
    const create = opened[0].ixs.find((ix) => ix.programId.equals(SystemProgram.programId))!;
    expect(create).toBeDefined();
    expect(create.data.readUInt32LE(0)).toBe(0); // CreateAccount
    expect(create.data.readBigUInt64LE(12)).toBe(224_144n); // space of a nullifier tree
    const open = opened[0].ixs.find((ix) => ix.programId.equals(ZK_SHIELDED))!;
    expect(opened[0].ixs.indexOf(create)).toBeLessThan(opened[0].ixs.indexOf(open));
    expect(Buffer.from(open.data.subarray(0, 8))).toEqual(Buffer.from(disc('vp_open_tree')));
    expect(open.data.readUInt32LE(16)).toBe(5); // g = current tree + 1
    expect(open.keys[3].pubkey.equals(create.keys[1].pubkey)).toBe(true);
  });
});

describe('chain runner: an abandoned flow gives its per-flow buffer back (WP10 devnet run-live-2c)', () => {
  /** a flow whose first transaction with instruction `failOn` meets a program error no retry can fix (9121 VOut) */
  async function abandon(failOn: { program: PublicKey; name: string }, chainHasAggregate?: boolean) {
    const clock = { t: 0 };
    const signer = Keypair.generate();
    const sent: TransactionInstruction[][] = [];
    // the account reader (WP10c): the chain shows this flow's aggregate, or nothing at all
    const account = chainHasAggregate === undefined ? undefined : async (k: PublicKey) => {
      const b = sent[0]?.find((ix) => ix.programId.equals(SystemProgram.programId))?.keys[1].pubkey;
      return chainHasAggregate && b && k.equals(pdas.aggregate(b)) ? new Uint8Array(105) : null;
    };
    let failNext = false;
    const base = fakeRpc('a', clock);
    // WP10c retries 9123 only (a stale nullifier witness, see below)
    const rpc: RpcLike = { ...base, sendRaw: async (wire) => { if (failNext) { failNext = false; throw new Error('{"InstructionError":[1,{"Custom":9121}]}'); } return base.sendRaw(wire); } };
    let failed = false;
    const runner = createChainRunner({
      rpcs: [rpc], signer, bufferRentLamports: 1_228_000_000, digest: () => new Uint8Array(32), rowOf: async () => 3n,
      nfModel: async () => new NfModel(), account,
      pa: async () => ({ era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 }),
      onSend: (_n, ixs) => { sent.push(ixs); if (!failed && ixs.some((ix) => ix.programId.equals(failOn.program) && Buffer.from(ix.data.subarray(0, 8)).equals(Buffer.from(disc(failOn.name))))) { failed = true; failNext = true; } },
    });
    const statement = randomCanonicalLimbs(platformCsprng, 40);
    statement.fill(0, 21 * 8, 22 * 8);
    statement.fill(0, 28 * 8, 33 * 8);
    const sub: Submission = { mode: 'immediate', kind: 'real', statement, proof: randomBytes(platformCsprng, PROOF_BYTES_V61), records: [new Uint8Array(RECORD_BYTES), new Uint8Array(RECORD_BYTES)], recipient: new Uint8Array(32) };
    await expect(runner.runFlow(sub, { openNextTree: false, endpoints: [] })).rejects.toThrow(/9121/);
    const buffer = sent[0].find((ix) => ix.programId.equals(SystemProgram.programId))!.keys[1].pubkey;
    const last = sent[sent.length - 1];
    const close = last.find((ix) => ix.programId.equals(VERIFIER_V2) && Buffer.from(ix.data.subarray(0, 8)).equals(Buffer.from(disc('close_per_flow'))));
    expect(close).toBeDefined();
    expect(close!.keys[0].pubkey.equals(signer.publicKey)).toBe(true);
    expect(close!.keys[0].isSigner).toBe(true);
    expect(close!.keys[1].pubkey.equals(buffer)).toBe(true);
    return { buffer, held: close!.keys.slice(2).map((k) => k.pubkey.toBase58()) };
  }
  it('the pool transaction fails after the aggregation: the runner sends close_per_flow for the buffer and its aggregate (D12), then rethrows', async () => {
    const { buffer, held } = await abandon({ program: ZK_SHIELDED, name: 'vp_vjs' });
    expect(held).toEqual([pdas.aggregate(buffer).toBase58()]);
  });
  it('the aggregation fails: the runner closes the buffer and its 20 receipts, then rethrows', async () => {
    const { buffer, held } = await abandon({ program: VERIFIER_V2, name: 'aggregate_receipts' });
    expect(held).toEqual(receiptsOf(buffer).map((k) => k.toBase58()));
    expect(held.length).toBe(FRAGMENTS + PHASE2_PARTS);
  });
  it('with the account reader the close follows the chain, not what the flow saw', async () => {
    // the aggregation's send fails, yet the chain shows its aggregate (it landed unseen): the close names the aggregate
    const unseen = await abandon({ program: VERIFIER_V2, name: 'aggregate_receipts' }, true);
    expect(unseen.held).toEqual([pdas.aggregate(unseen.buffer).toBase58()]);
    // the pool transaction fails and the chain shows no aggregate: the close names the 20 receipts
    const none = await abandon({ program: ZK_SHIELDED, name: 'vp_vjs' }, false);
    expect(none.held).toEqual(receiptsOf(none.buffer).map((k) => k.toBase58()));
  });
});

describe('chain runner: a stale nullifier witness (WP10c live flood, 2026-10-06: LowLeafChanged 9123)', () => {
  async function run(failures: number) {
    const clock = { t: 0 };
    const signer = Keypair.generate();
    const sent: TransactionInstruction[][] = [];
    let fails = failures; let failNext = false; let models = 0;
    const base = fakeRpc('a', clock);
    const rpc: RpcLike = { ...base, sendRaw: async (wire) => { if (failNext) { failNext = false; fails--; throw new Error('{"InstructionError":[1,{"Custom":9123}]}'); } return base.sendRaw(wire); } };
    const isVjs = (ixs: TransactionInstruction[]) => ixs.some((ix) => ix.programId.equals(ZK_SHIELDED) && Buffer.from(ix.data.subarray(0, 8)).equals(Buffer.from(disc('vp_vjs'))));
    const runner = createChainRunner({
      rpcs: [rpc], signer, bufferRentLamports: 1_228_000_000, digest: () => new Uint8Array(32), rowOf: async () => 3n,
      nfModel: async () => { models++; return new NfModel(); },
      pa: async () => ({ era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 }),
      onSend: (_n, ixs) => { sent.push(ixs); if (isVjs(ixs) && fails > 0) failNext = true; },
    });
    const statement = randomCanonicalLimbs(platformCsprng, 40);
    statement.fill(0, 21 * 8, 22 * 8);
    statement.fill(0, 28 * 8, 33 * 8);
    const sub: Submission = { mode: 'immediate', kind: 'real', statement, proof: randomBytes(platformCsprng, PROOF_BYTES_V61), records: [new Uint8Array(RECORD_BYTES), new Uint8Array(RECORD_BYTES)], recipient: new Uint8Array(32) };
    const r = await runner.runFlow(sub, { openNextTree: false, endpoints: [] }).then(() => 'landed', (e: Error) => e.message);
    const stageWrite = (ixs: TransactionInstruction[]) => ixs.some((ix) => ix.programId.equals(ZK_SHIELDED) && Buffer.from(ix.data.subarray(0, 8)).equals(Buffer.from(disc('vp_stage_write'))));
    return { r, vjs: sent.filter(isVjs).length, stages: sent.filter(stageWrite).length, models };
  }
  it('the pool transaction fails with 9123: the runner re-reads the nullifier model, re-stages it and sends the pool transaction again', async () => {
    const one = await run(1);
    const none = await run(0);
    expect(none.r).toBe('landed');
    expect(one.r).toBe('landed');
    expect(one.vjs).toBe(2);
    // the retry reads the model once more than a flow without one, and stages it again
    expect(one.models).toBe(none.models + 1);
    expect(one.stages).toBe(2 * none.stages);
  });
  it('at most two such retries: a third 9123 fails the flow', async () => {
    const three = await run(3);
    expect(three.r).toMatch(/9123/);
    expect(three.vjs).toBe(3);
  });
});
