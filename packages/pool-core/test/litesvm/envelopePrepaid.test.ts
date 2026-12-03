/**
 * D75 (founder 2026-11-30), lane program 2026-12-01: the door + 3F deposit on the real programs (litesvm).
 * A nine-door envelope era moves once from door + F (note cap 100 SOL + F) to door + 3F (cap 100 SOL + 3F) by the
 * config timelock (vp_config_propose, then vp_config_apply after P_DELAY). From then on vp_deposit_envelope_prepaid
 * credits face + 3F, rechecking the signed fee (DepositFeeChanged 9151) and the signed credit (DepositCreditChanged
 * 9152); vp_deposit_envelope is refused there (9152), as the prepaid instruction is in a door + F era. A six-door era
 * keeps door + F; the era never moves back. A note deposited at door + F before the move stays spendable after it.
 */
import { describe, expect, it } from 'vitest';
import { Keypair, PublicKey, SystemProgram, type TransactionInstruction } from '@solana/web3.js';
import { launchParams, queueState, readConfigParams, vpConfigApply, vpConfigPropose } from '../../src/chain/admin.js';
import { DEPOSIT_CU, pdas, TREASURY_AUTHORITY, vpDeposit, vpDepositEnvelope, ZK_SHIELDED } from '../../src/chain/ix.js';
import { DEPOSIT_KIND, PDA_TRY_CU } from '../../src/chain/cuLimits.js';
import { vpInitFeeReserve } from '../../src/chain/feeReserve.js';
import { poolLogsOf } from '../../src/chain/logs.js';
import { F, KAPPA } from '../../src/constants.js';
import { readU64le } from '../../src/felt.js';
import { readPoolAccounts } from '../../src/relayer/chainView.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { fund, makeWallet, walletWithNote } from './wallets.js';
import { ERA, startWorld, type World } from './world.js';

const SOL = 1_000_000_000n;
const CAP_F = 100n * SOL + F;
const CAP_3F = 100n * SOL + 3n * F;
const nineDoors = [1n, 2n, 3n, 4n, 5n, 10n, 20n, 50n, 100n].map((face) => face * SOL);
const legacyEnvelopeParams = [
  0n, 650_000n, 100_000_650_000n, 2_250_000n, 1_600_000n, 469n, 10_000_000n, 150n,
  0n, 0n, 0n, 750n, 2_250n, 100_000_650_000n, 13_000_000_000n, 1_000_000_000_000n,
  20n, 1_400_000n, 0n, 100_000_000_000n, 1n, 6n,
  SOL, 5n * SOL, 10n * SOL, 20n * SOL, 50n * SOL, 100n * SOL, 0n, 0n, 0n, 0n,
];
const note = () => randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b));
const limbs = (x: Uint8Array) => [0, 1, 2, 3].map((i) => readU64le(x, 8 * i));
const triesOf = (seeds: Uint8Array[]) => 255 - PublicKey.findProgramAddressSync(seeds, ZK_SHIELDED)[1];
const le64 = (n: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, n, true); return b; };
const enc = (t: string) => new TextEncoder().encode(t);
/** the failed bump tries of a deposit into tree 0 of ERA (config, tree 0), with the fee reserve's when it is searched */
const depositTries = (reserve: boolean) => triesOf([enc('p01v2-config'), le64(ERA)]) + triesOf([enc('p01v2-tree'), le64(ERA), le64(0n).subarray(0, 4)])
  + (reserve ? triesOf([enc('p01v2-fee-reserve'), le64(ERA)]) : 0);
/** the deposit with another signed credit (bytes 24..32 of the prepaid instruction's data) */
function withCredit(ixs: TransactionInstruction[], credit: bigint): TransactionInstruction[] {
  const last = ixs.at(-1)!;
  const data = Buffer.from(last.data);
  expect(data.length).toBe(64);
  data.writeBigUInt64LE(credit, 24);
  return [...ixs.slice(0, -1), { ...last, data } as TransactionInstruction];
}

