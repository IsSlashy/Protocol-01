/**
 * The VJS builder: retry rules R1 to R3 (M21, M13), retry hygiene (M18), backups
 * before the handoff (M19), no loss-making amount (M20 wallet side).
 */
import { describe, expect, it } from 'vitest';
import { buildAttempt, computeExt, encodeStatement, planVjs, writeHandoff, PlanError, type VjsPlan, residualR4 } from '../src/vjs.js';
import { noteNullifier } from '../src/notes.js';
import { PROFILE_V61 } from '../src/constants.js';
import { BackupWriteError, MemoryMedium, Vault, restoreEntries } from '../src/vault.js';
import { DEFAULT_POOL_PARAMS as P } from '../src/constants.js';
import { toHex } from '../src/felt.js';
import { platformCsprng } from '../src/rng.js';
import { builder, h, makeRequest, makeTree, makeWallet, rootCtx, w, windows, tick } from './fixture.js';

const SOL = 1_000_000_000n;

function exitPlan(notes: ReturnType<typeof makeTree>['notes'], amount = 100_000_000n, id = 'p1'): VjsPlan {
  return planVjs(notes, { kind: 'exit', recipient: new Uint8Array(32).fill(3), amount }, P, id);
}

describe('R1 and R3: the dummy input of a slot-1 note', () => {
  it('a retry after a sent-and-failed attempt repeats nf_1 and nf_2 (M21)', async () => {
    const wal = makeWallet();
    const { tree, notes } = makeTree(wal, [SOL]);
    const ctx = builder(wal);
    const plan = exitPlan(notes);
    expect(plan.inputs[1]).toBeNull();
    const a1 = await buildAttempt(ctx, plan, rootCtx(tree));
    await writeHandoff(ctx, plan, a1);
    const a2 = await buildAttempt(ctx, plan, rootCtx(tree));
    expect(toHex(a2.statement.nf1)).toBe(toHex(a1.statement.nf1));
    expect(toHex(a2.statement.nf2)).toBe(toHex(a1.statement.nf2));
    // a different VJS spending the same slot-1 note keeps the same dummy (R1)
    const other = exitPlan(notes, 200_000_000n, 'p2');
    const a3 = await buildAttempt(ctx, other, rootCtx(tree));
    expect(toHex(a3.statement.nf2)).toBe(toHex(a1.statement.nf2));
  });

  it('positive control: a builder that redraws the dummy per attempt changes nf_2 (red)', async () => {
    const wal = makeWallet();
    const { tree, notes } = makeTree(wal, [SOL]);
    const ctx = builder(wal, { faults: { redrawDummyEachAttempt: true } });
    const plan = exitPlan(notes);
    const a1 = await buildAttempt(ctx, plan, rootCtx(tree));
    await writeHandoff(ctx, plan, a1);
    const a2 = await buildAttempt(ctx, plan, rootCtx(tree));
    expect(toHex(a2.statement.nf2)).not.toBe(toHex(a1.statement.nf2));
  });

  it('R3: a restart between attempts keeps the dummy and the counter (vault reloaded from its store)', async () => {
    const wal = makeWallet('recoverable');
    const { tree, notes } = makeTree(wal, [SOL]);
    const plan = exitPlan(notes);
    const a1 = await buildAttempt(builder(wal), plan, rootCtx(tree));
    await writeHandoff(builder(wal), plan, a1);
    // the device dies; a new vault over the same store
    const v2 = new Vault(wal.store, [wal.medium], wal.keys.bk, platformCsprng, 'recoverable');
    await v2.load();
    const a2 = await buildAttempt(builder({ ...wal, vault: v2 }), plan, rootCtx(tree));
    expect(toHex(a2.statement.nf2)).toBe(toHex(a1.statement.nf2));
    expect(a2.i).toBe(a1.i + 1);
  });

  it('the dummy is written to the vault before the first handoff, not after', async () => {
    const wal = makeWallet();
    const { tree, notes } = makeTree(wal, [SOL]);
    const ctx = builder(wal);
    const plan = exitPlan(notes);
    const a1 = await buildAttempt(ctx, plan, rootCtx(tree));
    expect(wal.vault.get(`slot1:${notes[0].id}`)).toBeUndefined();
    await writeHandoff(ctx, plan, a1);
    const s = JSON.parse(wal.vault.get(`slot1:${notes[0].id}`)!.data.state);
    expect(s.dummy).not.toBeNull();
    expect(s.attempts).toBe(1);
  });
});

