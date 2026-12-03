/**
 * D75 on the envelope relay worker (relay lane 2026-12-03). The relay ships before the devnet era moves from door + F
 * (note cap 100 SOL + F, vp_deposit_envelope, 56 data bytes) to door + 3F (note cap 100 SOL + 3F with the nine doors,
 * vp_deposit_envelope_prepaid, 64 data bytes), so every check of the worker takes both rules:
 *   - the envelope profile the worker pins (P01_V2_REQUIRE_ENVELOPE_PROFILE=1: envelopeRelayProfile, readRelayerView
 *     and the service's precheck); a 3F era read as 'mismatch' refuses every payment with 'envelope-profile';
 *   - the pool accounts it reads (readPoolAccounts: netEnvelopeDeposits, envelopePrepaid);
 *   - the mirror's deposit attribution (rpcSource authenticatedDeposit). The envelope crowd check counts only
 *     attributed deposits, so a 3F deposit the mirror does not attribute would never count, and after the switch the
 *     relay would refuse payments with 'envelope-crowd'.
 */
import { describe, expect, it } from 'vitest';
import { PublicKey, type Connection } from '@solana/web3.js';
import bs58 from 'bs58';
import { disc, pdas, vpDeposit, vpDepositEnvelope, ZK_SHIELDED, type PoolAccounts } from '../src/chain/ix';
import { paramsFromConfig } from '../src/chain/poolChain';
import { DEFAULT_POOL_PARAMS, F, LAMPORTS_PER_SOL as SOL } from '../src/constants';
import { concat, u32le, u64le, utf8 } from '../src/felt';
import { ENVELOPE_FACE_CAP, ENVELOPE_FUNDING_DOORS, ENVELOPE_NOTE_CAP, PREPAID_ENVELOPE_NOTE_CAP } from '../src/fixedEnvelope';
import { createMirror } from '../src/mirror';
import { connectionMirrorRpc, memoryRecordStore, rpcEpochSource } from '../src/mirror/rpcSource';
import { envelopeRelayProfile, readPoolAccounts, readRelayerView } from '../src/relayer/chainView';
import { envelopeDepositGroups } from '../src/relayer/envelopeCrowd';
import { PoolReplica, type SyncedEvent } from '../src/sync';
import type { Statement } from '../src/vjs';
import { h } from './fixture';

const NINE = [...ENVELOPE_FUNDING_DOORS];
const SIX = [1n, 5n, 10n, 20n, 50n, 100n].map(s => s * SOL);
const CAP_F = ENVELOPE_NOTE_CAP;
const CAP_3F = PREPAID_ENVELOPE_NOTE_CAP;
const pool = pdas.config(0n);

/** a v2 config account (wp8-interface offsets): params block at 48, doors from P(22) */
function config(cap: bigint, doors: readonly bigint[], o: { a?: bigint; fee?: bigint; claims?: bigint; ndoors?: bigint } = {}) {
  const data = Buffer.alloc(920);
  data.write('P1V2CFG');
  const set = (i: number, v: bigint) => data.writeBigUInt64LE(v, 48 + i * 8);
  set(0, o.a ?? 0n); set(1, o.fee ?? F); set(2, cap); set(11, 750n); set(20, o.claims ?? 1n);
  set(21, o.ndoors ?? BigInt(doors.length)); doors.forEach((d, i) => set(22 + i, d));
  return data;
}
const conn = (data: Buffer) => ({
  getAccountInfo: async (k: PublicKey) => (k.equals(pool) ? { data, owner: ZK_SHIELDED } : null),
  getSlot: async () => 10, getMultipleAccountsInfo: async () => [null, null, null],
}) as unknown as Connection;
const viewOpts = { era: 0n, pool, nullifiers: () => new Set<string>(), inFlight: () => [], stageSlots: 5n, marginSlots: 5n, canOpenNextTree: false };
const stmt = { g: 0n, tLo: 100n, bDep: 100n, bExit: 100n };

