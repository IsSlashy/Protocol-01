/**
 * D79 on the envelope relay worker, on the real programs (relay lane 2026-12-03). Devnet has a fee reserve installed
 * before D79 (56 bytes); the relay of D79 may ship before or after the program upgrade and before or after the
 * authority migrates that reserve (vp_set_refill_period). The worker's fee reserve observer (server/feeReserve.ts,
 * the one main.ts runs next to the payment service, signed by the relay key) and the relayed payments, on both sides:
 *
 * (1) before the migration (56 bytes): the observer reports legacy-reserve and stops there (no blockhash read, no
 *     journal, no refill sent), deposits still pay their fee into the reserve, and a public payout lands. This case
 *     also runs on the program of before D79 (97d77d09), whose vp_init_fee_reserve writes the 56 bytes itself (run it
 *     alone there with -t: case 2 needs vp_set_refill_period).
 * (2) the same reserve migrated (80 bytes): the observer's refill lands under its compute limit and is measured
 *     finalized, an empty reserve is reported as such, and a second public payout lands.
 * One world for the file, as oneTime.test.ts: a second world started after a payout in a first one left web3.js
 * retrying signatureUnsubscribe on the closed shim socket in a tight loop until the heap ran out (relay lane run g79a).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Keypair, PublicKey, SystemProgram, type Message } from '@solana/web3.js';
import { CU_LIMITS, withCuLimit } from '../../src/chain/cuLimits.js';
import { decodeFeeReserve, FEE_RESERVE_BYTES, FEE_RESERVE_V1_BYTES, vpInitFeeReserve, vpSetRefillPeriod } from '../../src/chain/feeReserve.js';
import { pdas, ZK_SHIELDED } from '../../src/chain/ix.js';
import { F } from '../../src/constants.js';
import { readPoolAccounts } from '../../src/relayer/chainView.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { createFeeReserveWorker } from '../../src/server/feeReserve.js';
import { MemoryStore } from '../../src/vault.js';
import { fund, makeWallet } from './wallets.js';
import { ERA, startWorld, type World } from './world.js';

const SOL = 1_000_000_000n;
/** far above the relay key's 100 SOL, so the observer always wants a refill (balance below 80 % of the target) */
const TARGET = 1_000n * SOL;
const fee = (door: bigint) => (door * 100n + 9_999n) / 10_000n;
/** the fees of the two payers' deposits and of 25 other depositors */
const FEES = 27n * fee(SOL);
const note = () => randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b));
const reserveKey = pdas.feeReserve(ERA);
const balance = async (W: World, k: PublicKey) => BigInt((await W.bridge.get(k))?.lamports ?? 0);
const rent = async (W: World, len: number) => BigInt((await W.bridge.call<{ lamports: number }>('rent', { len })).lamports);

/** the relay's observer over the shim's JSON-RPC; the shim serves no getFeeForMessage: the cluster's 5,000 a signature */
function observer(W: World) {
  const calls: Record<string, number> = {};
  const lines: string[] = [];
  const count = <T>(name: string, f: () => Promise<T>) => { calls[name] = (calls[name] ?? 0) + 1; return f(); };
  const c = W.conn;
  const conn = {
    getGenesisHash: () => count('getGenesisHash', () => c.getGenesisHash()),
    getMultipleAccountsInfo: (keys: PublicKey[], o?: unknown) => count('getMultipleAccountsInfo', () => c.getMultipleAccountsInfo(keys, o as 'finalized')),
    getMinimumBalanceForRentExemption: (n: number, o?: unknown) => count('getMinimumBalanceForRentExemption', () => c.getMinimumBalanceForRentExemption(n, o as 'finalized')),
    getLatestBlockhash: (o?: unknown) => count('getLatestBlockhash', () => c.getLatestBlockhash(o as 'confirmed')),
    getFeeForMessage: (m: Message) => count('getFeeForMessage', async () => ({ context: { slot: 0 }, value: 5_000 * m.header.numRequiredSignatures })),
    sendRawTransaction: (b: Uint8Array, o?: unknown) => count('sendRawTransaction', () => c.sendRawTransaction(b, o as object)),
    getSignatureStatuses: (s: string[], o?: unknown) => count('getSignatureStatuses', () => c.getSignatureStatuses(s, o as { searchTransactionHistory: boolean })),
    getEpochInfo: () => count('getEpochInfo', () => c.getEpochInfo()),
    getTransaction: (s: string, o?: unknown) => count('getTransaction', () => c.getTransaction(s, o as { maxSupportedTransactionVersion: 0 })),
  };
  const store = new MemoryStore();
  const worker = createFeeReserveWorker({
    conn: conn as unknown as Parameters<typeof createFeeReserveWorker>[0]['conn'], era: ERA, signer: W.relayerKey, store, log: (l) => lines.push(l),
  });
  return { tick: () => worker.tick(), calls, lines, store };
}

