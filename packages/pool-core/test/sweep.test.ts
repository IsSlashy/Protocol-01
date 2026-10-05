/**
 * sweep_migrate on the client and relayer side (founder 2026-10-04 points 4 and 25; wp8-interface 12):
 * the instruction in the WP8 account order, the request our relayer takes, and its relayer path,
 * including the sweep after a front-run migration.
 */
import { describe, expect, it } from 'vitest';
import { Keypair, PublicKey, SystemProgram, SYSVAR_INSTRUCTIONS_PUBKEY, Transaction } from '@solana/web3.js';
import { disc, migrationPda, pdas, sweepPayout, SWEEP_PAYOUTS, vpSweepMigrate, ZK_SHIELDED } from '../src/chain/ix.js';
import { checkSweep, decodeSweep, encodeMigration, encodeSweep, SWEEP_BYTES, type MigrationRequest } from '../src/migrate.js';
import { ACK_BYTES, ACK_DELAY_MS, createRelayer, type RelayerPoolView } from '../src/relayer/index.js';
import { P, u64le } from '../src/felt.js';
import { createChainRunner } from '../src/relayer/runner.js';
import { NfModel } from '../src/chain/nft.js';
import { MemoryStore } from '../src/vault.js';
import type { BudgetConfig } from '../src/relayer/guards.js';
import { platformCsprng, randomBytes } from '../src/rng.js';

const signer = Keypair.generate().publicKey;
const pa = { era: 3n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 5 };
/** a canonical X: four u64 LE limbs below the Goldilocks prime */
const xOf = () => randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b));

describe('vp_sweep_migrate instruction', () => {
  it('10 accounts in the WP8 order: the current era\'s config, vault, pot, queue and trees, the PDA of (its own era, X)', () => {
    const x = xOf();
    const [cu, ix] = vpSweepMigrate(signer, pa, 1n, x);
    expect(cu.programId.toBase58()).toBe('ComputeBudget111111111111111111111111111111');
    expect(ix.programId.equals(ZK_SHIELDED)).toBe(true);
    const want: [PublicKey, boolean, boolean][] = [
      [signer, true, true], [pdas.config(3n), false, true], [pdas.vault(3n), false, true], [pdas.pot(3n), false, true], [pa.queue, false, true],
      [pdas.tree(3n, 5), false, true], [pdas.tree(3n, 6), false, true], [migrationPda(1n, x), false, true],
      [SYSVAR_INSTRUCTIONS_PUBKEY, false, false], [SystemProgram.programId, false, false],
    ];
    expect(ix.keys.length).toBe(want.length);
    want.forEach(([pk, sg, wr], i) => {
      expect(ix.keys[i].pubkey.equals(pk), `account ${i}`).toBe(true);
      expect([ix.keys[i].isSigner, ix.keys[i].isWritable], `account ${i}`).toEqual([sg, wr]);
    });
    const data = new Uint8Array(ix.data);
    expect(data.length).toBe(8 + 8 + 32);
    expect(Buffer.from(data.subarray(0, 8)).equals(Buffer.from(disc('vp_sweep_migrate')))).toBe(true);
    expect(Buffer.from(data.subarray(8, 16)).equals(Buffer.from(u64le(1n)))).toBe(true);
    expect(Buffer.from(data.subarray(16)).equals(Buffer.from(x))).toBe(true);
    const wire = new Transaction({ feePayer: signer, blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 0 }).add(cu, ix)
      .serialize({ requireAllSignatures: false, verifySignatures: false }).length;
    expect(wire).toBeLessThanOrEqual(1_232);
    console.log(`WIRE vp_sweep_migrate: ${wire} B legacy`);
  });

  it('refuses a PDA era above the current era, and an X that is not 32 bytes', () => {
    expect(() => vpSweepMigrate(signer, pa, 4n, xOf())).toThrow(/era/);
    expect(() => vpSweepMigrate(signer, pa, 3n, new Uint8Array(31))).toThrow(/X/);
  });

  it('the payout set: the largest of 9.95, 0.995 and 0.0995 SOL held, else none', () => {
    expect(SWEEP_PAYOUTS).toEqual([9_950_000_000n, 995_000_000n, 99_500_000n]);
    expect(sweepPayout(20_000_000_000n)).toBe(9_950_000_000n);
    expect(sweepPayout(9_950_000_000n)).toBe(9_950_000_000n);
    expect(sweepPayout(9_949_999_999n)).toBe(995_000_000n);
    expect(sweepPayout(995_000_000n)).toBe(995_000_000n);
    expect(sweepPayout(994_999_999n)).toBe(99_500_000n);
    expect(sweepPayout(99_500_000n)).toBe(99_500_000n);
    expect(sweepPayout(99_499_999n)).toBeNull();
    expect(sweepPayout(0n)).toBeNull();
  });
});

