/**
 * privacy-2026-11 fix 6 (plan review P9), the mirror side: for each new deposit wallet the mirror reads once who first
 * funded it (public data) and the window carries it in the deposit's meta, so every wallet's guard groups a seeded
 * crowd from the windows it already reads, with no request naming anyone.
 */
import { describe, expect, it } from 'vitest';
import { Keypair, PublicKey } from '@solana/web3.js';
import { createMirror } from '../src/mirror/index.js';
import { connectionMirrorRpc, FUNDER_PAGES, FUNDER_TXS, memoryRecordStore, rpcEpochSource, solSourceInto, type MirrorRpc, type RawTx } from '../src/mirror/rpcSource.js';
import { decodeTxMeta, depositFunder, PoolReplica } from '../src/sync.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { h, w } from './fixture.js';
import { SimPool } from './simpool.js';
import { world } from './world.js';

const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
const key = () => Keypair.generate().publicKey.toBase58();

/** the epoch-0 pool transactions of `sim`, each paid by the payer `payers[k]` gives (the k-th pool transaction) */
function txsOf(sim: SimPool, payers: (k: number) => string) {
  // Reconstruct chain transactions, excluding the mirror's optional attribution record.
  const evs = sim.epochs.get(0n)!.filter(ev => String.fromCharCode(...ev.subarray(0, 7)) !== 'P1V2DPR');
  const txs: { sig: string; slot: number; tx: RawTx }[] = [];
  let k = 0;
  for (let i = 0; i < evs.length; i++) {
    const isMeta = ['P1V2TXM', 'P1V2TXS'].includes(String.fromCharCode(...evs[i].subarray(0, 7)));
    const pool = isMeta ? evs[++i] : evs[i];
    txs.push({ sig: `s${k}`, slot: 10_000 + k, tx: { slot: 10_000 + k, blockTime: 1_800_000_000 + k, err: null, logMessages: [`Program data: ${b64(pool)}`], accountKeys: [payers(k), key()], preBalances: [0, 0], postBalances: [0, 0] } });
    k++;
  }
  return txs;
}

function rpcOf(txs: { sig: string; slot: number; tx: RawTx }[], firstFunder?: MirrorRpc['firstFunder']): MirrorRpc {
  return {
    finalizedSlot: async () => 10_000 + 750 + 10,
    signatures: async (_p, o) => (o.before ? [] : [...txs].sort((a, b) => b.slot - a.slot).map((t) => ({ signature: t.sig, slot: t.slot, err: null }))),
    transaction: async (s) => txs.find((t) => t.sig === s)?.tx ?? null,
    ...(firstFunder ? { firstFunder } : {}),
  };
}

describe('privacy-2026-11 fix 6: the mirror writes each deposit wallet\'s first funder', () => {
  it('deposits carry it, once per wallet; a failed lookup leaves it unknown and is tried again; a checkpoint asks nothing', async () => {
    const sim = new SimPool(w, h);
    for (let i = 0; i < 5; i++) sim.deposit(randomBytes(platformCsprng, 32), 500_000_000n, new Uint8Array(32).fill(i + 1));
    sim.endEpoch();
    const [W1, W2, W3, F1, F3] = [key(), key(), key(), key(), key()];
    // W1 twice, W2 (its lookup fails once), W3 (no funder found), W2 again; then the checkpoint (paid by our relayer)
    const relayer = key();
    const payers = [W1, W1, W2, W3, W2];
    const txs = txsOf(sim, (k) => payers[k] ?? relayer);
    const asked: string[] = [];
    let w2Fails = 1;
    const rpc = rpcOf(txs, async (a) => {
      asked.push(a);
      if (a === W2 && w2Fails-- > 0) throw new Error('rate limited');
      return a === W1 ? F1 : a === W2 ? F3 : null;
    });
    const win = await createMirror(rpcEpochSource(rpc, { epochSlots: 750, firstSlot: 10_000, records: memoryRecordStore() })).window(0n);
    const deps = new PoolReplica(h).apply(win).filter((e) => e.kind === 'deposit');
    const funders = deps.map((e) => { const f = depositFunder(e.meta); return f ? new PublicKey(f).toBase58() : null; });
    expect(deps.map((e) => new PublicKey(e.meta.feePayer).toBase58())).toEqual(payers);
    expect(funders).toEqual([F1, F1, null, null, F3]);
    // one lookup per wallet: W1 once, W2 again after its failure, W3 once (an answer of none is an answer); never the relayer
    expect(asked).toEqual([W1, W2, W3, W2]);
    for (const e of deps) expect(e.meta.vOut).toBe(0n);
  });

  it('a mirror without the lookup writes what it wrote before (32 zero bytes)', async () => {
    const sim = new SimPool(w, h);
    sim.deposit(randomBytes(platformCsprng, 32), 500_000_000n, new Uint8Array(32).fill(1));
    sim.endEpoch();
    const out = await rpcEpochSource(rpcOf(txsOf(sim, () => key())), { epochSlots: 750, firstSlot: 10_000, records: memoryRecordStore() }).events(0n);
    const m = decodeTxMeta(out[0])!;
    expect(m.recipient.every((b) => b === 0)).toBe(true);
    expect(depositFunder(m)).toBeNull();
  });
});