/** the profiles the program accepts as an envelope pool (validate_params, 97d77d09), each with its deposit credit */
const ACCEPTED: [string, Buffer, bigint | null][] = [
  ['nine doors, door + F (devnet today)', config(CAP_F, NINE), F],
  ['nine doors, door + 3F (D75)', config(CAP_3F, NINE), 3n * F],
  ['six doors, door + F (legacy table)', config(CAP_F, SIX), null],
];
/** caps and tables that are no envelope profile of either rule */
const REFUSED: [string, Buffer][] = [
  ['six doors at the 3F cap', config(CAP_3F, SIX)],
  ['the bare face cap', config(ENVELOPE_FACE_CAP, NINE)],
  ['door + 2F', config(ENVELOPE_FACE_CAP + 2n * F, NINE)],
  ['door + 4F', config(ENVELOPE_FACE_CAP + 4n * F, NINE)],
  ['one lamport under door + 3F', config(CAP_3F - 1n, NINE)],
  ['one lamport over door + 3F', config(CAP_3F + 1n, NINE)],
  ['one lamport over door + F', config(CAP_F + 1n, NINE)],
  ['3F cap, claims off', config(CAP_3F, NINE, { claims: 0n })],
  ['3F cap, another asset', config(CAP_3F, NINE, { a: 1n })],
  ['3F cap, another fee', config(CAP_3F, NINE, { fee: F + 1n })],
  ['3F cap, nine doors reversed', config(CAP_3F, [...NINE].reverse())],
  ['3F cap, eight of the nine doors', config(CAP_3F, NINE.slice(0, 8))],
  ['3F cap, a tenth door', config(CAP_3F, [...NINE, 200n * SOL])],
  ['3F cap, 3 SOL door changed to 4 SOL', config(CAP_3F, NINE.map(d => (d === 3n * SOL ? 4n * SOL : d)))],
];

describe('D75 relay: the envelope profile of either deposit rule', () => {
  it('envelopeRelayProfile takes door + F and door + 3F pools and nothing else', () => {
    for (const [label, data] of ACCEPTED) {
      const params = paramsFromConfig(data);
      expect(envelopeRelayProfile(params, true), label).toBe('fixed');
      expect(envelopeRelayProfile(params, false), label).toBe('fixed');
    }
    for (const [label, data] of REFUSED) {
      const params = paramsFromConfig(data);
      expect(envelopeRelayProfile(params, true), label).toBe('mismatch');
      expect(envelopeRelayProfile(params, false), label).toBe('historical');
    }
    expect(envelopeRelayProfile(DEFAULT_POOL_PARAMS, true)).toBe('mismatch');
  });

  it('readRelayerView pins either rule (crowd check on, no profile mismatch) and refuses every other configuration', async () => {
    for (const [label, data] of ACCEPTED) {
      const pinned = await readRelayerView(conn(data), { ...viewOpts, requireEnvelopeProfile: true, envelopeCrowd: () => true });
      expect(pinned.envelopeProfileMismatch, label).toBe(false);
      expect(pinned.envelopeCrowd?.(stmt as Statement), label).toBe(true);
      expect(pinned.bounds?.cNote, label).toBe(paramsFromConfig(data).C_note);
      // without a history provider the crowd check fails closed
      expect((await readRelayerView(conn(data), { ...viewOpts, requireEnvelopeProfile: true })).envelopeCrowd?.(stmt as Statement), label).toBe(false);
    }
    for (const [label, data] of REFUSED) {
      const pinned = await readRelayerView(conn(data), { ...viewOpts, requireEnvelopeProfile: true, envelopeCrowd: () => true });
      expect(pinned.envelopeProfileMismatch, label).toBe(true);
      expect(pinned.envelopeCrowd, label).toBeUndefined();
      expect((await readRelayerView(conn(data), viewOpts)).envelopeProfileMismatch, label).toBe(false);
    }
  });

  it('readPoolAccounts names the credit of each rule: F, 3F, or none outside the nine-door envelope pools', async () => {
    for (const [label, data, prepaid] of ACCEPTED) {
      const pa = await readPoolAccounts(conn(data), 0n);
      expect(pa.envelopePrepaid, label).toBe(prepaid);
      expect(pa.netEnvelopeDeposits, label).toBe(prepaid !== null);
    }
    for (const [label, data] of REFUSED) {
      const pa = await readPoolAccounts(conn(data), 0n);
      expect(pa.envelopePrepaid, label).toBeNull();
      expect(pa.netEnvelopeDeposits, label).toBe(false);
    }
  });
});

