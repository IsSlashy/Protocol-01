/**
 * WP10b (founder point 42.2): a payment takes fewer sequential stages on chain. Same transactions, same single
 * signer and fee payer (the relayer key), nothing shared with the sender; only the order and the overlap change:
 *   - the reads a flow needs (nullifier model, checkpoint row, pool accounts) overlap tx A instead of following it;
 *   - the nullifier-witness stage writes travel with the chunks (they never touch the buffer), not after the verify;
 *   - one recent blockhash serves the whole flow (refreshed when old), not one RPC read per transaction;
 *   - opt-in spare buffer (a long-running relayer): the next flow's buffer is created ahead, so tx A leaves the
 *     critical path.
 */
import { describe, expect, it, vi } from 'vitest';
import { createPrivateKey, sign as edSign } from 'node:crypto';
import { Keypair, SystemProgram, Transaction, type TransactionInstruction } from '@solana/web3.js';
import { compileV1, encodeV1 } from '../src/chain/txv1.js';
import { withCuLimit } from '../src/chain/cuLimits.js';
import { createChainRunner, type RpcLike } from '../src/relayer/runner.js';
import { NfModel } from '../src/chain/nft.js';
import { CHUNKS, FRAGMENTS, PROOF_BYTES_V61, RECORD_BYTES } from '../src/constants.js';
import { platformCsprng, randomBytes, randomCanonicalLimbs } from '../src/rng.js';
import { disc, PHASE2_PARTS, VERIFIER_V2, ZK_SHIELDED } from '../src/chain/ix.js';
import type { Submission } from '../src/relayer/submission.js';

type Ev = { kind: 'send' | 'confirm' | 'read' | 'blockhash'; what?: string; ixs?: TransactionInstruction[] };
function world() {
  const ev: Ev[] = [];
  let n = 0;
  const rpc = (name: string): RpcLike => ({
    name,
    latestBlockhash: async () => { ev.push({ kind: 'blockhash' }); return { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1_000 }; },
    sendRaw: async () => `${name}-${n++}`,
    confirmed: async () => { await new Promise((r) => setTimeout(r, 1)); ev.push({ kind: 'confirm' }); },
  });
  return { ev, rpcs: ['a', 'b', 'c'].map(rpc) };
}
const isDisc = (ix: TransactionInstruction, name: string) => Buffer.from(ix.data.subarray(0, 8)).equals(Buffer.from(disc(name)));
const isInit = (ixs: TransactionInstruction[]) => ixs.some((ix) => ix.programId.equals(SystemProgram.programId));
const isChunk = (ixs: TransactionInstruction[]) => ixs.length === 1 && ixs[0].programId.equals(VERIFIER_V2) && isDisc(ixs[0], 'write_chunk');
const isVerify = (ixs: TransactionInstruction[]) => ixs.some((ix) => ix.programId.equals(VERIFIER_V2) && (isDisc(ix, 'verify_fragment') || isDisc(ix, 'verify_phase2_part')));
const isStage = (ixs: TransactionInstruction[]) => ixs.some((ix) => ix.programId.equals(ZK_SHIELDED) && isDisc(ix, 'vp_stage_write'));
const isVjs = (ixs: TransactionInstruction[]) => ixs.some((ix) => ix.programId.equals(ZK_SHIELDED) && isDisc(ix, 'vp_vjs'));
const isAggregate = (ixs: TransactionInstruction[]) => ixs.some((ix) => ix.programId.equals(VERIFIER_V2) && isDisc(ix, 'aggregate_receipts'));

function sub(): Submission {
  const statement = randomCanonicalLimbs(platformCsprng, 40);
  statement.fill(0, 21 * 8, 22 * 8);
  statement.fill(0, 28 * 8, 33 * 8);
  return { mode: 'immediate', kind: 'real', statement, proof: randomBytes(platformCsprng, PROOF_BYTES_V61), records: [new Uint8Array(RECORD_BYTES), new Uint8Array(RECORD_BYTES)], recipient: new Uint8Array(32) };
}
function runnerIn(w: ReturnType<typeof world>, signer: Keypair, o: { spareBuffer?: boolean } = {}) {
  const read = (what: string) => { w.ev.push({ kind: 'read', what }); };
  return createChainRunner({
    rpcs: w.rpcs, signer, bufferRentLamports: 1_228_000_000, digest: () => new Uint8Array(32),
    rowOf: async () => { read('row'); return 3n; },
    nfModel: async () => { read('nf'); return new NfModel(); },
    pa: async () => { read('pa'); return { era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 }; },
    onSend: (_n, ixs) => w.ev.push({ kind: 'send', ixs }),
    spareBuffer: o.spareBuffer,
  });
}
const sends = (ev: Ev[]) => ev.filter((e) => e.kind === 'send').map((e) => e.ixs!);