describe('sweep request', () => {
  it('a fixed 40-byte body (era, X) that decodes losslessly and refuses any other size', () => {
    const x = xOf();
    const b = encodeSweep({ era: 7n, x });
    expect(b.length).toBe(SWEEP_BYTES);
    expect(SWEEP_BYTES).toBe(40);
    const d = decodeSweep(b);
    expect(d.era).toBe(7n);
    expect(Buffer.from(d.x).equals(Buffer.from(x))).toBe(true);
    expect(() => decodeSweep(new Uint8Array(39))).toThrow();
    expect(() => decodeSweep(new Uint8Array(41))).toThrow();
  });

  it('the relayer checks: era at most the current one, canonical X limbs, at least one payout held', () => {
    const x = xOf();
    expect(checkSweep({ era: 3n, x }, 3n, 995_000_000n)).toEqual([]);
    expect(checkSweep({ era: 1n, x }, 3n, 99_500_000n)).toEqual([]);
    expect(checkSweep({ era: 4n, x }, 3n, 995_000_000n)).toEqual(['era']);
    expect(checkSweep({ era: 3n, x }, 3n, 99_499_999n)).toEqual(['low']);
    const bad = x.slice(); bad.set(u64le(P), 8);
    expect(checkSweep({ era: 3n, x: bad }, 3n, 995_000_000n)).toEqual(['x']);
  });
});

function view(era = 3n): RelayerPoolView {
  return {
    era, nullifiers: new Set(), epoch: { payouts: 0n, fees: 0n, L_out: 100_000_000_000n, L_fee: 1_000_000_000n },
    inFlight: [], queueFree: 64, currentTreeRoom: 1_000, nextTreeOpen: false, canOpenNextTree: true,
    slot: 1_100n, stageSlots: 10n, marginSlots: 20n, pool: new Uint8Array(32).fill(7),
  };
}
const settle = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0)); };

function harness(o: { held?: Map<string, bigint>; migrationFails?: boolean; serve?: boolean; budget?: BudgetConfig } = {}) {
  const held = o.held ?? new Map<string, bigint>();
  const sweeps: { era: bigint; x: string; pda: string }[] = [];
  const reads: string[] = [];
  const migrations: MigrationRequest[] = [];
  const logs: string[] = [];
  const waits: number[] = [];
  const serve = o.serve ?? true;
  const relayer = createRelayer({
    endpoints: ['https://a.example'],
    transport: {
      runFlow: async () => 'sig',
      runMigration: async (m) => { migrations.push(m); if (o.migrationFails) throw new Error('custom program error: 0x0 (nullifier record in use)'); return 'mig'; },
      ...(serve ? {
        heldAt: async (pda: PublicKey) => { reads.push(pda.toBase58()); return held.get(pda.toBase58()) ?? 0n; },
        runSweep: async (era: bigint, x: Uint8Array) => { await new Promise((r) => setTimeout(r, 5)); sweeps.push({ era, x: Buffer.from(x).toString('hex'), pda: migrationPda(era, x).toBase58() }); return 'swp'; },
      } : {}),
    },
    view: async () => view(), verifyProof: () => true, rng: platformCsprng, epochSlots: 750n, store: new MemoryStore(),
    now: () => 0, sleep: async (ms) => { waits.push(ms); }, rateWindowMs: 60_000, ratePerWindow: 50, log: (l) => logs.push(l),
    relayerKey: Keypair.generate().publicKey, budget: o.budget,
  });
  return { relayer, held, sweeps, reads, migrations, logs, waits };
}