/** a raw JSON-RPC double: the signatures of one wallet (newest first, `n` of them, `failed` ones flagged) and its transactions */
function rawOf(o: { address: string; n: number; failed?: Set<number>; txOf: (i: number) => unknown }) {
  const calls: { method: string; params: unknown[] }[] = [];
  const raw = async (method: string, params: unknown[]) => {
    calls.push({ method, params });
    if (method === 'getSignaturesForAddress') {
      const [addr, opt] = params as [string, { limit: number; before?: string }];
      if (addr !== o.address) return [];
      // index n-1 is the newest, 0 the oldest
      const all = Array.from({ length: o.n }, (_, k) => o.n - 1 - k);
      const start = opt.before ? all.indexOf(Number(opt.before.slice(1))) + 1 : 0;
      return all.slice(start, start + opt.limit).map((i) => ({ signature: `t${i}`, slot: i, err: o.failed?.has(i) ? { x: 1 } : null }));
    }
    if (method === 'getTransaction') return o.txOf(Number((params[0] as string).slice(1)));
    throw new Error(method);
  };
  return { raw, calls };
}
const transfer = (source: string, destination: string, inner = false) => {
  const ix = { program: 'system', parsed: { type: 'transfer', info: { source, destination, lamports: 1 } } };
  return { meta: { err: null, innerInstructions: inner ? [{ instructions: [ix] }] : [] }, transaction: { message: { instructions: inner ? [{ program: 'spl-token', parsed: { type: 'x', info: {} } }] : [ix] } } };
};

