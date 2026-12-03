import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, type AccountInfo, type Connection } from '@solana/web3.js';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { pdas, vpRefillRelayer, ZK_SHIELDED } from '../src/chain/index';
import { CU_LIMITS } from '../src/chain/cuLimits';
import { b58 } from '../src/relayer/runner';
import { createFeeReserveWorker, reserveInterval } from '../src/server/feeReserve';
import { FileStore } from '../src/server/fileStore';
import { MemoryStore, type KeyValueStore } from '../src/vault';

const era = 7n;
const signer = Keypair.fromSeed(new Uint8Array(32).fill(1));
const other = Keypair.fromSeed(new Uint8Array(32).fill(2)).publicKey;
const target = 1_000_000;
const blockhash = new PublicKey(new Uint8Array(32).fill(7)).toBase58();
type Account = AccountInfo<Buffer>;

function setup() {
  const configBytes = Buffer.alloc(928);
  configBytes.write('P1V2CFG\0');
  configBytes.writeBigUInt64LE(era, 8);
  configBytes.write('P1V2FEE\0', 920);
  // D79: the reserve layout of 80 bytes (period one day, no period yet)
  const reserveBytes = Buffer.alloc(80);
  reserveBytes.write('P1V2FEE\0');
  reserveBytes.writeBigUInt64LE(era, 8);
  signer.publicKey.toBuffer().copy(reserveBytes, 16);
  reserveBytes.writeBigUInt64LE(BigInt(target), 48);
  reserveBytes.writeBigUInt64LE(86_400n, 56);
  const config = { owner: ZK_SHIELDED, executable: false, lamports: 1_000_000, data: configBytes };
  const reserve = { owner: ZK_SHIELDED, executable: false, lamports: 1_500_000, data: reserveBytes };
  const payer = { owner: SystemProgram.programId, executable: false, lamports: 100_000, data: Buffer.alloc(0) };
  const snapshot: (Account | null)[] = [config, reserve, payer];
  const signed: Transaction[] = [];
  const rpc = {
    getGenesisHash: vi.fn(async () => 'test-genesis'),
    getMultipleAccountsInfo: vi.fn(async () => snapshot),
    getMinimumBalanceForRentExemption: vi.fn(async () => 100_000),
    getLatestBlockhash: vi.fn(async () => ({ blockhash, lastValidBlockHeight: 100 })),
    getFeeForMessage: vi.fn(async (): Promise<{ value: number | null }> => ({ value: 5_000 })),
    sendRawTransaction: vi.fn(async (data: Buffer | Uint8Array) => {
      const tx = Transaction.from(data);
      signed.push(tx);
      return b58(tx.signature!);
    }),
    getSignatureStatuses: vi.fn(async (): Promise<{ context: { slot: number }; value: unknown[] }> => ({ context: { slot: 100 }, value: [null] })),
    getEpochInfo: vi.fn(async () => ({ absoluteSlot: 90, blockHeight: 99 })),
    getTransaction: vi.fn(async (): Promise<unknown> => null),
  };
  const store = new MemoryStore();
  const log = vi.fn<(line: string) => void>();
  const run = (journal: KeyValueStore | null = store) => createFeeReserveWorker({
    conn: rpc as unknown as Connection, era, signer, store: journal ?? undefined, log,
  });
  return { run, rpc, log, store, config, reserve, payer, snapshot, signed };
}