describe('chain runner: fewer sequential stages (WP10b)', () => {
  it('the stage writes go out with the chunks, before any verify transaction; vp_vjs is last', async () => {
    const w = world();
    await runnerIn(w, Keypair.generate()).runFlow(sub(), { openNextTree: false, endpoints: [] });
    const s = sends(w.ev);
    const lastStage = Math.max(...s.map((x, i) => (isStage(x) ? i : -1)));
    const firstVerify = s.findIndex(isVerify);
    expect(lastStage).toBeGreaterThanOrEqual(0);
    expect(lastStage).toBeLessThan(firstVerify);
    expect(isVjs(s[s.length - 1])).toBe(true);
  });

  it('the nullifier model and the checkpoint row are read while tx A confirms, not after', async () => {
    const w = world();
    await runnerIn(w, Keypair.generate()).runFlow(sub(), { openNextTree: false, endpoints: [] });
    const firstConfirm = w.ev.findIndex((e) => e.kind === 'confirm');
    expect(w.ev.findIndex((e) => e.kind === 'read' && e.what === 'nf')).toBeLessThan(firstConfirm);
    expect(w.ev.findIndex((e) => e.kind === 'read' && e.what === 'row')).toBeLessThan(firstConfirm);
  });

  it('one blockhash read serves the flow (60 transactions), not one per transaction', async () => {
    const w = world();
    await runnerIn(w, Keypair.generate()).runFlow(sub(), { openNextTree: false, endpoints: [] });
    expect(sends(w.ev).length).toBeGreaterThanOrEqual(60);
    expect(w.ev.filter((e) => e.kind === 'blockhash').length).toBeLessThanOrEqual(2);
  });

  it('spare buffer: a warmed flow sends no buffer creation before its chunks, writes into the spare, and makes the next spare after; one signer throughout', async () => {
    const w = world();
    const signer = Keypair.generate();
    const r = runnerIn(w, signer, { spareBuffer: true });
    await r.warm!();
    const warmed = sends(w.ev);
    expect(warmed.length).toBe(1);
    expect(isInit(warmed[0])).toBe(true);
    const spare = warmed[0].find((ix) => ix.programId.equals(VERIFIER_V2))!.keys[1].pubkey;
    const at = w.ev.length;
    await r.runFlow(sub(), { openNextTree: false, endpoints: [] });
    // the next spare is made by the flow itself, without anyone calling warm()
    await new Promise((res) => setTimeout(res, 30));
    expect(sends(w.ev.slice(at)).filter(isInit).length).toBe(1);
    await r.warm!();
    const flow = sends(w.ev.slice(at));
    const firstChunk = flow.findIndex(isChunk);
    expect(flow.slice(0, firstChunk).some(isInit)).toBe(false);
    expect(flow[firstChunk][0].keys[1].pubkey.equals(spare)).toBe(true);
    const inits = flow.filter(isInit);
    expect(inits.length).toBe(1);
    const next = inits[0].find((ix) => ix.programId.equals(VERIFIER_V2))!.keys[1].pubkey;
    expect(next.equals(spare)).toBe(false);
    expect(flow.indexOf(inits[0])).toBeGreaterThan(firstChunk);
    for (const ixs of flow) for (const ix of ixs) for (const k of ix.keys.filter((k) => k.isSigner)) expect(k.pubkey.equals(signer.publicKey) || k.pubkey.equals(next)).toBe(true);
    // the relayer key pays the spare's rent (createAccount from), as it paid tx A
    for (const ixs of [warmed[0], inits[0]]) expect(ixs.find((ix) => ix.programId.equals(SystemProgram.programId))!.keys[0].pubkey.equals(signer.publicKey)).toBe(true);
  });

  it('spare buffer: the per-flow transaction limit still counts the buffer (a flow with a spare is cut where one without is)', async () => {
    // tx A, the chunks, the fragments, the parts, the aggregation (D12), the stage write and vp_vjs: 60 at V48, 84 at
    // V61, 85 at V61 with the aggregation; a limit of that many cuts the flow, one more lets it through
    const FLOW_TX = 1 + CHUNKS + FRAGMENTS + PHASE2_PARTS + 1 + 2;
    expect(FLOW_TX).toBe(85);
    const plain = world();
    await expect(runnerIn(plain, Keypair.generate()).runFlow(sub(), { openNextTree: false, endpoints: [], maxTx: FLOW_TX })).rejects.toThrow(/per-flow transaction limit/);
    const w = world();
    const r = runnerIn(w, Keypair.generate(), { spareBuffer: true });
    await r.warm!();
    await expect(r.runFlow(sub(), { openNextTree: false, endpoints: [], maxTx: FLOW_TX })).rejects.toThrow(/per-flow transaction limit/);
    const ok = world();
    const r2 = runnerIn(ok, Keypair.generate(), { spareBuffer: true });
    await r2.warm!();
    await r2.runFlow(sub(), { openNextTree: false, endpoints: [], maxTx: FLOW_TX + 1 });
  });

  it('the verify transactions do not wait for the stage writes to confirm (only vp_vjs does)', async () => {
    const ev: string[] = [];
    let n = 0;
    let last = '';
    const kinds = new Map<string, string>();
    const rpc = (name: string): RpcLike => ({
      name,
      latestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1_000 }),
      sendRaw: async () => { const sig = `${name}-${n++}`; kinds.set(sig, last); return sig; },
      confirmed: async (sig) => { const k = kinds.get(sig)!; await new Promise((res) => setTimeout(res, k === 'stage' ? 80 : 1)); ev.push(`confirm:${k}`); },
    });
    const r = createChainRunner({
      rpcs: ['a', 'b'].map(rpc), signer: Keypair.generate(), bufferRentLamports: 1_228_000_000, digest: () => new Uint8Array(32), rowOf: async () => 3n,
      nfModel: async () => new NfModel(),
      pa: async () => ({ era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 }),
      onSend: (_n, ixs) => { last = isStage(ixs) ? 'stage' : isVerify(ixs) ? 'verify' : isVjs(ixs) ? 'vjs' : 'other'; ev.push(`send:${last}`); },
    });
    await r.runFlow(sub(), { openNextTree: false, endpoints: [] });
    expect(ev.indexOf('send:verify')).toBeLessThan(ev.indexOf('confirm:stage'));
    expect(ev.indexOf('confirm:stage')).toBeLessThan(ev.indexOf('send:vjs'));
  });

  it('two flows at once on one relayer key: the stage writes of the second wait for the vp_vjs of the first (one stage PDA per key) and re-read the nullifier model', async () => {
    const w = world();
    const r = runnerIn(w, Keypair.generate());
    await Promise.all([r.runFlow(sub(), { openNextTree: false, endpoints: [] }), r.runFlow(sub(), { openNextTree: false, endpoints: [] })]);
    const s = sends(w.ev);
    const stages = s.map((x, i) => (isStage(x) ? i : -1)).filter((i) => i >= 0);
    const vjs = s.map((x, i) => (isVjs(x) ? i : -1)).filter((i) => i >= 0);
    expect(stages.length).toBe(2);
    expect(vjs.length).toBe(2);
    // stage 1 < vjs 1 < stage 2 < vjs 2: the stage PDA never holds two flows' witnesses
    expect(stages[0]).toBeLessThan(vjs[0]);
    expect(vjs[0]).toBeLessThan(stages[1]);
    expect(stages[1]).toBeLessThan(vjs[1]);
    expect(w.ev.filter((e) => e.kind === 'read' && e.what === 'nf').length).toBe(3);
  });

  it('without the option nothing is made ahead: tx A comes first in the flow, as before', async () => {
    const w = world();
    const r = runnerIn(w, Keypair.generate());
    await r.runFlow(sub(), { openNextTree: false, endpoints: [] });
    const s = sends(w.ev);
    expect(isInit(s[0])).toBe(true);
    expect(s.filter(isInit).length).toBe(1);
  });
});