/** an era with the opt-in reserve paid to the relay key, as on devnet, left as the program before D79 did (56 bytes) */
async function worldWithOldReserve() {
  const W = await startWorld({ alt: true, claims: true, fixedEnvelopes: true, depositFeeBps: 100n, tvl: 4_000n * SOL, svc: { requireEnvelopeProfile: true } });
  await W.sendWire([vpInitFeeReserve(W.operator.publicKey, ERA, W.relayerKey.publicKey, TARGET)], [W.operator]);
  expect((await readPoolAccounts(W.conn, ERA)).feeReserveActive).toBe(true);
  const installed = (await W.bridge.get(reserveKey))!;
  if (installed.data.length === FEE_RESERVE_BYTES) {
    // the D79 program wrote 80 bytes: the account as the program before D79 left it, its first 56 bytes and their rent
    const held = BigInt(installed.lamports) - await rent(W, FEE_RESERVE_BYTES);
    await W.bridge.call('set_account', {
      key: reserveKey.toBase58(), owner: ZK_SHIELDED.toBase58(), lamports: Number(await rent(W, FEE_RESERVE_V1_BYTES) + held),
      data: Buffer.from(installed.data).subarray(0, FEE_RESERVE_V1_BYTES).toString('base64'),
    });
  }
  return W;
}

/**
 * two payers, each with its own 1 SOL envelope funded by a public transfer (one wallet with two close deposits is held
 * by its own top-up-combo guard), and 25 other depositors, each paying the 1 % fee
 */
async function deposits(W: World) {
  const senders = [makeWallet(W), makeWallet(W)];
  for (const sender of senders) {
    await sender.create();
    const sponsor = await fund(W, Number(4n * SOL));
    const signer = Keypair.generate();
    await W.sendWire([SystemProgram.transfer({ fromPubkey: sponsor.publicKey, toPubkey: signer.publicKey, lamports: 3n * SOL })], [sponsor]);
    await W.warp(8);
    await sender.deposit(SOL, { address: signer.publicKey.toBase58(), funders: async () => [sponsor.publicKey.toBase58()], sendDeposit: (door, x, f) => W.depositAs(signer, door, x, f) });
  }
  // a public payout needs GUARD_THRESHOLD (20) depositor groups, each attributed by the mirror to its funder
  for (let i = 0; i < 25; i++) {
    const source = await fund(W, Number(3n * SOL));
    const payer = Keypair.generate();
    await W.sendWire([SystemProgram.transfer({ fromPubkey: source.publicKey, toPubkey: payer.publicKey, lamports: 2n * SOL })], [source]);
    await W.warp(8);
    await W.depositAs(payer, SOL, note(), fee(SOL), F);
    await W.warp(8);
  }
  for (let i = 0; i < 3; i++) await W.checkpoint();
  for (const sender of senders) {
    await sender.sync();
    sender.lock();
    await sender.unlock();
    await sender.sync();
    expect(sender.balance().v2.ready).toBe(SOL + F);
    await sender.vault().restoreTest();
  }
  return senders;
}

/** a 1 SOL public payout relayed by the worker's service (envelope profile required), the payer synced to a fresh checkpoint */
async function payout(W: World, sender: ReturnType<typeof makeWallet>) {
  for (let i = 0; i < 3; i++) await W.checkpoint();
  await sender.sync();
  const destination = Keypair.generate().publicKey;
  const plan = sender.planPayment({ to: { kind: 'address', address: destination.toBase58() }, amountLamports: SOL });
  expect(plan.guard.verdict, JSON.stringify(plan.guard.reasons)).toBe('send');
  await sender.send(await sender.prepare(plan), { waitLandingMs: 120_000 });
  expect(await balance(W, destination)).toBe(SOL);
}

