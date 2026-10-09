/**
 * perf-2026-10-10 (lane SPEED): the nullifier-witness stage writes of a flow go out together, not one after the other.
 * On the real programs (litesvm): vp_stage_write writes its bytes at its own offset of the relayer key's stage PDA and
 * the stage length is the largest end written, so the order the writes land in does not matter. Proved here by
 * delivering them in REVERSE order: the first flow of a fresh key (its stage PDA is created by these writes) and a
 * second flow on the same PDA both land, with no failed transaction.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Transaction } from '@solana/web3.js';
import { disc, pdas, ZK_SHIELDED } from '../../src/chain/ix.js';
import { decodeSubmission } from '../../src/relayer/submission.js';
import { jobIdOf } from '../../src/relayer/index.js';
import { handleRelay } from '../../src/server/handlers.js';
import type { RpcLike } from '../../src/relayer/runner.js';
import type { Service } from '../../src/relayer/service.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { startWorld, type World } from './world.js';
import { fund, makeWallet, walletWithNote } from './wallets.js';

let W: World;
const until = async (f: () => boolean | Promise<boolean>, ms = 10_000) => { const t = Date.now(); while (!(await f())) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 25)); } };
async function crowd(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    const k = await fund(W, 1_000_000_000);
    await W.depositAs(k, 500_000_000n, randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b)));
  }
}

/** the offset of a vp_stage_write in a legacy wire, or null for any other transaction */
function stageOffset(wire: Uint8Array): number | null {
  let tx: Transaction;
  try { tx = Transaction.from(Buffer.from(wire)); } catch { return null; }
  const ix = tx.instructions.find((x) => x.programId.equals(ZK_SHIELDED) && Buffer.from(x.data.subarray(0, 8)).equals(Buffer.from(disc('vp_stage_write'))));
  return ix ? ix.data.readUInt32LE(8) : null;
}

/**
 * Holds the stage writes until none came for 500 ms, then delivers them last first. A runner that sends them one after
 * the other waits for each confirmation, so it never has more than one waiting: they then land in their own order.
 */
function reverser() {
  const delivered: number[] = [];
  let held: { off: number; go: () => void }[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => { if (timer) clearTimeout(timer); timer = null; const h = held; held = []; for (const x of [...h].reverse()) x.go(); };
  const wrap = (r: RpcLike): RpcLike => ({
    name: r.name,
    latestBlockhash: () => r.latestBlockhash(),
    confirmed: (s, l) => r.confirmed(s, l),
    status: r.status ? (s) => r.status!(s) : undefined,
    sendRaw: (wire) => {
      const off = stageOffset(wire);
      if (off === null) return r.sendRaw(wire);
      return new Promise<string>((ok, fail) => {
        held.push({ off, go: () => { delivered.push(off); r.sendRaw(wire).then(ok, fail); } });
        if (timer) clearTimeout(timer);
        timer = setTimeout(flush, 500);
      });
    },
  });
  return { wrap, delivered, reset: () => { delivered.length = 0; } };
}

beforeAll(async () => { W = await startWorld(); }, 300_000);
afterAll(async () => { await W?.close(); });

describe('stage writes sent together (perf-2026-10-10)', () => {
  it('delivered in reverse order, on a fresh stage PDA and then on the same one, both flows land with no failed transaction', async () => {
    const rev = reverser();
    // 250-byte writes: three on these young trees (536 to about 700 bytes of payload), within the per-flow limit (63)
    const S: Service = W.newService({ wrapRpc: rev.wrap, reapEveryMs: 0, stageWriteBytes: 250 });
    expect(await W.bridge.get(pdas.stage(W.relayerKey.publicKey))).toBeNull();
    for (let round = 0; round < 2; round++) {
      rev.reset();
      const bodies: Uint8Array[] = [];
      // the wallet reads the mirror of the service that landed the flows (it holds their records)
      const A = await walletWithNote(W, 1_000_000_000n, { svc: () => S, mirrorSvc: () => S, onRelay: (b) => { bodies.push(b); return false; } });
      const B = makeWallet(W); await B.create();
      await crowd(25); await W.crank(); await W.checkpoint(); await W.checkpoint(); await W.checkpoint();
      await A.sync();
      const req = await B.createRequest({ amountLamports: 100_000_000n });
      const pp = await A.prepare(A.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 100_000_000n }));
      void A.send(pp, { waitLandingMs: 100 }).catch(() => {});
      await until(() => bodies.length > 0);
      const before = W.shim.landed.length;
      await handleRelay(S.relayer, S.submitter, { method: 'POST', ip: '203.0.113.7', body: bodies[0] });
      await S.relayer.idle();
      expect(S.relayer.status(jobIdOf(decodeSubmission(bodies[0]).statement)).state).toBe('landed');
      expect(W.shim.landed.slice(before).filter((l) => !l.ok).length).toBe(0);
      expect(rev.delivered.length).toBe(3);
      // last first: the writes reached the chain in decreasing offset order
      expect(rev.delivered).toEqual([...rev.delivered].sort((x, y) => y - x));
      expect(await W.bridge.get(pdas.stage(W.relayerKey.publicKey))).not.toBeNull();
    }
    S.stop();
  }, 900_000);
});