describe('chain runner: intermediate stages at processed (WP10b, opt-in)', () => {
  it('with stageCommitment processed, the chunk and verify transactions wait for processed only; tx A and vp_vjs still wait for confirmed', async () => {
    const seen: [string, string][] = [];
    let n = 0;
    let last = '';
    const kinds = new Map<string, string>();
    const rpc = (name: string): RpcLike => ({
      name,
      latestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1_000 }),
      sendRaw: async () => { const sig = `${name}-${n++}`; kinds.set(sig, last); return sig; },
      confirmed: async (sig, level) => { seen.push([kinds.get(sig)!, level ?? 'confirmed']); },
    });
    const r = createChainRunner({
      rpcs: [rpc('a')], signer: Keypair.generate(), bufferRentLamports: 1_228_000_000, digest: () => new Uint8Array(32), rowOf: async () => 3n,
      nfModel: async () => new NfModel(),
      pa: async () => ({ era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 }),
      onSend: (_n, ixs) => { last = isInit(ixs) ? 'init' : isChunk(ixs) ? 'chunk' : isStage(ixs) ? 'stage' : isVerify(ixs) ? 'verify' : isAggregate(ixs) ? 'aggregate' : isVjs(ixs) ? 'vjs' : 'other'; },
      stageCommitment: 'processed',
    });
    await r.runFlow(sub(), { openNextTree: false, endpoints: [] });
    const lv = (k: string) => [...new Set(seen.filter(([x]) => x === k).map(([, l]) => l))];
    expect(lv('chunk')).toEqual(['processed']);
    expect(lv('verify')).toEqual(['processed']);
    // D12: the aggregation is an intermediate stage too (a dropped fork leaves no aggregate: vp_vjs refuses, nothing moves)
    expect(lv('aggregate')).toEqual(['processed']);
    expect(lv('other')).toEqual([]);
    expect(lv('stage')).toEqual(['processed']);
    expect(lv('init')).toEqual(['confirmed']);
    expect(lv('vjs')).toEqual(['confirmed']);
  });
});