async function pool(W: World) {
  const { queue } = await readPoolAccounts(W.conn, ERA);
  const balance = async (k: PublicKey) => BigInt((await W.bridge.get(k))?.lamports ?? 0);
  return {
    read: async () => readConfigParams((await W.bridge.get(pdas.config(ERA)))!.data),
    state: async () => ({
      vault: await balance(pdas.vault(ERA)), pot: await balance(pdas.pot(ERA)), treasury: await balance(TREASURY_AUTHORITY),
      reserve: await balance(pdas.feeReserve(ERA)),
      totalIn: Buffer.from((await W.bridge.get(pdas.config(ERA)))!.data).readBigUInt64LE(608),
      tail: queueState((await W.bridge.get(queue))!.data).tail,
    }),
  };
}

describe('D75: door + 3F envelope deposits on the real pool (litesvm)', () => {
  it('a nine-door era moves once from door + F to door + 3F; each deposit instruction is taken in its own era only', async () => {
    const W = await startWorld({ claims: true, fixedEnvelopes: true, depositFeeBps: 100n, delay: 20n, operatorBuffers: 0, tvl: 4_000n * SOL });
    try {
      const P = await pool(W);
      const who = await fund(W, Number(400n * SOL));
      const fee = (door: bigint) => (door * 100n + 9_999n) / 10_000n;
      const build = async (door: bigint, f: bigint, prepaid: bigint) => vpDepositEnvelope(who.publicKey, await readPoolAccounts(W.conn, ERA), door, f, limbs(note()), prepaid);
      const send = (ixs: TransactionInstruction[], label: string) => W.must(ixs, label, who);
      const refused = async (label: string, ixs: TransactionInstruction[], code: number) => {
        const before = await P.state();
        await expect(send(ixs, label), label).rejects.toThrow(new RegExp(`Custom\\(${code}\\)`));
        expect(await P.state(), label).toEqual(before);
      };
      /** one deposit that lands: its log, its balances, its compute */
      const lands = async (door: bigint, prepaid: bigint, reserve = false) => {
        const before = await P.state();
        const ixs = await build(door, fee(door), prepaid);
        const r = await send(ixs, `deposit ${door} + ${prepaid}`);
        const credit = door + prepaid;
        expect(poolLogsOf(r.logs)).toEqual([expect.objectContaining({ kind: 'deposit', seq: before.tail, door: credit })]);
        expect(await P.state()).toEqual({
          ...before, vault: before.vault + credit, pot: before.pot + KAPPA, totalIn: before.totalIn + credit, tail: before.tail + 1n,
          ...(reserve ? { reserve: before.reserve + fee(door) } : { treasury: before.treasury + fee(door) }),
        });
        const base = r.cu - PDA_TRY_CU * depositTries(reserve);
        expect(r.cu).toBeLessThanOrEqual(DEPOSIT_CU);
        expect(base, `deposit ${door} + ${prepaid}: ${r.cu} CU`).toBeLessThanOrEqual(DEPOSIT_KIND.base);
        return { cu: r.cu, base };
      };

      // the door + F era (the devnet V1 instance today): the prepaid instruction is refused whole, whatever its credit
      const live = await P.read();
      expect([live.params[2], live.params[13], live.params[21]]).toEqual([CAP_F, CAP_F, 9n]);
      const fEra = await lands(SOL, F);
      await refused('door + 3F credit in a door + F era', await build(SOL, fee(SOL), 3n * F), 9152);
      await refused('door + F credit named by the prepaid instruction', withCredit(await build(SOL, fee(SOL), 3n * F), SOL + F), 9152);

      // the move: refused unless the cap is exactly 100 SOL + 3F with an exit limit that covers it
      const propose = (params: bigint[]) => W.must([vpConfigPropose(W.operator.publicKey, ERA, params, live.treasuryShare, live.depositFeeBps)], 'vp_config_propose');
      const apply = () => W.must([vpConfigApply(W.operator.publicKey, ERA)], 'vp_config_apply');
      const withCap = (cap: bigint, lout = cap) => live.params.map((v, i) => (i === 2 ? cap : i === 13 ? lout : v));
      for (const [label, params] of [
        ['exit limit below the new cap', withCap(CAP_3F, CAP_F)],
        ['door + 2F', withCap(100n * SOL + 2n * F)],
        ['one lamport above door + 3F', withCap(CAP_3F + 1n)],
        ['door + 4F', withCap(100n * SOL + 4n * F)],
      ] as const) {
        await expect(propose([...params]), label).rejects.toThrow(/Custom\(9102\)/);
        expect((await P.read()).pendingSlot, label).toBe(0n);
      }
      expect(launchParams({ fixedEnvelopes: true, claims: 1n, E: live.params[11], delay: 20n, tvl: 4_000n * SOL, envelopePrepaid: 3n * F })).toEqual(withCap(CAP_3F));
      await propose(withCap(CAP_3F));
      expect((await P.read()).pending).toEqual(withCap(CAP_3F));
      await expect(apply()).rejects.toThrow(/Custom\(9137\)/);
      // still door + F until applied
      await lands(2n * SOL, F);
      await refused('prepaid before the change applies', await build(2n * SOL, fee(2n * SOL), 3n * F), 9152);
      await W.warp(50); // 20 seconds of the simulated clock
      await apply();
      const moved = await P.read();
      expect(moved.params).toEqual(withCap(CAP_3F));
      expect(moved.depositFeeBps).toBe(live.depositFeeBps);

      // the door + 3F era: the door + F instruction is refused, as is any other credit, and the fee is rechecked first
      await refused('door + F instruction in a door + 3F era', await build(SOL, fee(SOL), F), 9152);
      for (const credit of [SOL + F, SOL + 2n * F, SOL + 3n * F - 1n, SOL + 3n * F + 1n, 2n * SOL + 3n * F, 0n]) {
        await refused(`signed credit ${credit}`, withCredit(await build(SOL, fee(SOL), 3n * F), credit), 9152);
      }
      await refused('fee other than the quote', await build(SOL, fee(SOL) + 1n, 3n * F), 9151);
      await refused('fee and credit both off', withCredit(await build(SOL, fee(SOL) - 1n, 3n * F), SOL), 9151);
      await refused('a door outside the table', withCredit(await build(6n * SOL, fee(6n * SOL), 3n * F), 6n * SOL + 3n * F), 9105);
      const plain = vpDeposit(who.publicKey, await readPoolAccounts(W.conn, ERA), SOL, limbs(note()));
      await refused('the plain deposit of a standard pool', plain, 9105);
      const costs: number[] = [];
      for (const door of nineDoors) costs.push((await lands(door, 3n * F)).base);
      console.log(`D75 deposit compute less failed tries: door + F ${fEra.base}, door + 3F ${Math.min(...costs)} to ${Math.max(...costs)} (stated base ${DEPOSIT_KIND.base}, DEPOSIT_CU ${DEPOSIT_CU})`);

      // one way: back to door + F, or the six-door table, is refused in this era
      await expect(propose(withCap(CAP_F)), 'back to door + F').rejects.toThrow(/Custom\(9102\)/);
      await expect(propose(legacyEnvelopeParams.map((v, i) => (i === 2 || i === 13 ? CAP_3F : v))), 'back to six doors').rejects.toThrow(/Custom\(9102\)/);
      // another change that keeps door + 3F is still proposed (a TVL limit), as in a door + F era
      await propose(withCap(CAP_3F).map((v, i) => (i === 15 ? v + 1n : v)));
      expect((await P.read()).pending[2]).toBe(CAP_3F);

      // the opt-in fee reserve takes the fee of a door + 3F deposit as it does of a door + F one
      await W.sendWire([vpInitFeeReserve(W.operator.publicKey, ERA, W.relayerKey.publicKey, 15_000_000n)], [W.operator]);
      expect((await readPoolAccounts(W.conn, ERA)).feeReserveActive).toBe(true);
      await lands(5n * SOL, 3n * F, true);
    } finally {
      await W.close();
    }
  }, 600_000);

  it('a six-door era stays door + F: the door + 3F cap needs the nine doors', async () => {
    const W = await startWorld({ claims: true, initialParams: legacyEnvelopeParams, operatorBuffers: 0 });
    try {
      const P = await pool(W);
      const live = await P.read();
      const six3F = live.params.map((v, i) => (i === 2 || i === 13 ? CAP_3F : v));
      await expect(W.must([vpConfigPropose(W.operator.publicKey, ERA, six3F, live.treasuryShare, live.depositFeeBps)], 'six doors at door + 3F')).rejects.toThrow(/Custom\(9102\)/);
      expect(await P.read()).toEqual(live);
      // its deposits keep their own rule (no expected fee: the six-door table predates the net deposit)
      const who = await fund(W, Number(3n * SOL));
      await expect(W.must(vpDepositEnvelope(who.publicKey, await readPoolAccounts(W.conn, ERA), SOL, 0n, limbs(note()), 3n * F), 'prepaid in a six-door era', who)).rejects.toThrow(/Custom\(9105\)/);
    } finally {
      await W.close();
    }
  }, 300_000);

  it('a note deposited at door + F before the move is spent after it', async () => {
    const W = await startWorld({ alt: true, claims: true, fixedEnvelopes: true, delay: 20n, tvl: 4_000n * SOL });
    try {
      const P = await pool(W);
      const A = await walletWithNote(W, SOL);
      const live = await P.read();
      const withCap = live.params.map((v, i) => (i === 2 || i === 13 ? CAP_3F : v));
      await W.must([vpConfigPropose(W.operator.publicKey, ERA, withCap, live.treasuryShare, live.depositFeeBps)], 'vp_config_propose');
      await W.warp(50);
      await W.must([vpConfigApply(W.operator.publicKey, ERA)], 'vp_config_apply');
      expect((await P.read()).params[2]).toBe(CAP_3F);
      // other depositors of the door + 3F era, each funded by a public transfer before its deposit: the relay's mirror
      // reads that funder, so these 64-byte deposits count for the relay's envelope crowd check
      for (let i = 0; i < 25; i++) {
        const source = await fund(W, Number(3n * SOL));
        const k = Keypair.generate();
        await W.sendWire([SystemProgram.transfer({ fromPubkey: source.publicKey, toPubkey: k.publicKey, lamports: 2n * SOL })], [source]);
        await W.warp(2);
        await W.depositAs(k, SOL, note(), 0n, 3n * F);
      }
      await W.crank(); await W.checkpoint(); await W.checkpoint(); await W.checkpoint();
      // relay lane 2026-12-03: fixedEnvelope.ts is now the D75 client lane's text, so this tree's wallet and the relay
      // read the door + 3F pool as an envelope pool too: the wallet syncs across the move ('pool-changed' no more), its
      // door + F note stays a 1 SOL envelope, and the relay keeps its envelope checks (profile, crowd) after the move.
      await A.sync();
      A.lock();
      await A.unlock();
      await A.sync();
      expect(A.balance().v2.ready).toBe(SOL + F);
      const envelope = A.balance().v2.envelopes!.find((n) => n.faceSol === 1)!;
      expect(envelope).toBeDefined();
      const B = makeWallet(W);
      await B.create();
      const plan = A.planPayment({ to: { kind: 'static', text: (await B.staticAddress()).text }, amountLamports: SOL, envelopeNoteId: envelope.id });
      expect(plan.guard.verdict, JSON.stringify(plan.guard.reasons)).toBe('send');
      // the proof pins the live cap, 100 SOL + 3F (vp_vjs refuses another C_NOTE: Pinned), over a door + F input
      await A.send(await A.prepare(plan), { waitLandingMs: 120_000 });
      await W.checkpoint(); await W.checkpoint(); await W.checkpoint();
      await B.sync();
      expect(B.balance().v2.ready).toBe(SOL);
    } finally {
      await W.close();
    }
  }, 900_000);
});
