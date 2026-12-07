/**
 * speed2-2026-10-15 items 4 and 5 (founder picks): a job status that names the landed transaction lands the payment once
 * the chain shows that transaction carries it (never on the worker's word alone), and the landing is asked every second
 * (LANDING_POLL_MS), the same for every wallet.
 */
import { describe, expect, it } from 'vitest';
import { SystemProgram } from '@solana/web3.js';
import { connectionPoolChain } from '../src/chain/poolChain.js';
import { ZK_SHIELDED } from '../src/chain/ix.js';
import { LANDING_POLL_MS } from '../src/wallet/core.js';
import { concat, toHex, u32le } from '../src/felt.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { crowd, fresh, world } from './world.js';
import type { PoolChain, RelayerClient } from '../src/wallet/types.js';

const rb = (n: number) => randomBytes(platformCsprng, n);

describe('connectionPoolChain.landingOf: the transaction a status names, checked on the chain', () => {
  const nf1 = rb(32);
  const vjs = (nf: Uint8Array) => concat(new TextEncoder().encode('P1V2VJS'), u32le(0), nf, rb(100));
  // W-2 (audit 2026-12-04): the event is read only inside the frame of the program named here; the pool by default
  const logs = (ev: Uint8Array, by = ZK_SHIELDED.toBase58()) => [`Program ${by} invoke [1]`, `Program data: ${Buffer.from(ev).toString('base64')}`, `Program ${by} success`];
  const chainWith = (tx: unknown) => connectionPoolChain({ rpcEndpoint: 'https://styx.example/api/v2/read' } as never, 0n, { raw: async (m) => { expect(m).toBe('getTransaction'); return tx; } });

  it('its slot when that transaction carries the VJS of this nf1 and no error; null otherwise', async () => {
    expect(await chainWith({ slot: 1234, meta: { err: null, logMessages: logs(vjs(nf1)) } }).landingOf!('sig', toHex(nf1))).toBe(1234n);
    expect(await chainWith({ slot: 1234, meta: { err: { InstructionError: [0, 'x'] }, logMessages: logs(vjs(nf1)) } }).landingOf!('sig', toHex(nf1))).toBeNull();
    expect(await chainWith({ slot: 1234, meta: { err: null, logMessages: logs(vjs(rb(32))) } }).landingOf!('sig', toHex(nf1))).toBeNull();
    expect(await chainWith(null).landingOf!('sig', toHex(nf1))).toBeNull();
  });

  it('W-2: the same VJS bytes logged by another program, or by no program frame at all, land nothing', async () => {
    const other = SystemProgram.programId.toBase58();
    expect(await chainWith({ slot: 1234, meta: { err: null, logMessages: logs(vjs(nf1), other) } }).landingOf!('sig', toHex(nf1))).toBeNull();
    expect(await chainWith({ slot: 1234, meta: { err: null, logMessages: [`Program data: ${Buffer.from(vjs(nf1)).toString('base64')}`] } }).landingOf!('sig', toHex(nf1))).toBeNull();
    // a pool frame that ended before the line, then a foreign frame carrying it
    const pool = ZK_SHIELDED.toBase58();
    const split = [`Program ${pool} invoke [1]`, `Program ${pool} success`, ...logs(vjs(nf1), other)];
    expect(await chainWith({ slot: 1234, meta: { err: null, logMessages: split } }).landingOf!('sig', toHex(nf1))).toBeNull();
    // and the pool's own line next to a foreign one still lands
    expect(await chainWith({ slot: 77, meta: { err: null, logMessages: [...logs(vjs(rb(32)), other), ...logs(vjs(nf1))] } }).landingOf!('sig', toHex(nf1))).toBe(77n);
  });
});

/** a payment ready to leave from A to B's request; the feed never reports the landing (only a status can) */
async function ready(o: { wrapRelayer?: (r: RelayerClient) => RelayerClient; landingOf?: (W: ReturnType<typeof world>) => PoolChain['landingOf'] }) {
  const W = world();
  const A = W.mk({
    wrapRelayer: o.wrapRelayer as never,
    wrapChain: (c) => ({ ...c, onLogs: () => () => {}, ...(o.landingOf ? { landingOf: o.landingOf(W) } : {}) }),
  });
  const B = W.mk();
  await A.wal.create(); await B.wal.create();
  const oneTime = fresh();
  await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
  W.sim.endEpoch();
  crowd(W.sim);
  W.sim.endEpoch(); W.sim.endEpoch();
  W.setClock(W.sim.unixTs + 400);
  await A.wal.sync(); await B.wal.sync();
  const req = await B.wal.createRequest({ amountLamports: 370_000_000n });
  const pp = await A.wal.prepare(A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 370_000_000n }));
  return { W, A, pp };
}
const fromSim = (W: ReturnType<typeof world>) => async (sig: string, nf1: string) => {
  const l = W.sim.landed.find((x) => x.nf1 === nf1);
  return sig.startsWith('vjssig') && l ? l.slot : null;
};

describe('a status that names the landing (items 4 and 5)', () => {
  it('lands the payment from the transaction it names, once the chain shows that transaction carries it', async () => {
    const { W, A, pp } = await ready({ landingOf: fromSim });
    const res = await A.wal.send(pp, { waitLandingMs: 5_000, queueWaitMs: 5_000, statusPollMs: 20 });
    expect(res.attempts).toBe(1);
    expect(res.slot).toBe(W.sim.landed[0].slot);
    expect(A.events.map((e) => e.kind)).toContain('confirmed');
  });

  it('a status whose transaction does not carry this payment is not believed: no landing comes from it', async () => {
    const { A, pp } = await ready({ landingOf: () => async () => null });
    await expect(A.wal.send(pp, { waitLandingMs: 200, queueWaitMs: 400, statusPollMs: 20 })).rejects.toThrow();
    expect(A.events.map((e) => e.kind)).not.toContain('confirmed');
  });

  it('the landing is asked every second (LANDING_POLL_MS), the same for every wallet', async () => {
    expect(LANDING_POLL_MS).toBe(1_000);
    let handedAt = 0;
    const asked: number[] = [];
    const { A, pp } = await ready({
      landingOf: fromSim,
      wrapRelayer: (r) => ({
        ...r,
        submit: async (b) => { const a = await r.submit(b); handedAt = Date.now(); return a; },
        status: async (id) => { asked.push(Date.now()); return r.status!(id); },
      }),
    });
    await A.wal.send(pp, { waitLandingMs: 10_000, queueWaitMs: 10_000 });
    expect(asked.length).toBeGreaterThanOrEqual(1);
    expect(asked[0] - handedAt).toBeGreaterThanOrEqual(900);
    expect(asked[0] - handedAt).toBeLessThan(1_600);
  });
});
