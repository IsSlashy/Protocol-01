/**
 * ops-2026-11-03 (plan review C6): the standalone cranker. It runs the worker's crank (server/crank.ts createCrank,
 * unchanged) with its own key and RPC; a dry run sends nothing and prints what it would send; a standby acts only when
 * the primary is late.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ComputeBudgetProgram, Keypair, PublicKey, type Connection } from '@solana/web3.js';
import {
  CHECKPOINT_CU_LIMIT, crankTxKind, dryRun, parseCrankerArgs, readKeyFile, runCranker, standbyDue, withPrice, type CrankerArgs,
} from '../src/server/cranker.js';
import { vpCheckpoint, vpFlush } from '../src/chain/admin.js';
import { pdas } from '../src/chain/ix.js';
import { u64le } from '../src/felt.js';

/* ---------- a value pool held in memory, as the chain answers it ---------- */

const ERA = 0n;
interface PoolModel { slot: bigint; lastCp: bigint; cpCount: bigint; rowCount: number; head: bigint; tail: bigint; leaves: bigint; assigned: bigint; E: bigint; W: bigint }
const QUEUE = new PublicKey(new Uint8Array(32).fill(7));
const CPT = new PublicKey(new Uint8Array(32).fill(9));

function accounts(m: PoolModel): Map<string, Buffer> {
  const cfg = Buffer.alloc(920);
  cfg.set(Buffer.from('P1V2CFG\0', 'latin1'), 0);
  cfg.set(u64le(m.E), 48 + 8 * 11); cfg.set(u64le(m.W), 48 + 8 * 12); cfg.set(u64le(100_000_000_000n), 48 + 8 * 13);
  cfg.set(u64le(0n), 664); cfg.set(u64le(1n), 672); cfg.set(u64le(m.lastCp), 680); cfg.set(u64le(m.cpCount), 688);
  cfg.set(QUEUE.toBytes(), 760); cfg.set(CPT.toBytes(), 792);
  const q = Buffer.alloc(41_024);
  q.set(Buffer.from('P1V2QUE\0', 'latin1'), 0); q.set(u64le(m.head), 16); q.set(u64le(m.tail), 24); q.set(u64le(0n), 32);
  const rows = 168;
  const k = Buffer.alloc(32 + 64 * rows);
  k.set(u64le(BigInt(rows)), 16);
  const o = 32 + 64 * Number((m.cpCount - 1n) % BigInt(rows));
  k.writeUInt32LE(0, o); k.writeUInt32LE(m.rowCount, o + 4); k.set(u64le(m.lastCp), o + 8); k.set(u64le(m.cpCount), o + 24);
  const t = Buffer.alloc(1_168);
  t.set(Buffer.from('P1V2TRE\0', 'latin1'), 0); t.set(u64le(m.assigned), 56); t.set(u64le(m.leaves), 64);
  return new Map([[pdas.config(ERA).toBase58(), cfg], [QUEUE.toBase58(), q], [CPT.toBase58(), k], [pdas.tree(ERA, 0).toBase58(), t]]);
}

/** a read-only fake: every send path throws, so a dry run that tried to send would fail the test */
function fakeConn(model: () => PoolModel, sent?: string[], onSend?: () => void) {
  const ai = (k: PublicKey) => { const d = accounts(model()).get(k.toBase58()); return d ? { data: d, executable: false, lamports: 1, owner: PublicKey.default, rentEpoch: 0 } : null; };
  return {
    getAccountInfo: async (k: PublicKey) => ai(k),
    getMultipleAccountsInfo: async (ks: PublicKey[]) => ks.map(ai),
    getSlot: async () => Number(model().slot),
    getBalance: async () => 1_000_000_000,
    getLatestBlockhash: async () => ({ blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 10 }),
    sendRawTransaction: async () => { if (!sent) throw new Error('a dry run must not send'); sent.push('sig'); onSend?.(); return `sig${sent.length}`; },
    confirmTransaction: async () => ({ value: { err: null } }),
  } as unknown as Connection;
}