describe('R2: per-note attempt counter in recoverable mode (M13, M21)', () => {
  it('a failed attempt then a new VJS on a fresh request: no shared 16-byte window, no repeated change cm', async () => {
    const wal = makeWallet('recoverable');
    const { tree, notes } = makeTree(wal, [SOL]);
    const ctx = builder(wal);
    const r1 = makeRequest(100_000_000n);
    const p1 = planVjs(notes, { kind: 'request', request: r1.code, requestId: 'q1', amount: 100_000_000n }, P, 'v1');
    const a1 = await buildAttempt(ctx, p1, rootCtx(tree));
    await writeHandoff(ctx, p1, a1);
    const r2 = makeRequest(100_000_000n);
    const p2 = planVjs(notes, { kind: 'request', request: r2.code, requestId: 'q2', amount: 100_000_000n }, P, 'v2');
    const a2 = await buildAttempt(ctx, p2, rootCtx(tree));
    expect(a2.i).toBe(1);
    expect(toHex(a2.statement.cm2)).not.toBe(toHex(a1.statement.cm2));
    for (const j of [0, 1]) {
      const w1 = windows(a1.records[j]);
      for (const x of windows(a2.records[j])) expect(w1.has(x)).toBe(false);
    }
  });

  it('positive control: a builder that restarts i per VJS repeats the change commitment (red)', async () => {
    const wal = makeWallet('recoverable');
    const { tree, notes } = makeTree(wal, [SOL]);
    const ctx = builder(wal, { faults: { restartCounterPerVjs: true } });
    const plan = exitPlan(notes);
    const a1 = await buildAttempt(ctx, plan, rootCtx(tree));
    await writeHandoff(ctx, plan, a1);
    const a2 = await buildAttempt(ctx, plan, rootCtx(tree));
    expect(toHex(a2.statement.cm2)).toBe(toHex(a1.statement.cm2));
  });

  it('a 256th attempt on one note is refused', async () => {
    const wal = makeWallet('recoverable');
    const { tree, notes } = makeTree(wal, [SOL]);
    const ctx = builder(wal);
    const plan = exitPlan(notes);
    const a1 = await buildAttempt(ctx, plan, rootCtx(tree));
    await writeHandoff(ctx, plan, a1);
    const key = `slot1:${notes[0].id}`;
    const s = JSON.parse(wal.vault.get(key)!.data.state);
    await wal.vault.update(key, { data: { state: JSON.stringify({ ...s, attempts: 256 }) } });
    await expect(buildAttempt(ctx, plan, rootCtx(tree))).rejects.toThrow(PlanError);
  });
});

describe('M18 retry hygiene', () => {
  it('everlasting: each attempt draws fresh records and fresh owned output secrets', async () => {
    const wal = makeWallet();
    const { tree, notes } = makeTree(wal, [SOL]);
    const ctx = builder(wal);
    const plan = exitPlan(notes);
    const a1 = await buildAttempt(ctx, plan, rootCtx(tree));
    await writeHandoff(ctx, plan, a1);
    const a2 = await buildAttempt(ctx, plan, rootCtx(tree));
    expect(toHex(a2.statement.cm1)).not.toBe(toHex(a1.statement.cm1));
    expect(toHex(a2.statement.cm2)).not.toBe(toHex(a1.statement.cm2));
    expect(toHex(a2.statement.ext)).not.toBe(toHex(a1.statement.ext));
    for (const j of [0, 1]) {
      const w1 = windows(a1.records[j]);
      let shared = 0;
      for (const x of windows(a2.records[j])) if (w1.has(x)) shared++;
      expect(shared).toBe(0);
    }
  });

  it('a fresh request is asked after three attempts on one request', async () => {
    const wal = makeWallet();
    const { tree, notes } = makeTree(wal, [SOL]);
    const ctx = builder(wal);
    const r = makeRequest(100_000_000n);
    const plan = planVjs(notes, { kind: 'request', request: r.code, requestId: 'q', amount: 100_000_000n }, P, 'v');
    for (let n = 0; n < 3; n++) {
      const a = await buildAttempt(ctx, plan, rootCtx(tree));
      expect(a.k).toBe(n);
      await writeHandoff(ctx, plan, a);
    }
    await expect(buildAttempt(ctx, plan, rootCtx(tree))).rejects.toThrow(/fresh request/);
  });

  it('the payee output keeps the request secrets; the payer never builds two foreign outputs', async () => {
    const wal = makeWallet();
    const { tree, notes } = makeTree(wal, [SOL]);
    const ctx = builder(wal);
    const r = makeRequest(100_000_000n);
    const plan = planVjs(notes, { kind: 'request', request: r.code, requestId: 'q', amount: 100_000_000n }, P, 'v');
    const a = await buildAttempt(ctx, plan, rootCtx(tree));
    expect(a.owned.map((o) => o.j)).toEqual([1]);
  });

  it('R4: the residual of a sent-and-failed attempt is a stated sentence', () => {
    expect(residualR4).toMatch(/first one/);
  });
});

