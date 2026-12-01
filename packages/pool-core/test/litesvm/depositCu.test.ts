/**
 * run2 lane relayer, D9 (founder 2026-11-04, re-derived 2026-11-09): the compute of every deposit shape on the real
 * programs, against the base chain/cuLimits.ts states (DEPOSIT_KIND), from which DEPOSIT_CU (chain/ix.ts) follows by
 * the rule of fix 8 (cuLimitFor). One limit for every deposit: it is part of every deposit's look.
 *
 * The shapes: a deposit [limit, price, vp_deposit] (chain/ix.ts vpDeposit), and a one-time deposit that sends an
 * over-funding back in the same transaction [limit, price, vp_deposit, transfer] (chain/oneTimeSigner.ts), each with
 * the era's deposit fee at 0, 100 (devnet, reports/ops-2.md 2.1) and 500 bps (DEPOSIT_FEE_BPS_MAX): a fee above 0 is a
 * third system CPI, to the treasury. Every door, random notes, era 0 and tree 0. Then deposits that roll tree g over
 * to tree g + 1, for P01_CU_ROLL trees in a row (default 8), and deposits in each new tree: the deposits of the first
 * new tree whose PDA needs another number of failed tries than tree 0's measure the per-try cost the rule adds, on
 * the real programs; each rollover searches three PDAs (config, tree g, tree g + 1) and is the costliest deposit. The
 * failed tries of each search come from its bump (255 less the bump), as the program searches it, on the program id
 * under test (config, tree 0 and tree 1 of era 0: 0, 0 and 3 on GbVM5; 5, 0 and 1 on 5oHDaf).
 * P01_CU_N (default 40) deposits per shape and fee; P01_CU_MEASURE=1 sends every deposit with the 1,400,000 cap as
 * its limit (a limit below the compute would fail the deposit rather than measure it: the rollover ran out at
 * 310,000, logs/run2/relayer/m03), prints the maxima and checks nothing against the base (the re-measurement after a
 * program change). Otherwise every deposit goes with DEPOSIT_CU, as wallets send it, and must land within the base.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, type TransactionInstruction } from '@solana/web3.js';
import { DEPOSIT_CU, pdas, TREASURY_AUTHORITY, vpDeposit, ZK_SHIELDED } from '../../src/chain/ix.js';
import { createOwned, NFT_BYTES, vpOpenTree } from '../../src/chain/admin.js';
import { cuLimitFor, DEPOSIT_KIND, PDA_TRY_CU } from '../../src/chain/cuLimits.js';
import { DOORS } from '../../src/constants.js';
import { readU64le } from '../../src/felt.js';
import { readPoolAccounts } from '../../src/relayer/chainView.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { ERA, startWorld, type World } from './world.js';

const N = Number(process.env.P01_CU_N ?? 40);
const ROLL = Number(process.env.P01_CU_ROLL ?? 8);
/** review 2026-11-09: rollovers WITH the transfer back, queue empty, per fee (32 for the measurement, 4 in the gates) */
const ROLLB = Number(process.env.P01_CU_ROLLB ?? 4);
const MEASURE = process.env.P01_CU_MEASURE === '1';
const log = (s: string) => console.log(`[depositCu] ${s}`);
/** the limit the deposits go with: DEPOSIT_CU, or the transaction cap in measure mode */
const LIMIT = MEASURE ? 1_400_000 : DEPOSIT_CU;
const asSent = (ixs: TransactionInstruction[]) => (MEASURE ? [ComputeBudgetProgram.setComputeUnitLimit({ units: LIMIT }), ...ixs.slice(1)] : ixs);
/** the tree state's assigned positions (value_pool/mod.rs T_ASSIGNED) and a tree's positions (TREE_POSITIONS) */
const T_ASSIGNED = 56;
const TREE_POSITIONS = 1n << 22n;
/** the failed bump tries of one find_program_address on the pool program (value_pool/ix.rs pda): 255 less the bump */
const triesOf = (seeds: Uint8Array[]) => 255 - PublicKey.findProgramAddressSync(seeds, ZK_SHIELDED)[1];
const le = (n: bigint, w: number) => { const b = new Uint8Array(w); new DataView(b.buffer).setBigUint64(0, n, true); return b; };
const u32 = (n: number) => le(BigInt(n), 8).subarray(0, 4);
const triesConfig = triesOf([new TextEncoder().encode('p01v2-config'), le(ERA, 8)]);
const triesTree = (g: number) => triesOf([new TextEncoder().encode('p01v2-tree'), le(ERA, 8), u32(g)]);