const base: PoolModel = { slot: 100_000n, lastCp: 99_000n, cpCount: 50n, rowCount: 400, head: 400n, tail: 400n, leaves: 400n, assigned: 400n, E: 750n, W: 2_250n };
const dryArgs = (o: Partial<CrankerArgs> = {}): CrankerArgs => ({ ...parseCrankerArgs(['--rpc', 'http://x', '--dry-run']).args!, ...o });

describe('the cranker command line', () => {
  it('needs an RPC, and a key unless it is a dry run; a dry run is one tick', () => {
    expect(parseCrankerArgs([]).error).toMatch('--rpc');
    expect(parseCrankerArgs(['--rpc', 'http://x']).error).toMatch('--keypair');
    const d = parseCrankerArgs(['--rpc', 'http://x', '--dry-run']).args!;
    expect(d).toMatchObject({ dryRun: true, once: true, era: 0n, everyMs: 4_000, keepAliveSlots: 1_050n, nearSlots: 30n });
    expect(d.grid).toBeUndefined();
    expect(parseCrankerArgs(['--rpc', 'http://x', '--keypair', 'k.json']).args).toMatchObject({ dryRun: false, once: false, keypair: 'k.json' });
  });

  it('refuses what it cannot use, naming it, and never throws', () => {
    expect(parseCrankerArgs(['--rpc', 'http://x', '--dry-run', '--era', 'one']).error).toBe('--era must be a whole number');
    expect(parseCrankerArgs(['--rpc', 'http://x', '--dry-run', '--every-ms', '100']).error).toMatch('at least 400');
    expect(parseCrankerArgs(['--rpc', 'http://x', '--keypair', 'k', '--simulate']).error).toMatch('dry run');
    expect(parseCrankerArgs(['--rpc', 'http://x', '--dry-run', '--payer', 'nope']).error).toMatch('public key');
    // an empty value (an unset shell variable) is an error, never a silent random payer
    expect(parseCrankerArgs(['--rpc', 'http://x', '--dry-run', '--payer', '']).error).toMatch('public key');
    expect(parseCrankerArgs(['--rpc', 'http://x', '--dry-run', '--simulate']).error).toMatch('--payer');
    expect(parseCrankerArgs(['--rpc', 'http://x', '--dry-run', '--simulate', '--payer', Keypair.generate().publicKey.toBase58()]).args?.simulate).toBe(true);
    expect(parseCrankerArgs(['--rpc', 'http://x', '--dry-run', '--aim-slots', '60']).error).toMatch('--first-slot');
    expect(parseCrankerArgs(['--rpc', 'http://x', '--dry-run', '--first-slot', '5', '--aim-slots', '750']).error).toMatch('grid');
    expect(parseCrankerArgs(['--rpc', 'http://x', '--dry-run', '--colour', 'x']).error).toBe('unknown option --colour');
    expect(parseCrankerArgs(['--rpc']).error).toBe('--rpc needs a value');
  });

  it('reads the worker grid, the standby margin and the compute unit price', () => {
    const a = parseCrankerArgs(['--rpc', 'http://x', '--keypair', 'k', '--first-slot', '507493399', '--standby-slots', '150', '--cu-price', '1000']).args!;
    expect(a.grid).toEqual({ firstSlot: 507_493_399n, slots: 750n, aimSlots: 60n, lateSlots: 20n, snapSlots: 375n });
    expect(a.standbySlots).toBe(150n);
    expect(a.cuPrice).toBe(1_000n);
  });

  it('a malformed key file gives a fixed message, never its bytes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cranker-'));
    const f = join(dir, 'bad.json');
    writeFileSync(f, 'SECRETSECRET{not json');
    expect(() => readKeyFile(f)).toThrow('the keypair file is not readable JSON');
    try { readKeyFile(f); } catch (e) { expect((e as Error).message).not.toMatch('SECRET'); }
    writeFileSync(f, JSON.stringify([1, 2, 3]));
    expect(() => readKeyFile(f)).toThrow('64 bytes');
    const k = Keypair.generate();
    writeFileSync(f, JSON.stringify(Array.from(k.secretKey)));
    expect(readKeyFile(f).publicKey.equals(k.publicKey)).toBe(true);
  });
});