describe('relayer: sweep_migrate path', () => {
  it('sweeps a migration PDA holding a v1 payout, with the same fixed answer after the same delay as every request', async () => {
    const x = xOf();
    const H = harness();
    H.held.set(migrationPda(2n, x).toBase58(), 995_000_000n);
    const a = await H.relayer.sweep('203.0.113.7', encodeSweep({ era: 2n, x }));
    expect(a.length).toBe(ACK_BYTES);
    expect(H.waits).toEqual([ACK_DELAY_MS]);
    await new Promise((r) => setTimeout(r, 30)); await settle();
    expect(H.sweeps).toEqual([{ era: 2n, x: Buffer.from(x).toString('hex'), pda: migrationPda(2n, x).toBase58() }]);
    expect(H.logs.join('\n')).not.toContain('203.0.113.7');
  });

  it('refuses before any transaction: an era above the current one (no balance read), less than one payout held, a bad body', async () => {
    const x = xOf();
    const H = harness();
    H.held.set(migrationPda(3n, x).toBase58(), 99_499_999n);
    await H.relayer.sweep('ip', encodeSweep({ era: 4n, x }));
    await H.relayer.sweep('ip', encodeSweep({ era: 3n, x }));
    await H.relayer.sweep('ip', new Uint8Array(12));
    await settle();
    expect(H.sweeps).toEqual([]);
    expect(H.reads).toEqual([migrationPda(3n, x).toBase58()]);
    expect(H.logs.filter((l) => l.startsWith('refused')).length).toBe(3);
  });

  it('one sweep in flight per migration PDA', async () => {
    const x = xOf();
    const H = harness();
    H.held.set(migrationPda(3n, x).toBase58(), 1_990_000_000n);
    await Promise.all([H.relayer.sweep('ip', encodeSweep({ era: 3n, x })), H.relayer.sweep('ip', encodeSweep({ era: 3n, x }))]);
    await new Promise((r) => setTimeout(r, 30)); await settle();
    expect(H.sweeps.length).toBe(1);
  });

  it('a relayer without the sweep transport refuses and sends nothing', async () => {
    const H = harness({ serve: false });
    await H.relayer.sweep('ip', encodeSweep({ era: 3n, x: xOf() }));
    await settle();
    expect(H.sweeps).toEqual([]);
    expect(H.logs.some((l) => /refused: sweep/.test(l))).toBe(true);
  });

  it('a migration whose vp_migrate_v1 fails after a front-run (the v1 proof landed by the ordinary unshield) is swept into X', async () => {
    const x = xOf();
    const H = harness({ migrationFails: true });
    H.held.set(migrationPda(3n, x).toBase58(), 995_000_000n);
    const m = migration(3n, x);
    await H.relayer.migrate('ip', encodeMigration(m));
    await new Promise((r) => setTimeout(r, 30)); await settle();
    expect(H.migrations.length).toBe(1);
    expect(H.sweeps).toEqual([{ era: 3n, x: Buffer.from(x).toString('hex'), pda: migrationPda(3n, x).toBase58() }]);
  });

  it('a migration that lands is not followed by a sweep, and an empty PDA after a failure sends nothing', async () => {
    const x1 = xOf(); const x2 = xOf();
    const ok = harness();
    ok.held.set(migrationPda(3n, x1).toBase58(), 995_000_000n);
    await ok.relayer.migrate('ip', encodeMigration(migration(3n, x1)));
    const bad = harness({ migrationFails: true });
    await bad.relayer.migrate('ip', encodeMigration(migration(3n, x2)));
    await new Promise((r) => setTimeout(r, 30)); await settle();
    expect(ok.migrations.length).toBe(1);
    expect(ok.sweeps).toEqual([]);
    expect(bad.migrations.length).toBe(1);
    expect(bad.sweeps).toEqual([]);
  });
});

