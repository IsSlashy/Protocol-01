/**
 * D75 on the envelope relay worker, on the real programs (relay lane 2026-12-03). The relay ships while devnet is a
 * nine-door door + F era and must keep working after the era moves to door + 3F (vp_config_propose, then
 * vp_config_apply after P_DELAY). On both sides of the move: the relay view pins the envelope profile
 * (requireEnvelopeProfile, P01_V2_REQUIRE_ENVELOPE_PROFILE=1), the pool accounts name the deposit credit, and the
 * worker's mirror reads the landed deposits (56-byte vp_deposit_envelope before, 64-byte vp_deposit_envelope_prepaid
 * after) from the RPC with their value and their depositor, so the envelope crowd check counts both.
 */
import { describe, expect, it } from 'vitest';
import { Keypair, PublicKey, SystemProgram } from '@solana/web3.js';
import { readConfigParams, vpConfigApply, vpConfigPropose } from '../../src/chain/admin.js';
import { pdas, ZK_SHIELDED } from '../../src/chain/ix.js';
import { F, GUARD_WINDOW_SECONDS } from '../../src/constants.js';
import { encodeWindow } from '../../src/mirror/index.js';
import { connectionMirrorRpc, memoryRecordStore, rpcEpochSource } from '../../src/mirror/rpcSource.js';
import { readPoolAccounts, readRelayerView } from '../../src/relayer/chainView.js';
import { envelopeDepositGroups } from '../../src/relayer/envelopeCrowd.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { PoolReplica, type SyncedEvent } from '../../src/sync.js';
import type { Statement } from '../../src/vjs.js';
import { h } from '../fixture.js';
import { fund } from './wallets.js';
import { ERA, startWorld, type World } from './world.js';

const SOL = 1_000_000_000n;
const CAP_F = 100n * SOL + F;
const CAP_3F = 100n * SOL + 3n * F;
const note = () => randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b));

/** what the worker's relay view and pool read say about the live config */
async function relaySide(W: World) {
  const view = await readRelayerView(W.conn, {
    era: ERA, pool: pdas.config(ERA), nullifiers: () => new Set<string>(), inFlight: () => [], stageSlots: 10n, marginSlots: 20n,
    canOpenNextTree: false, requireEnvelopeProfile: true, envelopeCrowd: () => true,
  });
  const pa = await readPoolAccounts(W.conn, ERA);
  return { mismatch: view.envelopeProfileMismatch, crowd: view.envelopeCrowd?.({ g: 0n } as Statement), cNote: view.bounds?.cNote, net: pa.netEnvelopeDeposits, prepaid: pa.envelopePrepaid };
}

/** a deposit wallet funded by a public transfer one slot before its deposit (the mirror reads that funder) */
async function depositFrom(W: World, door: bigint, prepaid: bigint) {
  const source = await fund(W, Number(door + 2n * SOL));
  const payer = Keypair.generate();
  await W.sendWire([SystemProgram.transfer({ fromPubkey: source.publicKey, toPubkey: payer.publicKey, lamports: door + SOL })], [source]);
  await W.warp(8);
  const sig = await W.depositAs(payer, door, note(), 0n, prepaid);
  await W.warp(8);
  return { sig, payer: payer.publicKey.toBase58(), source: source.publicKey.toBase58() };
}

describe('D75 relay on litesvm: door + F and door + 3F eras', () => {
  it('the relay view, the pool read and the mirror take the era on both sides of its move to door + 3F', async () => {
    const W = await startWorld({ claims: true, fixedEnvelopes: true, delay: 20n, operatorBuffers: 0, tvl: 4_000n * SOL });
    try {
      // door + F (devnet today)
      expect(await relaySide(W)).toEqual({ mismatch: false, crowd: true, cNote: CAP_F, net: true, prepaid: F });
      const before = await depositFrom(W, SOL, F);

      // the move, by the config timelock
      const live = await readConfigParams((await W.bridge.get(pdas.config(ERA)))!.data);
      const moved = live.params.map((v, i) => (i === 2 || i === 13 ? CAP_3F : v));
      await W.must([vpConfigPropose(W.operator.publicKey, ERA, moved, live.treasuryShare, live.depositFeeBps)], 'vp_config_propose');
      expect(await relaySide(W)).toEqual({ mismatch: false, crowd: true, cNote: CAP_F, net: true, prepaid: F });
      await W.warp(50);
      await W.must([vpConfigApply(W.operator.publicKey, ERA)], 'vp_config_apply');

      // door + 3F
      expect(await relaySide(W)).toEqual({ mismatch: false, crowd: true, cNote: CAP_3F, net: true, prepaid: 3n * F });
      const after = await depositFrom(W, 2n * SOL, 3n * F);

      // the mirror's reads of the two landed deposits, over the shim's JSON-RPC as the worker reads devnet
      const rpc = connectionMirrorRpc(W.conn);
      for (const d of [before, after]) {
        const tx = await rpc.transaction(d.sig);
        expect(tx?.deposit, d.sig).toMatchObject({ pool: pdas.config(ERA).toBase58(), signer: d.payer });
      }
      const source = rpcEpochSource(rpc, { firstSlot: 0, epochSlots: W.slot + 1_000, records: memoryRecordStore() });
      const events = new PoolReplica(h).apply(encodeWindow(0n, await source.events(0n))) as SyncedEvent[];
      const deposits = events.filter((e): e is Extract<SyncedEvent, { kind: 'deposit' }> => e.kind === 'deposit');
      expect(deposits.map((e) => e.log.door)).toEqual([SOL + F, 2n * SOL + 3n * F]);
      const who = deposits.map((e) => [new PublicKey(e.depositor!.signer).toBase58(), new PublicKey(e.depositor!.funder!).toBase58()]);
      expect(who).toEqual([[before.payer, before.source], [after.payer, after.source]]);
      for (const e of deposits) expect(Buffer.from(e.depositor!.pool).equals(pdas.config(ERA).toBuffer())).toBe(true);
      // both count for the envelope crowd of a proof whose checkpoint is past their maturity
      const lastTs = Math.max(...deposits.map((e) => e.meta.unixTs));
      const st = { g: 0n, tLo: BigInt(W.slot), bDep: 1_000n, bExit: 1_000n };
      expect(GUARD_WINDOW_SECONDS).toBeGreaterThan(120);
      expect(envelopeDepositGroups(deposits, pdas.config(ERA).toBytes(), st, BigInt(lastTs + 60), 60)).toBe(2);
      // the program id the CU fix (a908a18d) was measured on
      expect(ZK_SHIELDED.toBase58()).toBe('5oHDafYpAwjBszmUompHeZSh3BEXJfLdSxu9M2kfQcUR');
    } finally {
      await W.close();
    }
  }, 300_000);
});