describe('the standby rule', () => {
  const s = { W: 2_250n, keepAliveSlots: 1_050n, standbySlots: 150n, lastCheckpointSlot: 10_000n, queued: 0n, headSinceSlot: null };
  it('acts only past the primary idle bound (W - K) plus the standby margin, or on a queue head still for the margin', () => {
    expect(standbyDue({ ...s, slot: 10_000n + 1_200n + 150n })).toBeNull();
    expect(standbyDue({ ...s, slot: 10_000n + 1_200n + 151n })).toBe('row');
    expect(standbyDue({ ...s, slot: 10_500n, queued: 3n, headSinceSlot: 10_351n })).toBeNull();
    expect(standbyDue({ ...s, slot: 10_500n, queued: 3n, headSinceSlot: 10_350n })).toBe('queue');
    expect(standbyDue({ ...s, slot: 10_500n, queued: 0n, headSinceSlot: 1n })).toBeNull();
  });
});

describe('the compute budget of a cranker with a price', () => {
  const me = Keypair.generate().publicKey;
  const cp = vpCheckpoint(me, 0n, CPT, 0, QUEUE);
  const fl = vpFlush(me, 0n, QUEUE, 0);
  it('without a price the transactions are the worker\'s; with one, the price comes first and a checkpoint asks 20,000 units', () => {
    expect(withPrice(cp)).toBe(cp);
    expect(withPrice(cp, 0n)).toBe(cp);
    const c = withPrice(cp, 5_000n);
    expect(c.length).toBe(3);
    expect(c[0].data).toEqual(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 5_000n }).data);
    expect(c[1].data).toEqual(ComputeBudgetProgram.setComputeUnitLimit({ units: CHECKPOINT_CU_LIMIT }).data);
    const f = withPrice(fl, 5_000n);
    expect(f[1].data).toEqual(fl[0].data);
    expect(crankTxKind(c)).toBe('checkpoint');
    expect(crankTxKind(f)).toBe('flush');
    expect(crankTxKind([ComputeBudgetProgram.setComputeUnitLimit({ units: 1 })])).toBe('other');
  });
});

describe('the dry run', () => {
  it('leaves waiting: it would flush (2 transactions for 3 leaves on 400) and then write a leaves row, and sends nothing', async () => {
    const m = { ...base, tail: 403n, assigned: 403n };
    const lines: string[] = [];
    const r = await dryRun(dryArgs(), { conn: fakeConn(() => m), log: (l) => lines.push(l) });
    expect(r.wouldSend.map((w) => w.kind)).toEqual(['flush', 'checkpoint']);
    expect(r.checkpoint).toBe('leaves');
    // 400 leaves (a multiple of 16), 3 queued: a batch of 2 then a batch of 1, 2 transactions each
    expect(r.flushPlan).toEqual({ txs: 4, batches: ['2', '1'], perms: [13, 9, 13, 9] });
    expect(r.queue).toEqual({ head: '400', tail: '403' });
    expect(r.newestRow).toEqual({ slot: '99000', ageSlots: '1000', E: '750', W: '2250' });
    // the flush names the queue and the head tree writable, the payer as the signer
    const f = r.wouldSend[0].instructions[1];
    expect(f.accounts[0]).toMatchObject({ signer: true, writable: true });
    expect(f.accounts[3]).toEqual({ pubkey: QUEUE.toBase58(), signer: false, writable: true });
    expect(lines.some((l) => l.startsWith('crank: checkpoint (leaves)'))).toBe(true);
  });

  it('idle with a fresh row: nothing to send; idle past W - K: a keep-alive row', async () => {
    const fresh = await dryRun(dryArgs(), { conn: fakeConn(() => ({ ...base, slot: 99_500n })), log: () => {} });
    expect(fresh.wouldSend).toEqual([]);
    expect(fresh.checkpoint).toBeNull();
    expect(fresh.flushPlan).toBeNull();
    const old = await dryRun(dryArgs(), { conn: fakeConn(() => ({ ...base, slot: 99_000n + 1_200n })), log: () => {} });
    expect(old.wouldSend.map((w) => w.kind)).toEqual(['checkpoint']);
    expect(old.checkpoint).toBe('keep-alive');
  });

  it('as a standby it reports the primary alive and plans nothing; past the margin it acts', async () => {
    const m = { ...base, slot: 99_000n + 1_300n, tail: 401n, assigned: 401n };
    const alive = await dryRun(dryArgs({ standbySlots: 150n }), { conn: fakeConn(() => m), log: () => {} });
    expect(alive.standby).toBeNull();
    expect(alive.wouldSend).toEqual([]);
    const late = await dryRun(dryArgs({ standbySlots: 150n }), { conn: fakeConn(() => ({ ...m, slot: 99_000n + 1_351n })), log: () => {} });
    expect(late.standby).toBe('row');
    expect(late.wouldSend.map((w) => w.kind)).toEqual(['flush', 'checkpoint']);
  });

  it('names the payer it was given and prices the transactions it would send', async () => {
    const payer = Keypair.generate().publicKey;
    const r = await dryRun(dryArgs({ payer: payer.toBase58(), cuPrice: 2_000n }), { conn: fakeConn(() => ({ ...base, slot: 100_200n })), log: () => {} });
    expect(r.wouldSend.length).toBe(1);
    expect(r.wouldSend[0].feePayer).toBe(payer.toBase58());
    expect(r.payerFrom).toBe('payer');
    expect(r.wouldSend[0].instructions[0].program).toBe(ComputeBudgetProgram.programId.toBase58());
  });
});

