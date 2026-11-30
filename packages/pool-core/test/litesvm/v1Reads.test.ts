/**
 * fix-2026-10-11 D2 (verify F2) on the real programs: the litesvm RPC now serves a v1 transaction as devnet does (with
 * maxSupportedTransactionVersion 1; -32015 below it). In the open epoch: (1) a junk v1 transaction naming the pool
 * program and the accumulator PDA, then (2) the payment's own vp_vjs re-sent as a v1 transaction (anyone may submit
 * one without our relayer). The payer's wallet follows its landing on the polled feed (the OHTTP read route), and a
 * second payment in the same epoch needs the relayer's open-epoch tail read to count that v1 vp_vjs (else 9123).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AddressLookupTableAccount, Keypair, SystemProgram, TransactionInstruction, PublicKey } from '@solana/web3.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { connectionPoolChain } from '../../src/chain/poolChain.js';
import { disc, pdas, ZK_SHIELDED } from '../../src/chain/ix.js';
import { compileV1, encodeV1 } from '../../src/chain/txv1.js';
import { rawRpcOfConnection, readTxLogs } from '../../src/chain/txLogs.js';
import type { RpcLike } from '../../src/relayer/runner.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { decodeWire, lookupTablesOf } from './shim.js';
import { ERA, startWorld, type World } from './world.js';
import { fund, makeWallet, walletWithNote } from './wallets.js';

let W: World;
const v1Sigs: string[] = [];
let junkSent = false;

/** a v1 wire of these instructions, the fee payer `payer` its one signer */
function v1Wire(ixs: TransactionInstruction[], payer: Keypair, blockhash: string): Uint8Array {
  const { messageBytes, signers } = compileV1(ixs, payer.publicKey, { blockhash, lastValidBlockHeight: 0 });
  return encodeV1(messageBytes, signers, () => ed25519.sign(messageBytes, payer.secretKey.subarray(0, 32)));
}

/** the relayer's endpoint, with every vp_vjs transaction re-sent as v1 (the first one after a junk v1 transaction) */
function v1PoolTx(r: RpcLike): RpcLike {
  const done = new Map<string, string>();
  return {
    ...r,
    async sendRaw(wire) {
      const key = Buffer.from(wire).toString('base64');
      const tables = new Map<string, string[]>();
      for (const a of lookupTablesOf(wire)) tables.set(a, AddressLookupTableAccount.deserialize((await W.bridge.get(a))!.data).addresses.map((k) => k.toBase58()));
      const d = decodeWire(wire, tables);
      const vjs = d.ixs.some((ix) => ix.p === ZK_SHIELDED.toBase58() && Buffer.from(ix.d, 'base64').subarray(0, 8).equals(Buffer.from(disc('vp_vjs'))));
      if (!vjs) return r.sendRaw(wire);
      const seen = done.get(key);
      if (seen) return seen; // a rebroadcast of the same transaction
      const { blockhash } = await W.conn.getLatestBlockhash();
      if (!junkSent) {
        junkSent = true;
        const junk = Keypair.generate();
        await W.bridge.call('airdrop', { to: junk.publicKey.toBase58(), lamports: 10_000_000 });
        const t = SystemProgram.transfer({ fromPubkey: junk.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1_000_000 });
        t.keys.push({ pubkey: ZK_SHIELDED, isSigner: false, isWritable: false }, { pubkey: pdas.acc(ERA), isSigner: false, isWritable: false });
        const sig = await W.conn.sendRawTransaction(v1Wire([t], junk, blockhash), { skipPreflight: true });
        expect(W.shim.landed.find((l) => l.sig === sig)?.ok).toBe(true);
        v1Sigs.push(sig);
      }
      // the compute-budget instructions go into the v1 config (compileV1), as the pool program's fixed values
      const ixs = d.ixs.map((ix) => new TransactionInstruction({
        programId: new PublicKey(ix.p), keys: ix.a.map(([k, s, w]) => ({ pubkey: new PublicKey(k), isSigner: s, isWritable: w })), data: Buffer.from(ix.d, 'base64'),
      }));
      const sig = await r.sendRaw(v1Wire(ixs, W.relayerKey, blockhash));
      v1Sigs.push(sig);
      done.set(key, sig);
      return sig;
    },
  };
}

beforeAll(async () => { W = await startWorld({ svc: { wrapRpc: (r) => v1PoolTx(r) } }); }, 300_000);
afterAll(async () => { await W?.close(); });

describe('v1 transactions in the open epoch (litesvm, real programs, fix-2026-10-11 D2)', () => {
  it('a junk v1 transaction and a v1 vp_vjs: the polled wallet feed sees the landing, the next flow in the epoch lands', async () => {
    // the payer follows its landing on the polled feed, as the app does over the read route
    const polled = () => ({ ...connectionPoolChain(W.conn, ERA, { pollLogsMs: 100, idleCheckMs: 20, authority: W.operator.publicKey }), clock: async () => ({ slot: BigInt(W.slot), unixTs: W.unix }) });
    const A = await walletWithNote(W, 1_000_000_000n, { chain: polled });
    const C = await walletWithNote(W, 1_000_000_000n, { chain: polled });
    const B = makeWallet(W);
    await B.create();
    for (let i = 0; i < 25; i++) {
      const k = await fund(W, 1_000_000_000);
      await W.depositAs(k, 500_000_000n, randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b)));
    }
    await W.crank();
    await W.checkpoint(); await W.checkpoint(); await W.checkpoint();
    await A.sync(); await C.sync();
    const pay = async (x: typeof A) => {
      const req = await B.createRequest({ amountLamports: 200_000_000n });
      const p = x.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 200_000_000n });
      expect(p.guard.verdict).toBe('send');
      return x.send(await x.prepare(p), { waitLandingMs: 60_000 });
    };
    const before = W.shim.landed.length;
    const r1 = await pay(A).catch((e) => { console.log(`[litesvm] relayer: ${W.relayerLog.slice(-6).join(' | ').slice(0, 800)}`); throw e; });
    expect(r1.attempts).toBe(1);
    expect(v1Sigs.length).toBe(2); // the junk one, then the payment's vp_vjs, both v1
    // (3) the RPC refuses them at version 0 (-32015), as devnet does; read at version 1 they are served
    await expect(W.conn.getTransaction(v1Sigs[1], { commitment: 'confirmed', maxSupportedTransactionVersion: 0 })).rejects.toThrow(/version \(1\)/);
    const logs = await readTxLogs(rawRpcOfConnection(W.conn), v1Sigs[1], 'confirmed');
    expect(logs!.logMessages.some((l) => l.startsWith('Program data: '))).toBe(true);
    // the second payment of the epoch: the relayer's witness must include the v1 vp_vjs (no warp in between)
    const r2 = await pay(C).catch((e) => { console.log(`[litesvm] relayer: ${W.relayerLog.slice(-6).join(' | ').slice(0, 800)}`); throw e; });
    expect(r2.attempts).toBe(1);
    expect(v1Sigs.length).toBe(3);
    const bad = W.shim.landed.slice(before).filter((l) => !l.ok);
    if (bad.length) console.log(`[litesvm] failed: ${bad.map((l) => l.err + ' ' + l.logs.slice(-3).join(' / ')).join(' || ').slice(0, 1200)}`);
    expect(bad.length).toBe(0);
    expect(W.relayerLog.some((l) => /refused|flow failed/.test(l))).toBe(false);
  }, 900_000);
});