describe('common fee reserve scheduler', () => {
  it('checks infrequently, allows disabling, and coalesces overlapping ticks', async () => {
    expect(reserveInterval()).toBe(300_000);
    expect(reserveInterval('0')).toBe(0);
    expect(reserveInterval('1')).toBe(60_000);
    expect(() => reserveInterval('NaN')).toThrow();
    const f = setup();
    f.payer.lamports = 800_000;
    const worker = f.run();
    const a = worker.tick();
    expect(worker.tick()).toBe(a);
    expect(await a).toBe('above-threshold');
    expect(await worker.tick()).toBe('above-threshold');
    expect(f.rpc.getGenesisHash).toHaveBeenCalledTimes(1);
    expect(f.rpc.getMultipleAccountsInfo).toHaveBeenCalledTimes(2);
    expect(f.rpc.getMultipleAccountsInfo).toHaveBeenCalledWith([pdas.config(era), pdas.feeReserve(era), signer.publicKey], 'finalized');
    expect(f.rpc.getMinimumBalanceForRentExemption).not.toHaveBeenCalled();
    expect(f.rpc.getLatestBlockhash).not.toHaveBeenCalled();
    expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
    expect(f.log).toHaveBeenCalledTimes(1);
  });

  it.each<[string, (f: ReturnType<typeof setup>) => void, string]>([
    ['reserve absent', f => { f.snapshot[1] = null; }, 'not-configured'],
    ['old pool format', f => { f.config.data = f.config.data.subarray(0, 920); }, 'not-configured'],
    ['unknown extension', f => { f.config.data[920] ^= 1; }, 'ineligible-reserve'],
    ['wrong era in config', f => { f.config.data.writeBigUInt64LE(8n, 8); }, 'ineligible-reserve'],
    ['config from wrong owner', f => { f.config.owner = other; }, 'ineligible-reserve'],
    ['reserve from wrong owner', f => { f.reserve.owner = other; }, 'ineligible-reserve'],
    ['wrong era in reserve', f => { f.reserve.data.writeBigUInt64LE(8n, 8); }, 'ineligible-reserve'],
    ['malformed reserve', f => { f.reserve.data[0] ^= 1; }, 'ineligible-reserve'],
    ['different configured relayer', f => { other.toBuffer().copy(f.reserve.data, 16); }, 'ineligible-reserve'],
    ['missing relayer', f => { f.snapshot[2] = null; }, 'unfunded-or-invalid-relayer'],
    ['system data account', f => { f.payer.data = Buffer.alloc(1); }, 'unfunded-or-invalid-relayer'],
    ['zero available after rent', f => { f.reserve.lamports = 100_000; }, 'reserve-empty'],
    ['relayer cannot pay the network fee', f => { f.payer.lamports = 0; }, 'relayer-cannot-pay-fee'],
    ['fee exceeds benefit', f => { f.reserve.lamports = 103_000; }, 'refill-below-fee'],
    ['unknown network fee', f => { f.rpc.getFeeForMessage.mockResolvedValue({ value: null }); }, 'fee-unavailable'],
    // D79: a reserve of before the cap refuses refills until migrated; a period that gave its target waits
    ['reserve of before D79', f => { f.reserve.data = f.reserve.data.subarray(0, 56); }, 'legacy-reserve'],
    ['period target given', f => { f.reserve.data.writeBigUInt64LE(BigInt(Math.floor(Date.now() / 1000)), 64); f.reserve.data.writeBigUInt64LE(BigInt(target), 72); }, 'period-cap'],
    ['period left below the fee', f => { f.reserve.data.writeBigUInt64LE(BigInt(Math.floor(Date.now() / 1000)), 64); f.reserve.data.writeBigUInt64LE(BigInt(target - 4_000), 72); }, 'period-cap'],
  ])('makes no transfer for %s', async (_reason, mutate, expected) => {
    const f = setup();
    mutate(f);
    expect(await f.run().tick()).toBe(expected);
    expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
    expect(await f.store.keys()).toEqual([]);
  });

  it('D79: a period that gave its target is read from the reserve alone, before any blockhash or fee', async () => {
    const f = setup();
    f.reserve.data.writeBigUInt64LE(BigInt(Math.floor(Date.now() / 1000)), 64);
    f.reserve.data.writeBigUInt64LE(BigInt(target), 72);
    expect(await f.run().tick()).toBe('period-cap');
    expect(f.rpc.getLatestBlockhash).not.toHaveBeenCalled();
    expect(f.rpc.getFeeForMessage).not.toHaveBeenCalled();
    expect(f.log).toHaveBeenCalledWith(`fee reserve: state=period-cap era=7 period_start=${f.reserve.data.readBigUInt64LE(64)} period_secs=86400 refilled=${target}`);
    // the period is over by the wall clock: the refill goes ahead
    f.reserve.data.writeBigUInt64LE(BigInt(Math.floor(Date.now() / 1000) - 86_400), 64);
    expect(await f.run().tick()).toBe('submitted');
  });

  it('waits if the journal is absent, corrupt or cannot be written', async () => {
    const f = setup();
    expect(await f.run(null).tick()).toBe('read-only-no-journal');
    const read = vi.spyOn(f.store, 'get').mockResolvedValueOnce(Buffer.from('{}'));
    expect(await f.run().tick()).toBe('check-unavailable');
    read.mockRestore();
    vi.spyOn(f.store, 'put').mockRejectedValue(new Error('storage unavailable'));
    expect(await f.run().tick()).toBe('check-unavailable');
    expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
  });

  it('persists the local signature before the only instruction and measures the finalized transaction', async () => {
    const f = setup();
    const dir = mkdtempSync(join(tmpdir(), 'styx-fee-test-'));
    try {
      const journal = new FileStore(dir, true);
      f.rpc.sendRawTransaction.mockImplementationOnce(async bytes => {
        const tx = Transaction.from(bytes);
        f.signed.push(tx);
        const sig = b58(tx.signature!);
        const keys = await journal.keys();
        expect(keys).toHaveLength(1);
        expect(JSON.parse(Buffer.from((await journal.get(keys[0]))!).toString())).toEqual({ signature: sig, lastValidBlockHeight: 100 });
        return sig;
      });
      expect(await f.run(journal).tick()).toBe('submitted');
      const tx = f.signed[0];
      const signature = b58(tx.signature!);
      expect(tx.verifySignatures()).toBe(true);
      expect(tx.feePayer?.equals(signer.publicKey)).toBe(true);
      // D79: the refill goes with its kind's compute limit (chain/cuLimits.ts) first
      expect(tx.instructions).toHaveLength(2);
      const limit = ComputeBudgetProgram.setComputeUnitLimit({ units: CU_LIMITS.vp_refill_relayer });
      expect(tx.instructions[0].programId).toEqual(limit.programId);
      expect(tx.instructions[0].data).toEqual(limit.data);
      const expected = vpRefillRelayer(signer.publicKey, era, signer.publicKey);
      expect(tx.instructions[1].programId).toEqual(expected.programId);
      expect(tx.instructions[1].data).toEqual(expected.data);
      expect(tx.instructions[1].keys.map(k => k.pubkey)).toEqual(expected.keys.map(k => k.pubkey));
      expect(f.rpc.sendRawTransaction).toHaveBeenCalledWith(expect.any(Uint8Array), { skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 2 });
      const message = tx.compileMessage();
      const keys = message.staticAccountKeys;
      const preBalances = keys.map(() => 0);
      const postBalances = keys.map(() => 0);
      const source = keys.findIndex(k => k.equals(pdas.feeReserve(era)));
      const payer = keys.findIndex(k => k.equals(signer.publicKey));
      preBalances[source] = 1_500_000;
      postBalances[source] = 900_000;
      preBalances[payer] = 100_000;
      postBalances[payer] = 695_000;
      f.rpc.getSignatureStatuses.mockResolvedValue({ context: { slot: 120 }, value: [{ confirmationStatus: 'finalized' }] });
      f.rpc.getTransaction.mockResolvedValue({ transaction: { message }, meta: { err: null, preBalances, postBalances, fee: 5_000 } });
      expect(await f.run(new FileStore(dir, true)).tick()).toBe('finalized');
      expect(f.log).toHaveBeenCalledWith(`fee reserve: state=finalized era=7 signature=${signature} reserve_debit_lamports=600000 relayer_net_lamports=595000 network_fee_lamports=5000`);
      expect(await journal.keys()).toEqual([]);
      expect(f.rpc.getMultipleAccountsInfo).toHaveBeenCalledTimes(1);
      expect(f.rpc.sendRawTransaction).toHaveBeenCalledTimes(1);
      // Only ENOENT means absent. An unreadable journal must not lead to a second submission.
      const badKey = 'busy';
      mkdirSync(join(dir, Buffer.from(badKey).toString('hex')));
      await expect(journal.get(badKey)).rejects.toThrow();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('reconciles a lost broadcast response on restart and retries only after observed expiry', async () => {
    const f = setup();
    f.rpc.sendRawTransaction.mockRejectedValueOnce(new Error('secret-test-transport-url'));
    expect(await f.run().tick()).toBe('broadcast-unconfirmed');
    const resumed = f.run();
    expect(await resumed.tick()).toBe('pending');
    f.rpc.getEpochInfo.mockResolvedValue({ absoluteSlot: 101, blockHeight: 101 });
    expect(await resumed.tick()).toBe('pending'); // stale signature-history node
    f.rpc.getSignatureStatuses.mockResolvedValue({ context: { slot: 110 }, value: [{ confirmationStatus: 'confirmed', confirmations: 1 }] });
    expect(await resumed.tick()).toBe('pending');
    f.rpc.getSignatureStatuses.mockResolvedValue({ context: { slot: 111 }, value: [null] });
    expect(await resumed.tick()).toBe('expired-unobserved');
    expect(f.rpc.sendRawTransaction).toHaveBeenCalledTimes(1);
    f.rpc.getLatestBlockhash.mockResolvedValue({ blockhash: other.toBase58(), lastValidBlockHeight: 200 });
    expect(await resumed.tick()).toBe('submitted');
    expect(f.rpc.sendRawTransaction).toHaveBeenCalledTimes(2);
    expect(f.log.mock.calls.flat().join(' ')).not.toContain('secret-test-transport-url');
  });

  it('does not claim a successful refill for an on-chain error or an unavailable receipt', async () => {
    const f = setup();
    const worker = f.run();
    expect(await worker.tick()).toBe('submitted');
    f.rpc.getSignatureStatuses.mockResolvedValue({ context: { slot: 120 }, value: [{ confirmationStatus: 'finalized', err: { InstructionError: [0, 'Custom'] } }] });
    expect(await worker.tick()).toBe('failed');
    expect(f.rpc.getTransaction).not.toHaveBeenCalled();
    expect(f.rpc.sendRawTransaction).toHaveBeenCalledTimes(1);
    expect(await f.store.keys()).toEqual([]);
    f.rpc.getLatestBlockhash.mockResolvedValue({ blockhash: other.toBase58(), lastValidBlockHeight: 230 });
    expect(await worker.tick()).toBe('submitted');
    f.rpc.getSignatureStatuses.mockResolvedValue({ context: { slot: 140 }, value: [{ confirmationStatus: 'finalized', err: null }] });
    expect(await worker.tick()).toBe('finalized');
    expect(f.log).toHaveBeenLastCalledWith(expect.stringMatching(/state=finalized .*amount=unavailable$/));
  });
});