describe('chain runner: the CPU of building a flow (perf-2026-10-10, lane SPEED)', () => {
  // measured: web3.js compiled every 3,840-byte chunk as a legacy transaction (base58 of its data, quadratic) only to
  // throw 'too large', about 40 ms of CPU per chunk and 2 s per flow on this PC; the 0.25 vCPU worker took several
  // times that (scripts/bench/perf/cpu.mts, logs/speed c01 and the profile)
  function wired() {
    const wires: { ixs: TransactionInstruction[]; wire: Uint8Array }[] = [];
    let last: TransactionInstruction[] = [];
    let n = 0;
    const blockhash = Keypair.generate().publicKey.toBase58();
    const rpc: RpcLike = {
      name: 'a',
      latestBlockhash: async () => ({ blockhash, lastValidBlockHeight: 1_000 }),
      sendRaw: async (wire) => { wires.push({ ixs: last, wire }); return `a-${n++}`; },
      confirmed: async () => {},
    };
    const signer = Keypair.generate();
    const r = createChainRunner({
      rpcs: [rpc], signer, bufferRentLamports: 1_228_000_000, digest: () => new Uint8Array(32), rowOf: async () => 3n,
      nfModel: async () => new NfModel(),
      pa: async () => ({ era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 }),
      onSend: (_n, ixs) => { last = ixs; },
      rebroadcastMs: 0,
    });
    return { r, wires, signer, blockhash };
  }
  const dataBytes = (ixs: TransactionInstruction[]) => ixs.reduce((s, ix) => s + ix.data.length, 0);

  it('a transaction whose instruction data pass 1,232 bytes is never compiled as a legacy one; the small ones still are', async () => {
    const compiled: number[] = [];
    const legacyCompile = Transaction.prototype.compileMessage;
    const seen = vi.spyOn(Transaction.prototype, 'compileMessage').mockImplementation(function (this: Transaction) {
      compiled.push(dataBytes(this.instructions));
      return legacyCompile.call(this);
    });
    try {
      const { r, wires } = wired();
      await r.runFlow(sub(), { openNextTree: false, endpoints: [] });
      expect(wires.filter((x) => isChunk(x.ixs)).length).toBe(CHUNKS);
      expect(compiled.length).toBeGreaterThan(0);
      expect(compiled.filter((b) => b > 1_232)).toEqual([]);
      // the stage writes and the verify transactions still go as legacy transactions
      for (const x of wires.filter((y) => isStage(y.ixs) || isVerify(y.ixs))) expect(() => Transaction.from(Buffer.from(x.wire))).not.toThrow();
    } finally {
      seen.mockRestore();
    }
  });

  it('the chunk wires are the v1 transactions the earlier code sent, byte for byte', async () => {
    const { r, wires, signer, blockhash } = wired();
    await r.runFlow(sub(), { openNextTree: false, endpoints: [] });
    const chunks = wires.filter((x) => isChunk(x.ixs));
    const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(signer.secretKey.subarray(0, 32))]), format: 'der', type: 'pkcs8' });
    for (const c of chunks) {
      // privacy-2026-11 fix 8: with the chunk's compute limit in the v1 config (chain/cuLimits.ts)
      const { messageBytes, signers } = compileV1(withCuLimit(c.ixs), signer.publicKey, { blockhash, lastValidBlockHeight: 1_000 });
      const want = encodeV1(messageBytes, signers, () => new Uint8Array(edSign(null, messageBytes, key)));
      expect(Buffer.from(c.wire).equals(Buffer.from(want))).toBe(true);
    }
  });

  it('building and sending a whole flow over an instant RPC takes well under the 2 s the legacy attempts cost', async () => {
    const { r } = wired();
    await r.runFlow(sub(), { openNextTree: false, endpoints: [] }); // warm the code paths
    const t0 = performance.now();
    await wired().r.runFlow(sub(), { openNextTree: false, endpoints: [] });
    expect(performance.now() - t0).toBeLessThan(700);
  });
});

