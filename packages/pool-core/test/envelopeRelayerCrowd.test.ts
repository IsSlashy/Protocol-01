import { describe, expect, it } from 'vitest';
import { PublicKey, type Connection } from '@solana/web3.js';
import bs58 from 'bs58';
import { disc, pdas, ZK_SHIELDED } from '../src/chain/ix';
import { concat, u32le, u64le, utf8 } from '../src/felt';
import { RECORD_BYTES } from '../src/constants';
import { createMirror, decodeWindow, encodeWindow } from '../src/mirror';
import { connectionMirrorRpc, memoryRecordStore, rpcEpochSource } from '../src/mirror/rpcSource';
import { PoolReplica, type DepositAttribution, type SyncedEvent } from '../src/sync';
import { MemoryStore } from '../src/vault';
import { envelopeCrowdCheck, envelopeDepositGroups } from '../src/relayer/envelopeCrowd';
import { readRelayerView } from '../src/relayer/chainView';
import { ENVELOPE_FUNDING_DOORS, ENVELOPE_NOTE_CAP } from '../src/fixedEnvelope';
import { F } from '../src/constants';
import type { Statement } from '../src/vjs';
import { h } from './fixture';

const key = (k: number) => new Uint8Array(32).fill(k);
const pool = pdas.config(0n);
const zero = new Uint8Array(32);
const stmt = { g: 0n, tLo: 100n, bDep: 100n, bExit: 100n };
const now = 1_000_000;
type Dep = Extract<SyncedEvent, { kind: 'deposit' }>;
function event(i: number): Dep {
  return {
    kind: 'deposit', log: { kind: 'deposit', tree: 0, idx: i, seq: BigInt(i), door: 10n, x: key(1), leaf: key(1) },
    meta: { feePayer: key(60), recipient: zero, records: [new Uint8Array(RECORD_BYTES), new Uint8Array(RECORD_BYTES)], vOut: 0n, unixTs: now - 60, slot: 80n },
    depositor: { pool: pool.toBytes(), signer: key(i + 1), funder: key(100 + i) },
  };
}
describe('public envelope deposit floor', () => {
  it('admits zero public output with one group and still refuses a public payout at the same checkpoint', () => {
    const check = envelopeCrowdCheck({ events: [event(0)] }, pool.toBytes());
    const admission = (vOut: bigint) => check({ ...stmt, vOut }, BigInt(now), 60);
    expect(admission(1_000_000_000n)).toBe(false);
    expect(admission(0n)).toBe(true);
    expect(admission(1n)).toBe(false);
  });

  it('selects the guard from the on-chain config and refuses a fixed profile lacking any history provider', async () => {
    const data = Buffer.alloc(920);
    data.write('P1V2CFG');
    const set = (i: number, v: bigint) => data.writeBigUInt64LE(v, 48 + i * 8);
    set(1, F); set(2, ENVELOPE_NOTE_CAP); set(11, 750n); set(20, 1n);
    const account = { data, owner: ZK_SHIELDED };
    const conn = { getAccountInfo: async () => account, getSlot: async () => 10, getMultipleAccountsInfo: async () => [null, null, null] } as unknown as Connection;
    const opts = { era: 0n, pool, nullifiers: () => new Set<string>(), inFlight: () => [], stageSlots: 5n, marginSlots: 5n, canOpenNextTree: false };
    for (const doors of [ENVELOPE_FUNDING_DOORS, ENVELOPE_FUNDING_DOORS.filter(d => d === 1_000_000_000n || d >= 5_000_000_000n)]) {
      set(21, BigInt(doors.length)); doors.forEach((d, i) => set(22 + i, d));
      expect((await readRelayerView(conn, opts)).envelopeCrowd?.(stmt as Statement)).toBe(false);
      const pinned = await readRelayerView(conn, { ...opts, requireEnvelopeProfile: true, envelopeCrowd: () => true });
      expect(pinned.envelopeCrowd?.(stmt as Statement)).toBe(true);
      expect(pinned.envelopeProfileMismatch).toBe(false);
    }
    set(20, 0n);
    expect((await readRelayerView(conn, opts)).envelopeCrowd).toBeUndefined();
    const restarted = await readRelayerView(conn, { ...opts, requireEnvelopeProfile: true });
    expect(restarted.envelopeProfileMismatch).toBe(true);
    account.owner = PublicKey.default;
    await expect(readRelayerView(conn, opts)).rejects.toThrow('config owner');
  });

  it('counts mature public deposits in this pool, root, time window and tree, grouped by verified signer and first funder', () => {
    const rows = Array.from({ length: 20 }, (_, i) => event(i));
    const count = (evs: SyncedEvent[]) => envelopeDepositGroups(evs, pool.toBytes(), stmt, BigInt(now), 60);
    expect(count(rows)).toBe(20);
    const last = rows.pop()!;
    expect(count([...rows, rows[0]])).toBe(19);
    const attr = last.depositor!;
    const invalid: Dep[] = [
      { ...last, depositor: undefined }, { ...last, depositor: { ...attr, funder: null } },
      { ...last, depositor: { ...attr, funder: rows[0].depositor!.funder } },
      { ...last, depositor: { ...attr, pool: key(50) } }, { ...last, log: { ...last.log, migrated: true } },
      { ...last, log: { ...last.log, tree: 1 } }, { ...last, log: { ...last.log, idx: 100 } },
      { ...last, meta: { ...last.meta, slot: 101n } }, { ...last, meta: { ...last.meta, unixTs: now - 59 } },
      { ...last, meta: { ...last.meta, unixTs: now - 604801 } },
    ];
    for (const ev of invalid) expect(count([...rows, ev])).toBe(19);
    expect(count([...rows, ...invalid, last])).toBe(19); // its public link to an existing funder coalesces two signers
    expect(count([...rows, { ...last, depositor: undefined }, last])).toBe(20);
  });

  it('authenticates the instruction signer with a different fee payer; old and extended windows reconstruct the same note root', async () => {
    const p = ZK_SHIELDED.toBase58();
    const signer = new PublicKey(key(3)).toBase58();
    const sponsor = new PublicKey(key(4)).toBase58();
    const x = key(1);
    const field = concat(utf8('P1V2DEP'), u64le(0n), u64le(2n), x, key(2), u32le(0), u32le(0));
    const logs = [`Program ${p} invoke [1]`, 'Program data: ' + Buffer.from(field).toString('base64'), `Program ${p} success`];
    const tx = { slot: 5, blockTime: now, meta: { err: null, logMessages: logs }, transaction: { message: {
      header: { numRequiredSignatures: 2 }, accountKeys: [sponsor, signer, pool.toBase58(), p],
      instructions: [{ programIdIndex: 3, accounts: [1, 2], data: bs58.encode(concat(disc('vp_deposit_envelope'), u64le(1n), u64le(1n), x)) }],
    } } };
    const rpc = connectionMirrorRpc({ rpcEndpoint: '' }, async () => tx);
    const source = rpcEpochSource({ ...rpc, finalizedSlot: async () => 12,
      signatures: async (_, o) => o.before ? [] : [{ signature: 'd', slot: 5, err: null }],
      firstFunder: async a => new PublicKey(a === signer ? key(5) : key(6)).toBase58(),
    }, { firstSlot: 0, epochSlots: 10, records: memoryRecordStore() });
    const bytes = await createMirror(source).window(0n);
    const actual = new PoolReplica(h);
    const [e] = actual.apply(bytes) as Dep[];
    const attribution: DepositAttribution = { pool: pool.toBytes(), signer: key(3), funder: key(5) };
    expect(e.depositor).toEqual(attribution);
    expect(e.meta.feePayer).toEqual(key(4));
    const legacy = new PoolReplica(h);
    const oldEvents = decodeWindow(bytes).events.filter(f => Buffer.from(f.subarray(0, 7)).toString() !== 'P1V2DPR');
    const oldBytes = encodeWindow(0n, oldEvents);
    const disk = new MemoryStore();
    await disk.put('win:0', oldBytes);
    const persisted = await createMirror(source, disk).window(0n);
    expect(Buffer.from(persisted).equals(oldBytes)).toBe(true);
    const [old] = legacy.apply(persisted) as Dep[];
    expect(old.depositor).toBeUndefined(); expect(old.log).toEqual(e.log);
    expect(legacy.treeAt(0, 1).root()).toEqual(actual.treeAt(0, 1).root());
    expect(legacy.acc).toEqual(actual.acc);
    tx.transaction.message.header.numRequiredSignatures = 1;
    expect((await rpc.transaction('d'))?.deposit).toBeUndefined();
    tx.transaction.message.header.numRequiredSignatures = 2;
    tx.meta.logMessages = [logs[0], `Program ${sponsor} invoke [2]`, logs[1], `Program ${sponsor} success`, logs[2]];
    expect((await rpc.transaction('d'))?.deposit).toBeUndefined();
  });
});