function migration(era: bigint, x: Uint8Array): MigrationRequest {
  return {
    pool: { denomination: 1_000_000_000n, pool: Keypair.generate().publicKey, tree: Keypair.generate().publicKey },
    c7Buffer: Keypair.generate().publicKey, uploads: [],
    args: { nullifier: randomBytes(platformCsprng, 32), merkleRoot: randomBytes(platformCsprng, 32), subtreeRoot: 1n, siblings: [1n], directions: [0], era, x },
  };
}

describe('chain runner: runSweep', () => {
  it('signs vp_sweep_migrate for the PDA of the requested era (not the current one) into the accounts of the current era', async () => {
    const sent: { ixs: import('@solana/web3.js').TransactionInstruction[]; bytes: number }[] = [];
    const key = Keypair.generate();
    const runner = createChainRunner({
      rpcs: [{ name: 'a', latestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1 }), sendRaw: async () => 'sig', confirmed: async () => {} }],
      signer: key, bufferRentLamports: 1, digest: () => new Uint8Array(32), rowOf: async () => 0n, nfModel: async () => new NfModel(),
      pa: async () => pa, onSend: (_n, ixs, bytes) => sent.push({ ixs, bytes }),
    });
    const x = xOf();
    expect(await runner.runSweep!(1n, x)).toBe('sig');
    expect(sent.length).toBe(1);
    const ix = sent[0].ixs[1];
    expect(ix.keys[0].pubkey.equals(key.publicKey) && ix.keys[0].isSigner).toBe(true);
    expect(ix.keys[1].pubkey.equals(pdas.config(3n))).toBe(true);
    expect(ix.keys[7].pubkey.equals(migrationPda(1n, x))).toBe(true);
    expect(Buffer.from(new Uint8Array(ix.data).subarray(8, 16)).equals(Buffer.from(u64le(1n)))).toBe(true);
    expect(sent[0].bytes).toBeLessThanOrEqual(1_232);
  });
});

describe('the lifetime loss bound covers migrations and sweeps too (verify:wp10b: the 16 SOL bound)', () => {
  const SOL = 1_000_000_000n;
  const budget = (chainWorth: () => Promise<bigint>): BudgetConfig => ({
    balance: async () => 16n * SOL, lockedRent: () => 0n, chainWorth, perFlowLamports: 1_241_035_040n, floorLamports: 0n, stopLossWorthLamports: 15n * SOL,
  });
  it('under the stop-loss read from the chain, a migration and a sweep send nothing', async () => {
    const x = xOf();
    const H = harness({ migrationFails: true, budget: budget(async () => 15n * SOL) });
    H.held.set(migrationPda(3n, x).toBase58(), 995_000_000n);
    await H.relayer.migrate('ip', encodeMigration(migration(3n, x)));
    await H.relayer.sweep('ip', encodeSweep({ era: 3n, x }));
    await new Promise((r) => setTimeout(r, 30)); await settle();
    expect(H.migrations.length).toBe(0);
    expect(H.sweeps).toEqual([]);
    expect(H.logs.filter((l) => l === 'shed: budget (stop-loss)').length).toBe(2);
  });
  it('a chain worth that cannot be read stops them (fail closed)', async () => {
    const x = xOf();
    const H = harness({ budget: budget(async () => { throw new Error('503'); }) });
    H.held.set(migrationPda(3n, x).toBase58(), 995_000_000n);
    await H.relayer.migrate('ip', encodeMigration(migration(3n, x)));
    await H.relayer.sweep('ip', encodeSweep({ era: 3n, x }));
    await new Promise((r) => setTimeout(r, 30)); await settle();
    expect(H.migrations.length).toBe(0);
    expect(H.sweeps).toEqual([]);
  });
  it('above the stop-loss they run', async () => {
    const x = xOf();
    const H = harness({ budget: budget(async () => 16n * SOL) });
    H.held.set(migrationPda(3n, x).toBase58(), 995_000_000n);
    await H.relayer.migrate('ip', encodeMigration(migration(3n, x)));
    await H.relayer.sweep('ip', encodeSweep({ era: 3n, x }));
    await new Promise((r) => setTimeout(r, 30)); await settle();
    expect(H.migrations.length).toBe(1);
    expect(H.sweeps.length).toBe(1);
  });
});