const pa = { era: 0n, queue: PublicKey.default, cptable: PublicKey.default, currentTree: 0, nfTree: () => PublicKey.default } as unknown as PoolAccounts;
const lastData = (ixs: { data: Buffer }[]) => new Uint8Array(ixs[ixs.length - 1].data);
const key = (k: number) => new Uint8Array(32).fill(k);
const limbsOf = (b: Uint8Array) => [0, 1, 2, 3].map(i => Buffer.from(b).readBigUInt64LE(8 * i));
const depositLog = (seq: bigint, value: bigint, x: Uint8Array, idx: number) =>
  concat(utf8('P1V2DEP'), u64le(seq), u64le(value), x, key(20 + idx), u32le(0), u32le(idx));
const program = ZK_SHIELDED.toBase58();
function depositTx(o: { ixData: Uint8Array; value: bigint; x: Uint8Array; signer: string; feePayer?: string; slot?: number; seq?: bigint; idx?: number; err?: unknown; blockTime?: number }) {
  const keys = o.feePayer ? [o.feePayer, o.signer, pool.toBase58(), program] : [o.signer, pool.toBase58(), program];
  const s = keys.indexOf(o.signer);
  return {
    slot: o.slot ?? 5, blockTime: o.blockTime ?? 1,
    meta: {
      err: o.err ?? null, preBalances: [], postBalances: [],
      logMessages: [`Program ${program} invoke [1]`, `Program data: ${Buffer.from(depositLog(o.seq ?? 0n, o.value, o.x, o.idx ?? 0)).toString('base64')}`, `Program ${program} success`],
    },
    transaction: { message: { header: { numRequiredSignatures: keys.length - 2 }, accountKeys: keys, instructions: [{ programIdIndex: keys.length - 1, accounts: [s, s + 1], data: bs58.encode(o.ixData) }] } },
  };
}
const attributed = async (tx: ReturnType<typeof depositTx>) =>
  (await connectionMirrorRpc({ rpcEndpoint: 'http://unused.invalid' }, async (m) => (m === 'getTransaction' ? tx : null)).transaction('sig'))?.deposit;