describe('M19 backups before the handoff', () => {
  it('a failed local write stops the handoff and leaves no pending entry', async () => {
    const wal = makeWallet();
    const { tree, notes } = makeTree(wal, [SOL]);
    const ctx = builder(wal);
    const plan = exitPlan(notes);
    const a = await buildAttempt(ctx, plan, rootCtx(tree));
    wal.medium.fail = true;
    await expect(writeHandoff(ctx, plan, a)).rejects.toThrow(BackupWriteError);
    expect(wal.vault.all().length).toBe(0);
    expect(wal.vault.get(`slot1:${notes[0].id}`)).toBeUndefined();
  });

  it('everlasting mode with no local medium refuses the handoff', async () => {
    const wal = makeWallet();
    const vault = new Vault(wal.store, [new MemoryMedium('cloud', 'online')], wal.keys.bk, platformCsprng, 'everlasting');
    const { tree, notes } = makeTree(wal, [SOL]);
    const ctx = builder({ ...wal, vault });
    const plan = exitPlan(notes);
    const a = await buildAttempt(ctx, plan, rootCtx(tree));
    await expect(writeHandoff(ctx, plan, a)).rejects.toThrow(BackupWriteError);
  });

  it('(i) kill after the handoff, restore from bk and the latest local backup: the change note is found', async () => {
    const wal = makeWallet();
    const { tree, notes } = makeTree(wal, [SOL]);
    const ctx = builder(wal);
    const plan = exitPlan(notes);
    const a = await buildAttempt(ctx, plan, rootCtx(tree));
    await writeHandoff(ctx, plan, a);
    const restored = restoreEntries(wal.keys.bk, (await wal.medium.read())!);
    const change = restored.find((e) => e.type === 'note' && e.data.cm === toHex(a.statement.cm2));
    expect(change).toBeDefined();
    expect(change!.status).toBe('pending');
    expect(BigInt(change!.data.v)).toBe(plan.change);
  });

  it('pending entries are cleared only after t_hi', async () => {
    const wal = makeWallet();
    const { tree, notes } = makeTree(wal, [SOL]);
    const ctx = builder(wal);
    const plan = exitPlan(notes);
    const a = await buildAttempt(ctx, plan, rootCtx(tree));
    await writeHandoff(ctx, plan, a);
    const tHi = Number(a.statement.tHi);
    expect(await wal.vault.clearExpired(tHi, 0)).toEqual([]);
    const gone = await wal.vault.clearExpired(tHi + 1, 0);
    expect(gone.length).toBeGreaterThan(0);
    // the slot-1 state is never cleared by expiry
    expect(wal.vault.get(`slot1:${notes[0].id}`)).toBeDefined();
  });
});

describe('M20 wallet side: no loss-making amount', () => {
  it('an exit off the 0.0001 SOL grid or below V_exit is refused', () => {
    const wal = makeWallet();
    const { notes } = makeTree(wal, [SOL]);
    expect(() => exitPlan(notes, 100_000_001n)).toThrow(PlanError);
    expect(() => exitPlan(notes, P.V_exit - 100_000n)).toThrow(PlanError);
    expect(() => exitPlan(notes, P.V_exit)).not.toThrow();
  });

  it('a created note below V_min is refused; change below V_min is abandoned through delta', () => {
    const wal = makeWallet();
    const { notes } = makeTree(wal, [10_000_000n]);
    const r = makeRequest(0n);
    expect(() => planVjs(notes, { kind: 'request', request: r.code, requestId: 'q', amount: P.V_min - 1n }, P, 'x')).toThrow(PlanError);
    // 0.01 SOL - F - 0.007 SOL = 2,350,000 >= V_min: clean change
    const ok = planVjs(notes, { kind: 'request', request: r.code, requestId: 'q', amount: 7_000_000n }, P, 'x');
    expect(ok.change).toBe(10_000_000n - P.F - 7_000_000n);
    // 0.01 SOL - F - 0.008 SOL = 1,350,000 < V_min: abandoned
    const ab = planVjs(notes, { kind: 'request', request: r.code, requestId: 'q', amount: 8_000_000n }, P, 'x');
    expect(ab.change).toBe(0n);
    expect(ab.delta).toBe(1_350_000n);
  });

  it('two inputs always come from one tree', () => {
    const wal = makeWallet();
    const { notes } = makeTree(wal, [5_000_000n, 5_000_000n]);
    notes[1].g = 1n;
    const r = makeRequest(0n);
    expect(() => planVjs(notes, { kind: 'request', request: r.code, requestId: 'q', amount: 8_000_000n }, P, 'x')).toThrow(/one tree/);
  });
});