describe('the live cranker', () => {
  const key = Keypair.generate();
  const run = async (args: CrankerArgs, models: PoolModel[]) => {
    const sent: string[] = []; const lines: string[] = [];
    let i = 0;
    // a landed flush drains the queue into the tree (the program's effect, enough for the crank's loop to end)
    let drained = false;
    const at = () => { const m = models[Math.min(i, models.length - 1)]; return drained ? { ...m, head: m.tail, leaves: m.assigned } : m; };
    await runCranker(args, {
      conn: fakeConn(at, sent, () => { if (at().tail > at().head) drained = true; }), log: (l) => lines.push(l), readKey: () => key,
      sleep: async () => { i++; }, stopped: () => i >= models.length,
    });
    return { sent, lines };
  };

  it('a standby sends nothing while the primary keeps up, and one line only, not one per tick', async () => {
    const a = { ...parseCrankerArgs(['--rpc', 'http://x', '--keypair', 'k', '--standby-slots', '150']).args! };
    const models = Array.from({ length: 6 }, (_, k) => ({ ...base, slot: 99_100n + 100n * BigInt(k) }));
    const { sent, lines } = await run(a, models);
    expect(sent).toEqual([]);
    expect(lines.filter((l) => l.includes('standby, the primary keeps up')).length).toBe(1);
    expect(lines.join('\n')).not.toMatch(/\[\d+(,\d+){20,}/);
  });

  it('a standby takes over when the newest row passes the margin (a keep-alive row)', async () => {
    const a = { ...parseCrankerArgs(['--rpc', 'http://x', '--keypair', 'k', '--standby-slots', '150']).args! };
    const { sent, lines } = await run(a, [{ ...base, slot: 99_000n + 1_400n }]);
    expect(sent.length).toBe(1);
    expect(lines.some((l) => l.includes('the primary is late (newest row 1400 slots old)'))).toBe(true);
    expect(lines.some((l) => l.includes('checkpoint keep-alive'))).toBe(true);
  });

  it('a standby takes over a queue whose head stays still for the margin', async () => {
    const a = { ...parseCrankerArgs(['--rpc', 'http://x', '--keypair', 'k', '--standby-slots', '150']).args! };
    const stuck = { ...base, slot: 99_100n, tail: 402n, assigned: 402n };
    const models = [stuck, { ...stuck, slot: 99_200n }, { ...stuck, slot: 99_250n }];
    const { sent, lines } = await run(a, models);
    // ticks 1 and 2: the head has been still for 0 and 100 slots; tick 3: 150, the standby flushes
    expect(lines.some((l) => l.includes('queue head still for 150 slots'))).toBe(true);
    expect(sent.length).toBeGreaterThan(0);
  });

  it('without standby it is the worker\'s crank: it flushes and writes the row the plan asks for', async () => {
    const a = { ...parseCrankerArgs(['--rpc', 'http://x', '--keypair', 'k', '--once']).args! };
    const { sent } = await run(a, [{ ...base, slot: 99_000n + 1_200n }]);
    expect(sent.length).toBe(1);
  });
});