describe('D75 relay: the mirror attributes both envelope deposit forms', () => {
  const x = key(1);
  const xb = Buffer.from(x);
  const signer = new PublicKey(key(3)).toBase58();
  const legacyIx = lastData(vpDepositEnvelope(PublicKey.default, pa, SOL, 0n, limbsOf(x)));
  const prepaidIx = lastData(vpDepositEnvelope(PublicKey.default, pa, SOL, 0n, limbsOf(x), 3n * F));
  const doorIx = lastData(vpDeposit(PublicKey.default, pa, SOL, limbsOf(x)));

  it('takes vp_deposit (48 B), vp_deposit_envelope (56 B) and vp_deposit_envelope_prepaid (64 B) with the logged commitment', async () => {
    expect([doorIx.length, legacyIx.length, prepaidIx.length]).toEqual([48, 56, 64]);
    expect(Buffer.from(prepaidIx.subarray(0, 8))).toEqual(Buffer.from(disc('vp_deposit_envelope_prepaid')));
    // the base58 form the RPC returns: the prepaid discriminator starts 0xf6, so every 64-byte form is 88 characters
    expect(bs58.encode(prepaidIx).length).toBe(88);
    expect(bs58.encode(legacyIx).length).toBe(77);
    for (const [ixData, value] of [[doorIx, SOL], [legacyIx, SOL + F], [prepaidIx, SOL + 3n * F]] as const) {
      expect(await attributed(depositTx({ ixData, value, x, signer }))).toMatchObject({ pool: pool.toBase58(), signer });
    }
    // the signer, not the fee payer, is attributed
    const sponsor = new PublicKey(key(4)).toBase58();
    expect(await attributed(depositTx({ ixData: prepaidIx, value: SOL + 3n * F, x, signer, feePayer: sponsor }))).toMatchObject({ signer });
  });

  it('refuses crossed forms, another commitment, a failed transaction and a signer that did not sign', async () => {
    const value = SOL + 3n * F;
    const crossed: [string, Uint8Array][] = [
      ['prepaid discriminator at 56 B', concat(prepaidIx.subarray(0, 24), xb)],
      ['prepaid discriminator at 48 B', concat(prepaidIx.subarray(0, 16), xb)],
      ['envelope discriminator at 64 B', concat(legacyIx.subarray(0, 24), u64le(value), xb)],
      ['door discriminator at 64 B', concat(doorIx.subarray(0, 16), u64le(0n), u64le(value), xb)],
      ['door discriminator at 56 B', concat(doorIx.subarray(0, 16), u64le(0n), xb)],
      ['prepaid at 72 B, x last', concat(prepaidIx.subarray(0, 32), u64le(1n), xb)],
      ['prepaid with another x', concat(prepaidIx.subarray(0, 32), concat(...[9n, 2n, 3n, 4n].map(u64le)))],
      ['an unknown discriminator at 64 B', concat(disc('vp_deposit_envelope_prepaid_v2'), prepaidIx.subarray(8))],
    ];
    for (const [label, ixData] of crossed) expect(await attributed(depositTx({ ixData, value, x, signer })), label).toBeUndefined();
    expect(await attributed(depositTx({ ixData: prepaidIx, value, x, signer, err: { InstructionError: [0, { Custom: 9152 }] } }))).toBeUndefined();
    const unsigned = depositTx({ ixData: prepaidIx, value, x, signer, feePayer: new PublicKey(key(4)).toBase58() });
    unsigned.transaction.message.header.numRequiredSignatures = 1;
    expect(await attributed(unsigned)).toBeUndefined();
  });

  it('a door + F and a door + 3F deposit reach the replica with their values and depositors, and both count for the crowd', async () => {
    const now = 1_000_000;
    const [a, b] = [new PublicKey(key(3)).toBase58(), new PublicKey(key(5)).toBase58()];
    const xa = key(1); const xbb = key(6);
    const txs: Record<string, ReturnType<typeof depositTx>> = {
      f: depositTx({ ixData: lastData(vpDepositEnvelope(PublicKey.default, pa, SOL, 0n, limbsOf(xa))), value: SOL + F, x: xa, signer: a, slot: 5, seq: 0n, idx: 0, blockTime: now - 60 }),
      p: depositTx({ ixData: lastData(vpDepositEnvelope(PublicKey.default, pa, 2n * SOL, 0n, limbsOf(xbb), 3n * F)), value: 2n * SOL + 3n * F, x: xbb, signer: b, slot: 6, seq: 1n, idx: 1, blockTime: now - 60 }),
    };
    const rpc = connectionMirrorRpc({ rpcEndpoint: 'http://unused.invalid' }, async (m, params) => (m === 'getTransaction' ? txs[String(params[0])] : null));
    const funders: Record<string, string> = { [a]: new PublicKey(key(7)).toBase58(), [b]: new PublicKey(key(8)).toBase58() };
    const source = rpcEpochSource({ ...rpc, finalizedSlot: async () => 12,
      signatures: async (_, o) => (o.before ? [] : [{ signature: 'p', slot: 6, err: null }, { signature: 'f', slot: 5, err: null }]),
      firstFunder: async (address) => funders[address] ?? null,
    }, { firstSlot: 0, epochSlots: 10, records: memoryRecordStore() });
    const replica = new PoolReplica(h);
    const deposits = (replica.apply(await createMirror(source).window(0n)) as SyncedEvent[]).filter((e): e is Extract<SyncedEvent, { kind: 'deposit' }> => e.kind === 'deposit');
    expect(deposits.map(e => e.log.door)).toEqual([SOL + F, 2n * SOL + 3n * F]);
    expect(deposits.map(e => [new PublicKey(e.depositor!.signer).toBase58(), new PublicKey(e.depositor!.funder!).toBase58()])).toEqual([[a, funders[a]], [b, funders[b]]]);
    for (const e of deposits) expect(e.depositor!.pool).toEqual(pool.toBytes());
    expect(envelopeDepositGroups(deposits, pool.toBytes(), stmt, BigInt(now), 60)).toBe(2);
  });
});