interface Row { fee: bigint; shape: string; tree: number; cu: number; tries: number }
const rows: Row[] = [];
const worlds: World[] = [];
afterAll(async () => {
  for (const w of worlds) { w.svc.stop(); await w.close(); }
  const by = new Map<string, number[]>();
  for (const r of rows) { const k = `${r.shape} fee ${r.fee} bps tree ${r.tree}`; by.set(k, [...(by.get(k) ?? []), r.cu - PDA_TRY_CU * r.tries]); }
  for (const [k, xs] of by) log(`${k}: n ${xs.length}, compute without failed tries ${Math.min(...xs)} to ${Math.max(...xs)}`);
  const top = Math.max(...rows.map((r) => r.cu - PDA_TRY_CU * r.tries));
  log(`largest without failed tries ${top}; stated base ${DEPOSIT_KIND.base}, tries covered ${DEPOSIT_KIND.tries}, limit ${cuLimitFor(DEPOSIT_KIND)}, DEPOSIT_CU ${DEPOSIT_CU}`);
});

const note = () => randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b));
const limbs = (x: Uint8Array) => [0, 1, 2, 3].map((i) => readU64le(x, 8 * i));
/** a random door among the first `n` (the rollover worlds stay below the era's TVL cap of 1,000 SOL with doors up to 1 SOL) */
const door = (n = DOORS.length) => DOORS[randomBytes(platformCsprng, 1)[0] % n];
const SMALL = DOORS.findIndex((d) => d > 1_000_000_000n);

async function world(fee: bigint): Promise<World> {
  const W = await startWorld({ operatorBuffers: 0, depositFeeBps: fee });
  worlds.push(W);
  // the treasury exists on devnet; here it must hold its rent before a fee below the rent minimum can reach it
  await W.bridge.call('airdrop', { to: TREASURY_AUTHORITY.toBase58(), lamports: 1_000_000_000 });
  return W;
}

/** one deposit of a fresh depositor, as a wallet sends it (with the refund transfer when `back` is given); one row */
async function deposit(W: World, fee: bigint, back: PublicKey | null, tree: number, tries: number, d = door()): Promise<number> {
  const who = Keypair.generate();
  await W.bridge.call('airdrop', { to: who.publicKey.toBase58(), lamports: Number(d) + 50_000_000 });
  const pa = await readPoolAccounts(W.conn, ERA);
  expect(pa.currentTree).toBe(tree);
  const ixs = asSent(vpDeposit(who.publicKey, pa, d, limbs(note())));
  if (back) ixs.push(SystemProgram.transfer({ fromPubkey: who.publicKey, toPubkey: back, lamports: 1_000_000 }));
  const r = await W.must(ixs, `deposit fee ${fee}`, who);
  const kind = W.shim.landed.at(-1)!;
  expect(kind.kind).toBe(back ? 'vp_deposit+system.2' : 'vp_deposit');
  expect(kind.limit).toBe(LIMIT);
  rows.push({ fee, shape: back ? 'deposit+refund' : 'deposit', tree, cu: r.cu, tries });
  return r.cu;
}