describe('privacy-2026-11 fix 6: the first funder of a wallet (connectionMirrorRpc.firstFunder)', () => {
  it('the source of the first SOL into the wallet, from its oldest successful transaction, jsonParsed and finalized', async () => {
    const [A, F, G] = [key(), key(), key()];
    // t0 failed; t1 is the funding; t2 a later transfer from G
    const { raw, calls } = rawOf({ address: A, n: 3, failed: new Set([0]), txOf: (i) => (i === 1 ? transfer(F, A) : transfer(G, A)) });
    expect(await connectionMirrorRpc({ rpcEndpoint: 'x' }, raw).firstFunder!(A)).toBe(F);
    const tx = calls.filter((c) => c.method === 'getTransaction');
    expect(tx.map((c) => c.params[0])).toEqual(['t1']);
    expect(tx[0].params[1]).toEqual({ encoding: 'jsonParsed', commitment: 'finalized', maxSupportedTransactionVersion: 1 });
    expect(calls[0]).toEqual({ method: 'getSignaturesForAddress', params: [A, { commitment: 'finalized', limit: 1_000 }] });
  });

  it('an account created for it, a transfer inside a program call, and nothing sent by the wallet itself', () => {
    const [A, F] = [key(), key()];
    const created = { meta: { err: null }, transaction: { message: { instructions: [{ program: 'system', parsed: { type: 'createAccount', info: { source: F, newAccount: A, lamports: 1 } } }] } } };
    expect(solSourceInto(created, A)).toBe(F);
    expect(solSourceInto(transfer(F, A, true), A)).toBe(F);
    expect(solSourceInto(transfer(A, F), A)).toBeNull();
    // SOL moved between two others in a transaction the wallet only signed
    expect(solSourceInto(transfer(F, key()), A)).toBeNull();
    expect(solSourceInto(transfer(A, A), A)).toBeNull();
    const empty = transfer(F, A);
    Object.assign(empty.transaction.message.instructions[0].parsed.info, { lamports: 0 });
    expect(solSourceInto(empty, A)).toBeNull();
    expect(solSourceInto({ ...transfer(F, A), meta: { err: { x: 1 } } }, A)).toBeNull();
    expect(solSourceInto(null, A)).toBeNull();
  });

  it('excludes funding first visible at or after the deposit slot and refuses gaps in earlier history', async () => {
    const [A, F] = [key(), key()];
    const future = rawOf({ address: A, n: 3, txOf: i => i === 0 ? transfer(A, F) : transfer(F, A) });
    const funder = connectionMirrorRpc({ rpcEndpoint: 'x' }, future.raw).firstFunder!;
    expect(await funder(A, 1)).toBeNull();
    expect(await funder(A, 2)).toBe(F);
    const gap = rawOf({ address: A, n: 3, txOf: i => i === 0 ? null : transfer(F, A) });
    expect(await connectionMirrorRpc({ rpcEndpoint: 'x' }, gap.raw).firstFunder!(A, 2)).toBeNull();
  });

  it('a history of exactly 1,000 transactions is read to its first one; a longer one than the pages read stays unknown', async () => {
    const [A, F, G] = [key(), key(), key()];
    const one = rawOf({ address: A, n: 1_000, txOf: (i) => (i === 0 ? transfer(F, A) : transfer(G, A)) });
    expect(await connectionMirrorRpc({ rpcEndpoint: 'x' }, one.raw).firstFunder!(A)).toBe(F);
    expect(one.calls.filter((c) => c.method === 'getSignaturesForAddress')).toHaveLength(2);
    const long = rawOf({ address: A, n: FUNDER_PAGES * 1_000, txOf: () => transfer(F, A) });
    expect(await connectionMirrorRpc({ rpcEndpoint: 'x' }, long.raw).firstFunder!(A)).toBeNull();
    expect(long.calls.filter((c) => c.method === 'getSignaturesForAddress')).toHaveLength(FUNDER_PAGES);
    expect(long.calls.some((c) => c.method === 'getTransaction')).toBe(false);
    const within = rawOf({ address: A, n: FUNDER_PAGES * 1_000 - 1, txOf: (i) => (i === 0 ? transfer(F, A) : transfer(G, A)) });
    expect(await connectionMirrorRpc({ rpcEndpoint: 'x' }, within.raw).firstFunder!(A)).toBe(F);
  });

  it('no SOL into it among its first transactions: unknown, after FUNDER_TXS reads', async () => {
    const [A, F] = [key(), key()];
    const { raw, calls } = rawOf({ address: A, n: 10, txOf: (i) => (i < FUNDER_TXS ? transfer(A, F) : transfer(F, A)) });
    expect(await connectionMirrorRpc({ rpcEndpoint: 'x' }, raw).firstFunder!(A)).toBeNull();
    expect(calls.filter((c) => c.method === 'getTransaction').map((c) => c.params[0])).toEqual(Array.from({ length: FUNDER_TXS }, (_, i) => `t${i}`));
  });
});

describe('privacy-2026-11 fix 6: end to end, a seeded crowd in the windows', () => {
  it('25 wallets first funded by one address: the wallet counts them once and says so before the send; 25 funders: 25', async () => {
    const run = async (funder: (k: number) => Uint8Array | undefined) => {
      const W = world();
      const A = W.mk();
      const B = W.mk();
      await A.wal.create();
      await B.wal.create();
      const dep = Keypair.generate().publicKey;
      await A.wal.deposit(5_000_000_000n, { address: dep.toBase58(), sendDeposit: async (d, x) => W.sim.deposit(dep.toBytes(), d, x) });
      W.sim.unixTs += 600;
      for (let k = 0; k < 25; k++) W.sim.deposit(randomBytes(platformCsprng, 32), 5_000_000_000n, randomBytes(platformCsprng, 32).map((b, i) => (i % 8 === 7 ? b & 0x3f : b)), funder(k));
      W.sim.endEpoch(); W.sim.endEpoch(); W.sim.endEpoch();
      W.setClock(W.sim.unixTs + 400);
      await A.wal.sync();
      await B.wal.sync();
      const req = await B.wal.createRequest({ amountLamports: 3_200_000_000n });
      return A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 3_200_000_000n }).guard;
    };
    const S = randomBytes(platformCsprng, 32);
    const seededG = await run(() => S);
    expect(seededG.reasons.find((r) => r.code === 'crowd')!.crowd).toBe(2);
    expect(seededG.crowd).toBe(2);
    // a send leaves anyway (point 82), with the line that says the crowd is small
    expect(seededG.notice).toBe(true);
    const apart = await run(() => randomBytes(platformCsprng, 32));
    expect(apart.reasons.find((r) => r.code === 'crowd')!.crowd).toBe(26);
    expect(apart.notice).toBeUndefined();
    // windows built before (no funder): as before
    const before = await run(() => undefined);
    expect(before.reasons.find((r) => r.code === 'crowd')!.crowd).toBe(26);
  }, 600_000);
});