describe('chain runner: the stage writes go out together (perf-2026-10-10, lane SPEED)', () => {
  function run(o: { failStageAt?: number } = {}) {
    const ev: string[] = [];
    let n = 0;
    let last: TransactionInstruction[] = [];
    const kind = new Map<string, string>();
    const rpc: RpcLike = {
      name: 'a',
      latestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1_000 }),
      sendRaw: async () => { const sig = `a-${n++}`; const k = isStage(last) ? `stage@${last[0].data.readUInt32LE(8)}` : isChunk(last) ? 'chunk' : isVerify(last) ? 'verify' : isVjs(last) ? 'vjs' : 'other'; kind.set(sig, k); if (k.startsWith('stage')) ev.push(`send ${k}`); return sig; },
      confirmed: async (sig) => {
        const k = kind.get(sig)!;
        if (!k.startsWith('stage')) return;
        // the failing write fails at once, its siblings confirm 50 ms later
        if (o.failStageAt !== undefined && k === `stage@${o.failStageAt}`) { ev.push(`fail ${k}`); throw new Error(`tx ${sig}: {"InstructionError":[0,{"Custom":6000}]}`); }
        await new Promise((r) => setTimeout(r, 50));
        ev.push(`confirm ${k}`);
      },
    };
    const r = createChainRunner({
      rpcs: [rpc], signer: Keypair.generate(), bufferRentLamports: 1_228_000_000, digest: () => new Uint8Array(32), rowOf: async () => 3n,
      nfModel: async () => new NfModel(),
      pa: async () => ({ era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 }),
      onSend: (_n, ixs) => { last = ixs; },
      // 250-byte writes: the 536-byte stage payload of an empty nullifier tree becomes three writes
      stageWriteBytes: 250, rebroadcastMs: 0,
    });
    return { r, ev };
  }

  it('every stage write is sent before the first one confirms; vp_vjs waits for all of them', async () => {
    const { r, ev } = run();
    await r.runFlow(sub(), { openNextTree: false, endpoints: [] });
    const sends = ev.filter((e) => e.startsWith('send'));
    expect(sends).toEqual(['send stage@0', 'send stage@250', 'send stage@500']);
    expect(ev.findIndex((e) => e.startsWith('confirm'))).toBeGreaterThan(ev.lastIndexOf('send stage@500'));
    expect(ev.filter((e) => e.startsWith('confirm')).length).toBe(3);
  });

  it('a failed stage write fails the flow only once its siblings have settled (none is still being sent)', async () => {
    const { r, ev } = run({ failStageAt: 0 });
    await expect(r.runFlow(sub(), { openNextTree: false, endpoints: [] })).rejects.toThrow(/Custom/);
    const at = ev.indexOf('fail stage@0');
    expect(at).toBeGreaterThanOrEqual(0);
    expect(ev.filter((e) => e === 'confirm stage@250' || e === 'confirm stage@500').length).toBe(2);
  });
});