describe('D9: every deposit shape against DEPOSIT_CU (litesvm, real programs)', () => {
  it('the limit is the rule of fix 8 over the stated base', () => {
    if (!MEASURE) expect(DEPOSIT_CU).toBe(cuLimitFor(DEPOSIT_KIND));
  });

  for (const fee of [0n, 100n, 500n]) {
    it(`deposit fee ${fee} bps: ${N} deposits and ${N} deposits with a transfer back, each within the base`, async () => {
      const W = await world(fee);
      const back = (await (async () => { const k = Keypair.generate(); await W.bridge.call('airdrop', { to: k.publicKey.toBase58(), lamports: 1_000_000_000 }); return k.publicKey; })());
      let n = 0;
      for (let i = 0; i < N; i++) {
        for (const b of [null, back]) {
          const tries = triesConfig + triesTree(0);
          const cu = await deposit(W, fee, b, 0, tries);
          if (!MEASURE) expect(cu - tries * PDA_TRY_CU).toBeLessThanOrEqual(DEPOSIT_KIND.base);
          if (++n % 400 === 0) await W.crank();
        }
      }
    }, 900_000);
  }

  it(`deposits that roll tree g over to tree g + 1 for ${ROLL} trees, then deposits in each new tree: ${PDA_TRY_CU} CU per failed try`, async () => {
    const fee = 100n;
    const W = await world(fee);
    // the failed tries on the program id under test, derived (logs/run2/relayer/m01 had GbVM5's 0, 0, 3)
    log(`${ZK_SHIELDED.toBase58()}: config ${triesConfig}, trees 0..${ROLL} ${Array.from({ length: ROLL + 1 }, (_, g) => triesTree(g)).join(', ')} failed tries`);
    const before: number[] = [];
    for (let i = 0; i < N; i++) before.push(await deposit(W, fee, null, 0, triesConfig + triesTree(0), door(SMALL)));
    // the queue holds at most N + 2 + ceil(N / ROLL) deposits here (452 at N 400), below its 1,024 (value_pool/mod.rs Q_CAP)
    const nftRent = (await W.bridge.call<{ lamports: number }>('rent', { len: NFT_BYTES })).lamports;
    const rolls: number[] = [];
    // the deposits in each new tree g + 1 (after the rollover), by tree
    const inTree = new Map<number, number[]>();
    for (let g = 0; g < ROLL; g++) {
      // at an even g the queue is flushed first: the rollover then finds it empty and also finalizes tree g
      // (value_pool/ix.rs place, finalize_tree), its costlier path; at an odd g the leaves of tree g wait in the queue
      if (g % 2 === 0) await W.crank();
      // the operator opens tree g + 1 ahead (its nullifier tree first), then tree g is set one position short of
      // full, so the next deposit closes it and goes to tree g + 1 (the bridge writes the account; nothing else
      // reads that count here, and no crank runs after it)
      const nf = Keypair.generate();
      await W.must([createOwned(W.operator.publicKey, nf.publicKey, NFT_BYTES, nftRent)], `create nullifier tree ${g + 1}`);
      await W.must([vpOpenTree(W.operator.publicKey, ERA, g + 1, nf.publicKey)], `vp_open_tree ${g + 1}`);
      const tg = pdas.tree(ERA, g);
      const a = (await W.bridge.get(tg))!;
      const data = a.data.slice();
      new DataView(data.buffer, data.byteOffset).setBigUint64(T_ASSIGNED, TREE_POSITIONS - 1n, true);
      await W.bridge.call('set_account', { key: tg.toBase58(), lamports: a.lamports, data: Buffer.from(data).toString('base64'), owner: a.owner });
      // the rollover deposit searches config, tree g (closed) and tree g + 1
      const tries = triesConfig + triesTree(g) + triesTree(g + 1);
      const d = door(SMALL);
      const who = Keypair.generate();
      await W.bridge.call('airdrop', { to: who.publicKey.toBase58(), lamports: Number(d) + 50_000_000 });
      const pa = await readPoolAccounts(W.conn, ERA);
      expect(pa.currentTree).toBe(g);
      const r = await W.must(asSent(vpDeposit(who.publicKey, pa, d, limbs(note()))), `rollover deposit ${g} to ${g + 1}`, who);
      rows.push({ fee, shape: `deposit (rollover, queue ${g % 2 === 0 ? 'empty' : 'not empty'})`, tree: g, cu: r.cu, tries });
      rolls.push(r.cu - PDA_TRY_CU * tries);
      expect(readU64le((await W.bridge.get(pdas.config(ERA)))!.data, 664)).toBe(BigInt(g + 1));
      const after: number[] = [];
      const m = g === 0 ? N : Math.max(1, Math.ceil(N / ROLL));
      for (let i = 0; i < m; i++) after.push(await deposit(W, fee, null, g + 1, triesConfig + triesTree(g + 1), door(SMALL)));
      inTree.set(g + 1, after);
      if (!MEASURE) {
        expect(r.cu - PDA_TRY_CU * tries).toBeLessThanOrEqual(DEPOSIT_KIND.base);
        for (const cu of after) expect(cu - PDA_TRY_CU * (triesConfig + triesTree(g + 1))).toBeLessThanOrEqual(DEPOSIT_KIND.base);
      }
    }
    const med = (xs: number[]) => [...xs].sort((x, y) => x - y)[xs.length >> 1];
    // the first new tree whose PDA needs another number of failed tries than tree 0's (tree 1 on GbVM5 and 5oHDaf)
    const h = Array.from({ length: ROLL }, (_, i) => i + 1).find((g) => triesTree(g) !== triesTree(0));
    log(`fee ${fee} bps: rollovers without failed tries ${Math.min(...rolls)} to ${Math.max(...rolls)} over ${rolls.length}`);
    if (h === undefined) {
      // no tree up to ROLL differs from tree 0 on this program id (at most one random id in 2^ROLL): the per-try cost is
      // not measured here, only that equal tries cost the same
      log(`fee ${fee} bps: trees 0..${ROLL} all need ${triesTree(0)} failed tries on this program id: no per-try measurement`);
      expect(Math.abs(med(inTree.get(1)!) - med(before))).toBeLessThanOrEqual(600);
      return;
    }
    const dt = triesTree(h) - triesTree(0);
    const th = inTree.get(h)!;
    log(`fee ${fee} bps: tree 0 median ${med(before)}, tree ${h} median ${med(th)} over ${th.length} (difference ${med(th) - med(before)}, ${dt} x ${PDA_TRY_CU} = ${dt * PDA_TRY_CU})`);
    // the model the rule rests on: each failed try costs PDA_TRY_CU, within the deposits' own spread (the data-dependent
    // branches of the field arithmetic, a few hundred CU over a thousand deposits, rp4-cu.jsonl)
    expect(Math.abs(med(th) - med(before) - dt * PDA_TRY_CU)).toBeLessThanOrEqual(600);
  }, 900_000);

  // Review 2026-11-09 (the shape the lane had not measured): a one-time deposit that closes tree g while the queue is
  // empty (it also finalizes the tree) AND sends its over-funding back in the same transaction, the costliest deposit a
  // wallet can send. Sent with DEPOSIT_CU as wallets send it (the decided limit, D36): each must land. Its compute
  // without failed tries is the base DEPOSIT_KIND states since D36 (306,700: 306,376 to 306,668 over 32 rollovers per
  // fee, logs/run2/relayer/rm1-litesvm.log, 2026-11-09), so the rule over this run's own base must give DEPOSIT_CU.
  for (const fee of [100n, 500n]) {
    it(`deposit fee ${fee} bps: ${ROLLB} deposits that roll a tree over with the queue empty and send a transfer back, each lands at the limit`, async () => {
      const W = await world(fee);
      const back = Keypair.generate().publicKey;
      await W.bridge.call('airdrop', { to: back.toBase58(), lamports: 1_000_000_000 });
      const nftRent = (await W.bridge.call<{ lamports: number }>('rent', { len: NFT_BYTES })).lamports;
      const got: number[] = [];
      for (let g = 0; g < ROLLB; g++) {
        // a few deposits in tree g, then the queue is flushed: the rollover finds it empty
        for (let i = 0; i < 2; i++) await deposit(W, fee, null, g, triesConfig + triesTree(g), door(SMALL));
        await W.crank();
        const nf = Keypair.generate();
        await W.must([createOwned(W.operator.publicKey, nf.publicKey, NFT_BYTES, nftRent)], `create nullifier tree ${g + 1}`);
        await W.must([vpOpenTree(W.operator.publicKey, ERA, g + 1, nf.publicKey)], `vp_open_tree ${g + 1}`);
        const tg = pdas.tree(ERA, g);
        const a = (await W.bridge.get(tg))!;
        const data = a.data.slice();
        new DataView(data.buffer, data.byteOffset).setBigUint64(T_ASSIGNED, TREE_POSITIONS - 1n, true);
        await W.bridge.call('set_account', { key: tg.toBase58(), lamports: a.lamports, data: Buffer.from(data).toString('base64'), owner: a.owner });
        const tries = triesConfig + triesTree(g) + triesTree(g + 1);
        const d = door(SMALL);
        const who = Keypair.generate();
        await W.bridge.call('airdrop', { to: who.publicKey.toBase58(), lamports: Number(d) + 50_000_000 });
        const pa = await readPoolAccounts(W.conn, ERA);
        expect(pa.currentTree).toBe(g);
        const ixs = asSent(vpDeposit(who.publicKey, pa, d, limbs(note())));
        ixs.push(SystemProgram.transfer({ fromPubkey: who.publicKey, toPubkey: back, lamports: 1_000_000 }));
        const r = await W.must(ixs, `rollover deposit with a transfer back ${g} to ${g + 1}`, who);
        const sent = W.shim.landed.at(-1)!;
        expect([sent.kind, sent.limit]).toEqual(['vp_deposit+system.2', LIMIT]);
        expect(readU64le((await W.bridge.get(pdas.config(ERA)))!.data, 664)).toBe(BigInt(g + 1));
        rows.push({ fee, shape: 'deposit+refund (rollover, queue empty)', tree: g, cu: r.cu, tries });
        got.push(r.cu - PDA_TRY_CU * tries);
        // it landed within the limit it named, and would with every failed try the rule covers
        expect(r.cu).toBeLessThanOrEqual(LIMIT);
        if (!MEASURE) expect(r.cu - PDA_TRY_CU * tries + PDA_TRY_CU * DEPOSIT_KIND.tries).toBeLessThanOrEqual(DEPOSIT_CU);
      }
      const top = Math.max(...got);
      const base100 = Math.ceil(top / 100) * 100;
      // D36: the limit is the rule over the largest shape, this one; a run whose base gives more asks for a new limit
      if (!MEASURE) expect(cuLimitFor({ ...DEPOSIT_KIND, base: base100 })).toBeLessThanOrEqual(DEPOSIT_CU);
      log(`fee ${fee} bps: rollover with a transfer back, queue empty, without failed tries ${Math.min(...got)} to ${top} over ${got.length}; base rounded up to 100: ${base100}; the rule of fix 8 over it with ${DEPOSIT_KIND.tries} tries: ${cuLimitFor({ ...DEPOSIT_KIND, base: base100 })}; stated base ${DEPOSIT_KIND.base}, DEPOSIT_CU ${DEPOSIT_CU}; spare at DEPOSIT_CU with every try: ${DEPOSIT_CU - (top + PDA_TRY_CU * DEPOSIT_KIND.tries)} CU`);
    }, 900_000);
  }
});
