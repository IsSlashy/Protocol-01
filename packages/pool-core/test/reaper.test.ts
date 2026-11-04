/**
 * No buffer rent is ever lost (founder 2026-10-05 ~21:30: "meme si la personne ferme son navigateur"): the flow runs
 * on the relayer, detached from the browser; what could still strand a buffer is the relayer process itself (killed,
 * a frozen serverless instance, an RPC error on close_per_flow). The runner tracks its open buffers, and the reaper
 * closes every per-flow buffer of the key that no flow of this process holds and that is older than any flow can be.
 */
import { describe, expect, it } from 'vitest';
import { Keypair, PublicKey } from '@solana/web3.js';
import { reapOrphans } from '../src/relayer/reaper.js';
import { createChainRunner, type RpcLike } from '../src/relayer/runner.js';
import { NfModel } from '../src/chain/nft.js';
import { PROOF_BYTES_V61, RECORD_BYTES } from '../src/constants.js';
import { platformCsprng, randomBytes, randomCanonicalLimbs } from '../src/rng.js';
import { disc } from '../src/chain/ix.js';
import type { Submission } from '../src/relayer/submission.js';

describe('the reaper', () => {
  const mk = () => Keypair.generate().publicKey;
  it('closes an old orphan, leaves a live buffer and a young one (a flow of another instance), and goes on past a failed close', async () => {
    const orphan = mk(); const live = mk(); const young = mk(); const stuck = mk();
    const created = new Map([[orphan.toBase58(), 1_000], [live.toBase58(), 1_000], [young.toBase58(), 9_500], [stuck.toBase58(), 1_000]]);
    const closed: string[] = [];
    const r = await reapOrphans({
      listBuffers: async () => [orphan, live, young, stuck].map((pubkey) => ({ pubkey, lamports: 1_245_171_840 })),
      createdSlot: async (b) => created.get(b.toBase58()) ?? null,
      slot: async () => 10_000,
      close: async (b) => { if (b.equals(stuck)) throw new Error('rpc down'); closed.push(b.toBase58()); return 'sig'; },
      live: () => new Set([live.toBase58()]),
      minAgeSlots: 3_000,
    });
    expect(closed).toEqual([orphan.toBase58()]);
    expect(r).toEqual({ closed: 1, lamports: 1_245_171_840, live: 1, young: 1, failed: 1 });
  });
  it('a buffer whose creation slot cannot be read is left for the next pass', async () => {
    const b = mk();
    const closed: string[] = [];
    const r = await reapOrphans({
      listBuffers: async () => [{ pubkey: b, lamports: 1 }], createdSlot: async () => null, slot: async () => 10_000,
      close: async (x) => { closed.push(x.toBase58()); return 's'; }, live: () => new Set(), minAgeSlots: 3_000,
    });
    expect(closed).toEqual([]);
    expect(r.young).toBe(1);
  });
});

describe('the runner tracks its open buffers (lockedRent and live)', () => {
  function setup(o: { failPool?: boolean; failClose?: boolean }) {
    const signer = Keypair.generate();
    let n = 0;
    const rpc: RpcLike = {
      name: 'a',
      latestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1_000 }),
      sendRaw: async () => `s${n++}`,
      confirmed: async () => {},
    };
    const sends: string[] = [];
    const runner = createChainRunner({
      rpcs: [rpc], signer, bufferRentLamports: 1_000, receiptsRentLamports: 100, aggregateRentLamports: 10, digest: () => new Uint8Array(32), rowOf: async () => 3n,
      nfModel: async () => new NfModel(),
      pa: async () => ({ era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 }),
      onSend: (_n, ixs) => {
        const d = Buffer.from(ixs[ixs.length - 1].data.subarray(0, 8));
        const name = d.equals(Buffer.from(disc('vp_vjs'))) ? 'vjs' : d.equals(Buffer.from(disc('close_per_flow'))) ? 'close' : 'other';
        sends.push(name);
        if (name === 'vjs' && o.failPool) throw new Error('pool tx refused');
        if (name === 'close' && o.failClose) throw new Error('rpc down');
      },
    });
    const statement = randomCanonicalLimbs(platformCsprng, 40);
    statement.fill(0, 21 * 8, 22 * 8);
    statement.fill(0, 28 * 8, 33 * 8);
    const sub: Submission = { mode: 'immediate', kind: 'real', statement, proof: randomBytes(platformCsprng, PROOF_BYTES_V61), records: [new Uint8Array(RECORD_BYTES), new Uint8Array(RECORD_BYTES)], recipient: new Uint8Array(32) };
    return { runner, sub, sends };
  }
  it('a landed flow leaves nothing open', async () => {
    const S = setup({});
    await S.runner.runFlow(S.sub, { openNextTree: false, endpoints: [] });
    expect(S.runner.lockedRent!()).toBe(0n);
    expect(S.runner.liveBuffers!().size).toBe(0);
  });
  it('a failed flow whose close_per_flow also failed: the buffer is no longer live but its rent stays counted as locked, for the reaper', async () => {
    const S = setup({ failPool: true, failClose: true });
    await expect(S.runner.runFlow(S.sub, { openNextTree: false, endpoints: [] })).rejects.toThrow(/pool tx refused/);
    expect(S.sends.filter((x) => x === 'close').length).toBe(1);
    expect(S.runner.liveBuffers!().size).toBe(0);
    // D12: the pool transaction failed after the aggregation, so the buffer holds its aggregate (10), not its receipts
    expect(S.runner.lockedRent!()).toBe(1_010n);
    S.runner.forget!([...S.runner.lockedBuffers!()]);
    expect(S.runner.lockedRent!()).toBe(0n);
  });
  it('a failed flow whose close landed leaves nothing locked', async () => {
    const S = setup({ failPool: true });
    await expect(S.runner.runFlow(S.sub, { openNextTree: false, endpoints: [] })).rejects.toThrow(/pool tx refused/);
    expect(S.runner.lockedRent!()).toBe(0n);
  });
});

/**
 * WP10c: a reservation of the relayer key left by a flow that did not land (a network event after its first
 * transaction) holds its rent and bond. Once past its expiry (then past the statement's t_hi: no flow can consume it
 * any more), the reaper expires it: the rent comes back to the key, the bond (1,000,000) goes to the fee pot, the
 * bounded residual of point 45. A live reservation is never touched.
 */
describe('the reservation reaper', () => {
  it('expires only the key\'s reservations past their expiry; goes on past a failed expire', async () => {
    const { reapReservations } = await import('../src/relayer/reaper.js');
    const mk = () => Keypair.generate().publicKey;
    const old = mk(); const live = mk(); const stuck = mk();
    const done: string[] = [];
    const r = await reapReservations({
      list: async () => [{ pubkey: old, expiry: 9_000n, lamports: 1_501_000 }, { pubkey: live, expiry: 10_500n, lamports: 1_501_000 }, { pubkey: stuck, expiry: 1n, lamports: 1_501_000 }],
      slot: async () => 10_000,
      expire: async (p) => { if (p.equals(stuck)) throw new Error('rpc down'); done.push(p.toBase58()); return 'sig'; },
    });
    expect(done).toEqual([old.toBase58()]);
    expect(r).toEqual({ expired: 1, live: 1, failed: 1 });
  });
});