describe('D79 relay on litesvm: the fee reserve observer and the payments, before and after the reserve migration', () => {
  let W: World;
  let o: ReturnType<typeof observer>;
  let senders: Awaited<ReturnType<typeof deposits>>;
  beforeAll(async () => {
    W = await worldWithOldReserve();
    expect(decodeFeeReserve((await W.bridge.get(reserveKey))!.data)).toMatchObject({ layout: 1, targetLamports: TARGET, periodSecs: 0n });
    o = observer(W);
    expect(await o.tick()).toBe('legacy-reserve');
    senders = await deposits(W);
  }, 600_000);
  afterAll(async () => { await W?.close(); });

  it('before the migration (56 bytes): legacy-reserve, no blockhash read, no refill, fees flow in and a public payout lands', async () => {
    const r56 = await rent(W, FEE_RESERVE_V1_BYTES);
    expect(await balance(W, reserveKey)).toBe(r56 + FEES);
    expect(await o.tick()).toBe('legacy-reserve');
    await payout(W, senders[0]);
    expect(await o.tick()).toBe('legacy-reserve');
    // the observer stopped at the reserve read every time: nothing signed, journaled or sent, the fees stay put
    expect(o.calls.getLatestBlockhash ?? 0).toBe(0);
    expect(o.calls.getFeeForMessage ?? 0).toBe(0);
    expect(o.calls.sendRawTransaction ?? 0).toBe(0);
    expect(await o.store.keys()).toEqual([]);
    expect(await balance(W, reserveKey)).toBe(r56 + FEES);
    expect((await W.bridge.get(reserveKey))!.data.length).toBe(FEE_RESERVE_V1_BYTES);
    expect(o.lines).toEqual([`fee reserve: state=legacy-reserve era=${ERA}`]);
  }, 600_000);

  it('after the migration (80 bytes): the refill lands under its limit, is measured, and a public payout still lands', async () => {
    const r80 = await rent(W, FEE_RESERVE_BYTES);
    expect(await o.tick()).toBe('legacy-reserve');
    // the authority migrates the reserve (one hour period), sent with its kind's compute limit
    const migrated = await W.must(withCuLimit([vpSetRefillPeriod(W.operator.publicKey, ERA, 3_600n)]), 'vp_set_refill_period');
    expect(migrated.cu).toBeLessThanOrEqual(CU_LIMITS.vp_set_refill_period);
    expect(decodeFeeReserve((await W.bridge.get(reserveKey))!.data)).toMatchObject({ layout: 2, periodSecs: 3_600n, periodStart: 0n, refilledLamports: 0n });
    expect(await balance(W, reserveKey)).toBe(r80 + FEES);
    // the observer's refill: all the fees above the rent (the period allows one target, far above)
    const relayerBefore = await balance(W, W.relayerKey.publicKey);
    expect(await o.tick()).toBe('submitted');
    const signature = /signature=(\w+)/.exec(o.lines.at(-1)!)![1];
    const landed = await W.conn.getTransaction(signature, { maxSupportedTransactionVersion: 0 });
    expect(landed?.meta?.err).toBeNull();
    const ixs = landed!.transaction.message.compiledInstructions;
    const programs = ixs.map((i) => landed!.transaction.message.staticAccountKeys[i.programIdIndex].toBase58());
    expect(programs).toEqual(['ComputeBudget111111111111111111111111111111', ZK_SHIELDED.toBase58()]);
    expect(Buffer.from(ixs[0].data).readUInt32LE(1)).toBe(CU_LIMITS.vp_refill_relayer);
    expect(await balance(W, reserveKey)).toBe(r80);
    expect(await balance(W, W.relayerKey.publicKey)).toBe(relayerBefore + FEES - 5_000n);
    const after = decodeFeeReserve((await W.bridge.get(reserveKey))!.data);
    expect(after.refilledLamports).toBe(FEES);
    expect(after.periodStart).toBeGreaterThan(0n);
    expect(await o.tick()).toBe('finalized');
    expect(o.lines.at(-1)).toBe(`fee reserve: state=finalized era=${ERA} signature=${signature} reserve_debit_lamports=${FEES} relayer_net_lamports=${FEES - 5_000n} network_fee_lamports=5000`);
    expect(await o.store.keys()).toEqual([]);
    // nothing left above the rent: reported before any blockhash read
    const reads = o.calls.getLatestBlockhash;
    expect(await o.tick()).toBe('reserve-empty');
    expect(o.calls.getLatestBlockhash).toBe(reads);
    // the relay still serves a public payout from the refilled key
    await payout(W, senders[1]);
    expect(await o.tick()).toBe('reserve-empty');
    expect(o.calls.sendRawTransaction).toBe(1);
  }, 600_000);
});