describe('bindings with era and tree index other than 0 (X17, X20, X21, X22)', () => {
  it('ext equals the WP8 program host function ext_limbs (reference vectors, era and g bound)', () => {
    const config = new Uint8Array(32).fill(7);
    const recipient = Uint8Array.from({ length: 32 }, (_, i) => (i * 13 + 5) & 0xff);
    const rec1 = Uint8Array.from({ length: 1_344 }, (_, i) => (i * 7) % 251);
    const rec2 = Uint8Array.from({ length: 1_344 }, (_, i) => (i * 11) % 241);
    // logs v2f-wp9core/r3/05-extref.log: zk_shielded::value_pool::ix::ext_limbs run on these inputs
    const ref: [bigint, bigint, bigint[]][] = [
      [0n, 0n, [8892065822873506995n, 3301715199916159745n, 2564967897796740852n, 3806062663242818185n]],
      [3n, 2n, [4859010837761764981n, 6789482908664968055n, 7018578739863735485n, 6883320366486722851n]],
      [7n, 1n, [2366524288105155947n, 6147384927429853979n, 7631604347074119613n, 6437191449061252619n]],
    ];
    for (const [era, g, limbs] of ref) {
      const ext = computeExt(config, recipient, rec1, rec2, era, g);
      const got = [0, 1, 2, 3].map((i) => new DataView(ext.buffer, ext.byteOffset).getBigUint64(8 * i, true));
      expect(got, `era ${era} g ${g}`).toEqual(limbs);
    }
  });

  it('a VJS in era 3, tree 2 proves and verifies; its nullifier binds the era and the tree (real proof)', async () => {
    const wal = makeWallet();
    const at = { g: 2n, era: 3n };
    const { tree, notes } = makeTree(wal, [SOL], 3, at);
    const ctx = builder(wal);
    const a = await buildAttempt(ctx, exitPlan(notes), rootCtx(tree, at));
    expect(a.statement.era).toBe(3n);
    expect(a.statement.g).toBe(2n);
    const n = notes[0];
    const nf = (g: bigint, era: bigint) => toHex(h.nullifier(wal.nk, n.beta, n.rho, n.psi, BigInt(n.idx!), g, era));
    expect(toHex(a.statement.nf1)).toBe(nf(2n, 3n));
    expect(toHex(noteNullifier(h, wal.nk, n))).toBe(nf(2n, 3n));
    expect(new Set([nf(2n, 3n), nf(2n, 0n), nf(0n, 3n)]).size).toBe(3);
    const pub = encodeStatement(a.statement);
    await tick();
    const proof = w.vjs_prove(a.witness, pub, ctx.deployment, ctx.submitter, PROFILE_V61);
    expect(w.vjs_verify(proof, pub, ctx.deployment, ctx.submitter, PROFILE_V61)).toBe(true);
    expect(toHex(a.statement.ext)).toBe(toHex(computeExt(ctx.pool, a.recipient, a.records[0], a.records[1], 3n, 2n)));
  }, 300_000);

  it('the builder refuses an input from another tree or another era than the one the VJS names', async () => {
    const wal = makeWallet();
    const { tree, notes } = makeTree(wal, [SOL]);
    const ctx = builder(wal);
    await expect(buildAttempt(ctx, exitPlan(notes), rootCtx(tree, { g: 1n }))).rejects.toMatchObject({ code: 'tree' });
    await expect(buildAttempt(ctx, exitPlan(notes, 100_000_000n, 'p-era'), rootCtx(tree, { era: 1n }))).rejects.toMatchObject({ code: 'tree' });
  });

  it('a request above C_note is refused by the planner', () => {
    const wal = makeWallet();
    const { notes } = makeTree(wal, [10n * SOL, 10n * SOL]);
    const { code } = makeRequest(P.C_note + 1n);
    expect(() => planVjs(notes, { kind: 'request', request: code, requestId: 'r', amount: P.C_note + 1n }, P, 'x')).toThrow(/C_note/);
    expect(planVjs(notes, { kind: 'request', request: makeRequest(P.C_note).code, requestId: 'r2', amount: P.C_note }, P, 'y').payeeNote).toBe(P.C_note);
  });
});
