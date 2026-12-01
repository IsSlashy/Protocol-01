/**
 * D75 (founder 2026-11-30): a door + 3F deposit carries the fee of its first send and two more that travel with the
 * envelope, so the recipient of a direct payment or of a claimed link can send it on once without other funds. Ported
 * from the code lane's receivedEnvelope test (save/2026-11-30/v1-code 3bbdc7b8, which pinned the door + F behaviour:
 * a received envelope could not move) and flipped to the new rule. The hop table it pins, for a 1 SOL envelope:
 *
 *   note held           direct payment delivers   link holds    its claim leaves   other funds
 *   1 SOL + 3F (deposit)  1 SOL + 2F                1 SOL + 2F    1 SOL + F          none
 *   1 SOL + 2F            1 SOL + F                 1 SOL + F     1 SOL              none
 *   1 SOL + F             1 SOL                     1 SOL + F     1 SOL              link: F more
 *   1 SOL                 1 SOL                     1 SOL + F     1 SOL              direct: F, link: 2F
 *
 * Every payment spends one F. Its change would be under V_min, so whatever the note carries beyond the face goes on
 * with it. A door + F pool (the devnet program deployed 2026-11-29) keeps its rule: the client reads which one from
 * the pool's note cap and never sends a door + 3F deposit to it (vp_deposit_envelope_prepaid, which it does not know).
 */
import { getBase58Decoder } from '@solana/kit';
import { Keypair, PublicKey } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { concat, u32le, u64le } from '../../src/felt';
import { disc, vpDepositEnvelope, ZK_SHIELDED, type PoolAccounts } from '../src/chain/ix';
import { oneTimeSigner } from '../src/chain/oneTimeSigner';
import { depositKeySeed, msFromWords } from '../src/keys';
import { LAMPORTS_PER_SIGNATURE, oneTimeFunding } from '../src/oneTimeDeposit';
import { DEFAULT_POOL_PARAMS as p, F, KAPPA, LAMPORTS_PER_SOL as SOL } from '../src/constants';
import {
  assertDepositTerms, depositFaceForValue, ENVELOPE_FACE_CAP, ENVELOPE_FUNDING_DOORS, ENVELOPE_NOTE_CAP, envelopeAmount, envelopeDepositQuote,
  envelopePrepaid, envelopeReserveOf, isEnvelopeClaimAmount, isFixedEnvelopePool, isNetEnvelopePool, PREPAID_ENVELOPE_NOTE_CAP,
} from '../src/fixedEnvelope';
import { connectionMirrorRpc } from '../src/mirror/rpcSource';
import { envelopeInputs } from '../src/wallet/envelopeNotes';
import type { OneTimeKeys } from '../src/wallet/types';
import { makeTree, makeWallet } from './fixture';
import { exitCrowd, fresh, world } from './world';

const doors = [...ENVELOPE_FUNDING_DOORS];
const legacyParams = { C_note: ENVELOPE_NOTE_CAP, claimsOn: true, doors, depositFeeBps: 0n };
const prepaidParams = { ...legacyParams, C_note: PREPAID_ENVELOPE_NOTE_CAP };
const legacy = { ...p, ...legacyParams };
const prepaid = { ...p, ...prepaidParams };
const codes = (reasons: { code: string; blocking: boolean }[]) => reasons.map(r => `${r.code}${r.blocking ? '!' : ''}`).sort();
const feeError = expect.objectContaining({ code: 'envelope-fee' });

describe('D75: the door + 3F rule (pure)', () => {
  it('names the deposit rule by the note cap, keeps door + F pools as they are, and refuses any other cap', () => {
    expect(isFixedEnvelopePool(prepaid)).toBe(true);
    expect(isNetEnvelopePool(prepaid)).toBe(true);
    expect(envelopePrepaid(legacy)).toBe(F);
    expect(envelopePrepaid(prepaid)).toBe(3n * F);
    for (const cap of [ENVELOPE_FACE_CAP, ENVELOPE_FACE_CAP + 2n * F, ENVELOPE_FACE_CAP + 4n * F, PREPAID_ENVELOPE_NOTE_CAP + 1n]) {
      const other = { ...legacy, C_note: cap };
      expect(isFixedEnvelopePool(other)).toBe(false);
      expect(envelopePrepaid(other)).toBeNull();
      expect(() => envelopeDepositQuote(SOL, other)).toThrow();
    }
    const six = { ...legacy, doors: [1n, 5n, 10n, 20n, 50n, 100n].map(s => s * SOL) };
    expect(isFixedEnvelopePool(six)).toBe(true);
    expect(isFixedEnvelopePool({ ...six, C_note: PREPAID_ENVELOPE_NOTE_CAP })).toBe(false);
    expect(envelopePrepaid(six)).toBeNull();
    expect(envelopeDepositQuote(SOL, prepaid)).toEqual({ face: SOL, noteValue: SOL + 3n * F, fee: 0n, total: SOL + 3n * F + KAPPA });
    expect(envelopeDepositQuote(SOL, { ...prepaid, depositFeeBps: 100n }).total).toBe(SOL + 3n * F + 10_000_000n + KAPPA);
    expect(envelopeDepositQuote(100n * SOL, prepaid).noteValue).toBe(PREPAID_ENVELOPE_NOTE_CAP);
    expect(envelopeDepositQuote(SOL, legacy).noteValue).toBe(SOL + F);
    // a door + 3F era keeps reading the door + F notes minted before its switch; a door + F era knows no door + 3F note
    expect(depositFaceForValue(SOL + F, prepaid)).toBe(SOL);
    expect(depositFaceForValue(SOL + 3n * F, prepaid)).toBe(SOL);
    expect(depositFaceForValue(SOL + 3n * F, legacy)).toBe(SOL + 3n * F);
  });

  it('passes on what the note carries beyond the face, less the fee each payment spends (the hop table)', () => {
    const row = (reserve: bigint) => [envelopeAmount(1, prepaid, 'direct', reserve) - SOL, envelopeAmount(1, prepaid, 'claim', reserve) - SOL];
    expect(row(3n * F)).toEqual([2n * F, 2n * F]);
    expect(row(2n * F)).toEqual([F, F]);
    expect(row(F)).toEqual([0n, F]);
    expect(row(0n)).toEqual([0n, F]);
    expect(envelopeAmount(100, prepaid, 'direct', 3n * F)).toBe(100n * SOL + 2n * F);
    expect(() => envelopeAmount(100, legacy, 'claim', 3n * F)).toThrow();
    for (const bad of [-F, 4n * F, F + 1n]) expect(() => envelopeAmount(1, prepaid, 'direct', bad)).toThrow();
    // the reserve is read from the value alone
    for (const k of [0n, 1n, 2n, 3n]) expect(envelopeReserveOf(5n * SOL + k * F, prepaid)).toBe(k * F);
    for (const v of [6n * SOL + F, SOL + 4n * F, SOL + F + 1n, 0n, F, 500_000_000n]) expect(envelopeReserveOf(v, prepaid)).toBeNull();
    // a link holds face + F or face + 2F, never more, within the pool's cap
    expect(isEnvelopeClaimAmount(SOL + F, prepaid)).toBe(true);
    expect(isEnvelopeClaimAmount(SOL + 2n * F, prepaid)).toBe(true);
    expect(isEnvelopeClaimAmount(SOL + 3n * F, prepaid)).toBe(false);
    expect(isEnvelopeClaimAmount(SOL, prepaid)).toBe(false);
    expect(isEnvelopeClaimAmount(100n * SOL + 2n * F, prepaid)).toBe(true);
    expect(isEnvelopeClaimAmount(100n * SOL + 2n * F, legacy)).toBe(false);
    // a note carrying enough pays alone; one that does not still needs another note
    const { notes: [deposit3, deposit1, bare, other] } = makeTree(makeWallet(), [SOL + 3n * F, SOL + F, SOL, p.V_min + 2n * F]);
    const reserveOf = (n: typeof bare) => envelopeReserveOf(n.v, prepaid) ?? 0n;
    expect(envelopeInputs(deposit3, [deposit1, other], SOL + 3n * F, prepaid, reserveOf)).toEqual([deposit3]);
    expect(envelopeInputs(deposit1, [other], SOL + F, prepaid, reserveOf)).toEqual([deposit1]);
    expect(() => envelopeInputs(bare, [], SOL + F, prepaid, reserveOf)).toThrowError(feeError);
    expect(envelopeInputs(bare, [deposit1], SOL + F, prepaid, reserveOf)).toEqual([bare, deposit1]);
    expect(() => envelopeInputs(deposit1, [], SOL + 2n * F, prepaid, reserveOf)).toThrowError(feeError);
  });
});

describe('D75: deposits only under the rule the program applies (pure)', () => {
  const pa = { era: 0n, queue: PublicKey.default, cptable: PublicKey.default, currentTree: 0, nfTree: () => PublicKey.default } as unknown as PoolAccounts;
  const x = [1n, 2n, 3n, 4n];
  const data = (ixs: { data: Buffer }[]) => Buffer.from(ixs[ixs.length - 1].data);

  it('rechecks the credit named by the live pool before signing', () => {
    const live = (envelopePrepaid: bigint | null) => ({ netEnvelopeDeposits: true, depositFeeBps: 0n, envelopePrepaid });
    expect(() => assertDepositTerms(SOL, 0n, live(3n * F), 3n * F)).not.toThrow();
    expect(() => assertDepositTerms(SOL, 0n, live(F), F)).not.toThrow();
    expect(() => assertDepositTerms(SOL, 0n, live(F))).not.toThrow();
    expect(() => assertDepositTerms(SOL, 0n, { netEnvelopeDeposits: true, depositFeeBps: 0n })).not.toThrow();
    for (const [named, quoted] of [[F, 3n * F], [3n * F, undefined], [3n * F, F], [null, 3n * F], [null, undefined]] as const) {
      expect(() => assertDepositTerms(SOL, 0n, live(named), quoted)).toThrow(/terms changed/);
    }
    expect(() => assertDepositTerms(SOL, 0n, { netEnvelopeDeposits: true, depositFeeBps: 0n }, 3n * F)).toThrow(/terms changed/);
  });

  it('encodes door + F deposits as before and door + 3F deposits with the new instruction and the credit they expect', () => {
    const old = data(vpDepositEnvelope(PublicKey.default, pa, SOL, 0n, x));
    expect(old.length).toBe(56);
    expect(old.subarray(0, 8)).toEqual(Buffer.from(disc('vp_deposit_envelope')));
    expect(data(vpDepositEnvelope(PublicKey.default, pa, SOL, 0n, x, F))).toEqual(old);
    const neu = data(vpDepositEnvelope(PublicKey.default, pa, 5n * SOL, 7n, x, 3n * F));
    expect(neu.length).toBe(64);
    expect(neu.subarray(0, 8)).toEqual(Buffer.from(disc('vp_deposit_envelope_prepaid')));
    expect([8, 16, 24, 32, 40, 48, 56].map(o => neu.readBigUInt64LE(o))).toEqual([5n * SOL, 7n, 5n * SOL + 3n * F, 1n, 2n, 3n, 4n]);
    for (const bad of [0n, 2n * F, 4n * F]) expect(() => vpDepositEnvelope(PublicKey.default, pa, SOL, 0n, x, bad)).toThrow(/credit/);
  });

  it('a one-time key asks for the door, the quoted credit and the deposit fee', async () => {
    const seed = new Uint8Array(32).fill(7);
    const address = Keypair.fromSeed(seed).publicKey.toBase58();
    const asked: bigint[] = [];
    const signer = oneTimeSigner({
      connection: { getBalance: async () => 0, getSignaturesForAddress: async () => [] } as never, era: 0n, funders: async () => [], pollMs: 1,
      // the user stops waiting at once: nothing arrived, nothing is sent
      show: (r) => { asked.push(r.need); return { update() {}, stopped: Promise.resolve(), close() {} }; },
    }, { index: 0n, seed, address });
    for (const [fee, credit] of [[0n, 3n * F], [7n, 3n * F], [0n, F], [0n, undefined]] as const) {
      await expect(signer.sendDeposit(SOL, new Uint8Array(32), fee, credit)).rejects.toMatchObject({ code: 'funding-stopped' });
    }
    const base = oneTimeFunding(SOL, LAMPORTS_PER_SIGNATURE);
    expect(asked).toEqual([base + 3n * F, base + 3n * F + 7n, base + F, base + F]);
  });

  it('the mirror attributes a deposit of either form to its signer, and nothing else', async () => {
    const b58 = getBase58Decoder();
    const signer = fresh().toBase58();
    const pool = fresh().toBase58();
    const zk = ZK_SHIELDED.toBase58();
    const xb = concat(...x.map(u64le));
    const tx = (ixData: Uint8Array, value: bigint) => ({
      slot: 7, blockTime: 1,
      meta: {
        err: null, preBalances: [], postBalances: [],
        logMessages: [`Program ${zk} invoke [1]`,
          `Program data: ${Buffer.from(concat(new TextEncoder().encode('P1V2DEP'), u64le(0n), u64le(value), xb, new Uint8Array(32), u32le(0), u32le(0))).toString('base64')}`,
          `Program ${zk} success`],
      },
      transaction: { message: { header: { numRequiredSignatures: 1 }, accountKeys: [signer, pool, zk], instructions: [{ programIdIndex: 2, accounts: [0, 1], data: b58.decode(ixData) }] } },
    });
    const read = async (ixData: Uint8Array, value: bigint) => {
      const rpc = connectionMirrorRpc({ rpcEndpoint: 'http://unused.invalid' }, async (m) => (m === 'getTransaction' ? tx(ixData, value) : null));
      return (await rpc.transaction('sig'))?.deposit;
    };
    const prepaidIx = data(vpDepositEnvelope(PublicKey.default, pa, SOL, 0n, x, 3n * F));
    const legacyIx = data(vpDepositEnvelope(PublicKey.default, pa, SOL, 0n, x));
    expect(await read(prepaidIx, SOL + 3n * F)).toMatchObject({ pool, signer });
    expect(await read(legacyIx, SOL + F)).toMatchObject({ pool, signer });
    // the new discriminator at the old length, the old one at the new length, another x: not a deposit of this signer
    expect(await read(concat(prepaidIx.subarray(0, 24), xb), SOL + 3n * F)).toBeUndefined();
    expect(await read(concat(legacyIx.subarray(0, 24), u64le(SOL + 3n * F), xb), SOL + 3n * F)).toBeUndefined();
    expect(await read(concat(prepaidIx.subarray(0, 32), concat(...[9n, 2n, 3n, 4n].map(u64le))), SOL + 3n * F)).toBeUndefined();
  });
});

function setup(params: typeof legacyParams, names: string[]) {
  const w = world({ params });
  const wallets = Object.fromEntries(names.map(n => [n, w.mk().wal])) as Record<string, ReturnType<typeof w.mk>['wal']>;
  const all = Object.values(wallets);
  const deposits: [bigint, bigint | undefined, bigint | undefined][] = [];
  const topUp = async (wallet: typeof all[number], face: bigint) => {
    const payer = fresh(), funder = fresh();
    await wallet.vault().restoreTest();
    await wallet.deposit(face, { address: payer.toBase58(), funders: async () => [funder.toBase58()],
      // the simulated program credits the door plus the credit the client asked for (the deposit fee is 0 here)
      sendDeposit: async (door, xx, fee, prepaidFee) => {
        deposits.push([door, fee, prepaidFee]);
        return w.sim.deposit(payer.toBytes(), door + (prepaidFee ?? F), xx, funder.toBytes());
      } });
  };
  const checkpoint = async (advance = 0) => {
    w.sim.unixTs += advance;
    w.sim.endEpoch();
    w.setClock(w.sim.unixTs);
    for (const x of all) await x.sync();
  };
  const peers = (value: bigint) => {
    for (let i = 0; i < 25; i++) w.sim.deposit(fresh().toBytes(), value, new Uint8Array(32).fill((i % 30) + 1), fresh().toBytes());
  };
  const envelopes = (x: typeof all[number]) => x.balance().v2.envelopes!.map(e => [e.faceSol, e.feeReserve]);
  const staticTo = async (x: typeof all[number]) => ({ kind: 'static' as const, text: (await x.staticAddress()).text });
  /** one envelope payment of `amount` from note `id`; returns the claim link of a link payment */
  const pay = async (from: typeof all[number], id: string, to: Awaited<ReturnType<typeof staticTo>> | { kind: 'claim' }, amount: bigint) => {
    const plan = from.planPayment({ to, amountLamports: amount, envelopeNoteId: id });
    expect(plan.guard.verdict, JSON.stringify(plan.guard.reasons)).toBe('send');
    expect(plan.amount).toBe(amount);
    // the guard reads the face under the fees the payment passes on: it counts the 25 or more deposits of 1 SOL
    const crowd = plan.guard.reasons.find(r => r.code === 'crowd');
    expect(crowd?.detail, JSON.stringify(plan.guard.reasons)).toMatch(/this envelope face/);
    expect(crowd?.crowd ?? 0).toBeGreaterThanOrEqual(25);
    await from.vault().restoreTest();
    const sent = await from.send(await from.prepare(plan), { waitLandingMs: 15_000 });
    await checkpoint();
    return sent.claimLink;
  };
  const claim = async (by: typeof all[number], link: string) => {
    await by.vault().restoreTest();
    const r = await by.claim(link, { waitLandingMs: 15_000 });
    await checkpoint();
    return r.credited;
  };
  return { w, wallets, deposits, topUp, checkpoint, peers, envelopes, staticTo, pay, claim };
}

describe('D75 on the simulated pool', () => {
  it('a direct payment delivers face + 2F and a claimed link face + F; each recipient sends on once without other funds; the third hop is a bare face', async () => {
    const t = setup(prepaidParams, ['sender', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7']);
    const { sender, r1, r2, r3, r4, r5, r6, r7 } = t.wallets;
    for (const x of Object.values(t.wallets)) await x.create();
    for (let i = 0; i < 3; i++) await t.topUp(sender, SOL);
    expect(t.deposits).toEqual([[SOL, 0n, 3n * F], [SOL, 0n, 3n * F], [SOL, 0n, 3n * F]]);
    t.peers(SOL + 3n * F);
    await t.checkpoint(3_600);
    expect(t.envelopes(sender)).toEqual([[1, 3n * F], [1, 3n * F], [1, 3n * F]]);
    const env = sender.balance().v2.envelopes!;

    // hop 1: each deposit pays alone (no companion: the two other deposits keep their 3F)
    await t.pay(sender, env[0].id, await t.staticTo(r1), SOL + 2n * F);
    expect(t.envelopes(sender)).toEqual([[1, 3n * F], [1, 3n * F]]);
    const link = await t.pay(sender, env[1].id, { kind: 'claim' }, SOL + 2n * F);
    expect(await t.claim(r2, link!)).toBe(SOL + F);
    expect(t.envelopes(sender)).toEqual([[1, 3n * F]]);
    expect(t.envelopes(r1)).toEqual([[1, 2n * F]]);
    expect(t.envelopes(r2)).toEqual([[1, F]]);
    for (const x of [r1, r2]) expect(x.balance().v2.ready).toBe(x === r1 ? SOL + 2n * F : SOL + F);

    // hop 2, no other funds: the face + 2F recipient sends face + F directly or by link; the face + F one sends the
    // bare face directly; its link would need F more from another note
    const [n1] = r1.balance().v2.envelopes!;
    const [n2] = r2.balance().v2.envelopes!;
    const toR3 = await t.staticTo(r3);
    expect(() => r2.planPayment({ to: { kind: 'claim' }, amountLamports: SOL + F, envelopeNoteId: n2.id })).toThrowError(feeError);
    expect(() => r1.planPayment({ to: toR3, amountLamports: SOL, envelopeNoteId: n1.id })).toThrowError(expect.objectContaining({ code: 'envelope-note' }));
    await t.pay(r1, n1.id, toR3, SOL + F);
    await t.pay(r2, n2.id, await t.staticTo(r4), SOL);
    for (const x of [r1, r2]) {
      expect(x.balance().v2.ready).toBe(0n);
      expect(t.envelopes(x)).toEqual([]);
    }
    expect(t.envelopes(r3)).toEqual([[1, F]]);
    expect(t.envelopes(r4)).toEqual([[1, 0n]]);
    // hop 2 by link from face + 2F: the link holds face + F, its claim leaves the bare face
    await t.pay(sender, env[2].id, await t.staticTo(r5), SOL + 2n * F);
    const [n5] = r5.balance().v2.envelopes!;
    const link5 = await t.pay(r5, n5.id, { kind: 'claim' }, SOL + F);
    expect(await t.claim(r6, link5!)).toBe(SOL);
    expect(t.envelopes(r6)).toEqual([[1, 0n]]);

    // hop 3: face + F sends the bare face; a bare face moves only with other funds, as on a door + F pool
    const [n3] = r3.balance().v2.envelopes!;
    await t.pay(r3, n3.id, await t.staticTo(r7), SOL);
    expect(t.envelopes(r7)).toEqual([[1, 0n]]);
    for (const x of [r4, r6, r7]) {
      const id = x.balance().v2.envelopes![0].id;
      expect(() => x.planPayment({ to: { kind: 'claim' }, amountLamports: SOL + F, envelopeNoteId: id })).toThrowError(feeError);
    }
    const toR6 = await t.staticTo(r6);
    expect(() => r4.planPayment({ to: toR6, amountLamports: SOL, envelopeNoteId: r4.balance().v2.envelopes![0].id })).toThrowError(feeError);
  }, 240_000);

  it('C2: a whole-face withdrawal of received money is not refused as the received amount; it waits, with no time limit, for withdrawals of the same amount', async () => {
    const t = setup(prepaidParams, ['sender', 'r']);
    const { sender, r } = t.wallets;
    for (const x of Object.values(t.wallets)) await x.create();
    await t.topUp(sender, SOL);
    t.peers(SOL + 3n * F);
    await t.checkpoint(3_600);
    const link = await t.pay(sender, sender.balance().v2.envelopes![0].id, { kind: 'claim' }, SOL + 2n * F);
    expect(await t.claim(r, link!)).toBe(SOL + F);
    const exitTo = fresh().toBase58();
    const log: Record<string, unknown> = {};
    // the whole face leaves with no change (1 SOL + F less the fee): not 'exact-exit', held by withdrawals of 1 SOL
    const whole = r.planPayment({ to: { kind: 'address', address: exitTo }, amountLamports: SOL });
    log.whole = { verdict: whole.guard.verdict, exactExit: whole.exactExit ?? null, reasons: codes(whole.guard.reasons) };
    expect(whole.guard.verdict).toBe('hold');
    expect(whole.exactExit ?? null).toBeNull();
    expect(whole.guard.reasons.map(x => x.code)).not.toContain('exact-exit');
    expect(whole.guard.reasons).toContainEqual(expect.objectContaining({ code: 'exit-crowd', blocking: true, detail: expect.stringContaining('of this amount') }));
    const t0 = Date.now();
    await expect(r.withdraw({ address: exitTo, amountLamports: SOL })).rejects.toMatchObject({ name: 'GuardHoldError' });
    expect(Date.now() - t0).toBeLessThan(20_000);
    // 41 withdrawals of another amount release a withdrawal of a standard size, not the whole face
    exitCrowd(t.w.sim, 41, 30_000_000n);
    await t.checkpoint(600);
    const half = r.planPayment({ to: { kind: 'address', address: exitTo }, amountLamports: 500_000_000n });
    expect(half.guard.verdict, JSON.stringify(half.guard.reasons)).toBe('send');
    const still = r.planPayment({ to: { kind: 'address', address: exitTo }, amountLamports: SOL });
    log.afterOtherAmounts = { verdict: still.guard.verdict, crowd: still.guard.crowd, reasons: codes(still.guard.reasons) };
    expect(still.guard.verdict).toBe('hold');
    expect(still.guard.reasons).toContainEqual(expect.objectContaining({ code: 'exit-crowd', blocking: true }));
    // 41 withdrawals of 1 SOL release it; it leaves whole
    exitCrowd(t.w.sim, 41, SOL);
    await t.checkpoint(600);
    const free = r.planPayment({ to: { kind: 'address', address: exitTo }, amountLamports: SOL });
    log.afterSameAmount = { verdict: free.guard.verdict, crowd: free.guard.crowd, reasons: codes(free.guard.reasons) };
    expect(free.guard.verdict, JSON.stringify(free.guard.reasons)).toBe('send');
    await r.vault().restoreTest();
    await r.send(await r.prepare(free), { waitLandingMs: 15_000 });
    await t.checkpoint();
    expect(r.balance().v2.ready).toBe(0n);
    console.log('D75-C2 ' + JSON.stringify(log, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
  }, 240_000);

  it('a door + F pool keeps its rule; after a switch to door + 3F the old notes are read as they are and new deposits carry 3F', async () => {
    const w = world({ params: legacyParams });
    let cap = ENVELOPE_NOTE_CAP;
    const switchable = (c: { params: () => Promise<typeof legacy> }) => ({ ...c, params: async () => ({ ...(await c.params()), C_note: cap }) });
    const a = w.mk({ wrapChain: switchable as never }).wal;
    const b = w.mk({ wrapChain: switchable as never }).wal;
    await a.create();
    await b.create();
    const asked: (bigint | undefined)[] = [];
    const topUp = async (face: bigint) => {
      const payer = fresh(), funder = fresh();
      await a.vault().restoreTest();
      await a.deposit(face, { address: payer.toBase58(), funders: async () => [funder.toBase58()],
        sendDeposit: async (door, xx, _fee, prepaidFee) => { asked.push(prepaidFee); return w.sim.deposit(payer.toBytes(), door + (prepaidFee ?? F), xx, funder.toBytes()); } });
    };
    const checkpoint = async (advance = 0) => {
      w.sim.unixTs += advance;
      w.sim.endEpoch();
      w.setClock(w.sim.unixTs);
      await a.sync();
      await b.sync();
    };
    await topUp(SOL);
    for (let i = 0; i < 25; i++) w.sim.deposit(fresh().toBytes(), SOL + F, new Uint8Array(32).fill(i + 1), fresh().toBytes());
    await checkpoint(3_600);
    expect(asked).toEqual([F]);
    expect(a.balance().v2.envelopes!.map(e => [e.faceSol, e.feeReserve])).toEqual([[1, F]]);
    // the config switches to door + 3F (program upgrade, then P_CNOTE): the old note keeps its F
    cap = PREPAID_ENVELOPE_NOTE_CAP;
    await checkpoint(3_600);
    expect(a.balance().v2.envelopes!.map(e => [e.faceSol, e.feeReserve])).toEqual([[1, F]]);
    await topUp(2n * SOL);
    expect(asked).toEqual([F, 3n * F]);
    for (let i = 0; i < 25; i++) w.sim.deposit(fresh().toBytes(), 2n * SOL + 3n * F, new Uint8Array(32).fill(i + 1), fresh().toBytes());
    await checkpoint(3_600);
    expect(a.balance().v2.envelopes!.map(e => [e.faceSol, e.feeReserve]).sort()).toEqual([[1, F], [2, 3n * F]]);
    // the old note sends the bare face, the new one face + 2F
    const old = a.balance().v2.envelopes!.find(e => e.faceSol === 1)!;
    const to = { kind: 'static' as const, text: (await b.staticAddress()).text };
    expect(() => a.planPayment({ to, amountLamports: SOL + 2n * F, envelopeNoteId: old.id })).toThrowError(expect.objectContaining({ code: 'envelope-note' }));
    const plan = a.planPayment({ to, amountLamports: SOL, envelopeNoteId: old.id });
    expect(plan.guard.verdict, JSON.stringify(plan.guard.reasons)).toBe('send');
    await a.vault().restoreTest();
    await a.send(await a.prepare(plan), { waitLandingMs: 15_000 });
    await checkpoint();
    expect(b.balance().v2.envelopes!.map(e => [e.faceSol, e.feeReserve])).toEqual([[1, 0n]]);
    expect(a.balance().v2.envelopes!.map(e => [e.faceSol, e.feeReserve])).toEqual([[2, 3n * F]]);
  }, 240_000);

  it('a one-time deposit quoted at door + F and resumed after the switch takes door + 3F only from a quote that names it', async () => {
    const w = world({ params: legacyParams });
    let cap = ENVELOPE_NOTE_CAP;
    const switchable = (c: { params: () => Promise<typeof legacy> }) => ({ ...c, params: async () => ({ ...(await c.params()), C_note: cap }) });
    const a = w.mk({ wrapChain: switchable as never }).wal;
    await a.create();
    const funder = fresh();
    const sent: [bigint, bigint | undefined, bigint | undefined][] = [];
    let funded = false;
    let flipDuringCheck = false;
    const keys: OneTimeKeys = {
      fresh: async () => true,
      // the pool switches back while the requote is being verified
      verifyRequote: async () => { if (flipDuringCheck) { cap = ENVELOPE_NOTE_CAP; flipDuringCheck = false; } },
      bind: (key) => ({
        address: key.address, oneTime: { index: key.index }, funders: async () => [funder.toBase58()],
        sendDeposit: async (door, xx, fee, prepaidFee) => {
          if (!funded) throw new Error('the funding stopped part way');
          sent.push([door, fee, prepaidFee]);
          return w.sim.deposit(new PublicKey(key.address).toBytes(), door + (prepaidFee ?? F), xx, funder.toBytes());
        },
      }),
    };
    await a.vault().restoreTest();
    await expect(a.deposit(SOL, { address: fresh().toBase58(), sendDeposit: async () => 'unused', oneTimeKeys: keys })).rejects.toThrow(/part way/);
    const [pending] = a.pendingOneTime();
    expect(pending.door).toBe(SOL);
    cap = PREPAID_ENVELOPE_NOTE_CAP;
    funded = true;
    // the credit changed: refused with the new quote, then refused from an acceptance that does not name it
    const first = await a.resumeOneTime(pending.id, keys).catch((e: unknown) => e);
    expect(first).toMatchObject({ code: 'deposit-quote', quote: { face: SOL, noteValue: SOL + 3n * F, fee: 0n, previousTotal: SOL + F + KAPPA } });
    await expect(a.resumeOneTime(pending.id, keys, { address: pending.address, expectedFee: 0n })).rejects.toMatchObject({ code: 'deposit-quote' });
    await expect(a.resumeOneTime(pending.id, keys, { address: pending.address, expectedFee: 0n, noteValue: SOL + F })).rejects.toMatchObject({ code: 'deposit-quote' });
    // the terms move again during the verification: nothing is signed
    flipDuringCheck = true;
    await expect(a.resumeOneTime(pending.id, keys, { address: pending.address, expectedFee: 0n, noteValue: SOL + 3n * F })).rejects.toMatchObject({ code: 'deposit-quote' });
    expect(sent).toEqual([]);
    cap = PREPAID_ENVELOPE_NOTE_CAP;
    await a.resumeOneTime(pending.id, keys, { address: pending.address, expectedFee: 0n, noteValue: SOL + 3n * F });
    expect(sent).toEqual([[SOL, 0n, 3n * F]]);
    for (let i = 0; i < 25; i++) w.sim.deposit(fresh().toBytes(), SOL + 3n * F, new Uint8Array(32).fill(i + 1), fresh().toBytes());
    w.sim.unixTs += 3_600;
    w.sim.endEpoch();
    w.setClock(w.sim.unixTs);
    await a.sync();
    expect(a.balance().v2.envelopes!.map(e => [e.faceSol, e.feeReserve])).toEqual([[1, 3n * F]]);
  }, 240_000);

  it('a one-time deposit drawn before D76 (its key from the words), quoted at door + F and resumed after the switch, keeps its key and lands only at the terms accepted', async () => {
    const w = world({ params: legacyParams });
    let cap = ENVELOPE_NOTE_CAP;
    const switchable = (c: { params: () => Promise<typeof legacy> }) => ({ ...c, params: async () => ({ ...(await c.params()), C_note: cap }) });
    const a = w.mk({ wrapChain: switchable as never }).wal;
    const { words } = await a.create({ mode: 'recoverable' });
    const ms = msFromWords(words);
    const funder = fresh();
    const bound: { index: bigint; seed: Uint8Array; address: string }[] = [];
    const sent: [string, bigint, bigint | undefined, bigint | undefined][] = [];
    let funded = false;
    const keys: OneTimeKeys = {
      fresh: async () => true,
      verifyRequote: async () => {},
      bind: (key) => {
        bound.push(key);
        return {
          address: key.address, oneTime: { index: key.index }, funders: async () => [funder.toBase58()],
          sendDeposit: async (door, xx, fee, prepaidFee) => {
            if (!funded) throw new Error('the funding stopped part way');
            sent.push([key.address, door, fee, prepaidFee]);
            // the simulated program credits the door plus the credit the signed instruction names
            return w.sim.deposit(new PublicKey(key.address).toBytes(), door + (prepaidFee ?? F), xx, funder.toBytes());
          },
        };
      },
    };
    await a.vault().restoreTest();
    await expect(a.deposit(SOL, { address: fresh().toBase58(), sendDeposit: async () => 'unused', oneTimeKeys: keys })).rejects.toThrow(/part way/);
    const [pending] = a.pendingOneTime();
    expect(pending.door).toBe(SOL);
    // the entry as a version before D76 wrote it: the same index, its key from the words' secret itself, quoted at door + F
    const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
    const legacySeed = depositKeySeed(ms, pending.index);
    const legacyAddress = Keypair.fromSeed(legacySeed).publicKey.toBase58();
    const poolAddress = pending.address;
    expect(legacyAddress).not.toBe(poolAddress);
    await a.vault().update(pending.id, { data: { address: legacyAddress } });
    expect(a.vault().get(pending.id)!.value).toBe((SOL + F).toString());
    cap = PREPAID_ENVELOPE_NOTE_CAP;
    funded = true;
    bound.length = 0;
    // fail closed: the credit changed, so nothing is bound or signed without an acceptance that names the new credit
    // and the key the entry was drawn with (the pool key's address for the same index is another key)
    const first = await a.resumeOneTime(pending.id, keys).catch((e: unknown) => e);
    expect(first).toMatchObject({ code: 'deposit-quote', quote: { face: SOL, noteValue: SOL + 3n * F, fee: 0n, address: legacyAddress, previousTotal: SOL + F + KAPPA } });
    await expect(a.resumeOneTime(pending.id, keys, { address: legacyAddress, expectedFee: 0n })).rejects.toMatchObject({ code: 'deposit-quote' });
    await expect(a.resumeOneTime(pending.id, keys, { address: legacyAddress, expectedFee: 0n, noteValue: SOL + F })).rejects.toMatchObject({ code: 'deposit-quote' });
    await expect(a.resumeOneTime(pending.id, keys, { address: poolAddress, expectedFee: 0n, noteValue: SOL + 3n * F })).rejects.toMatchObject({ code: 'deposit-quote' });
    expect(bound).toEqual([]);
    expect(sent).toEqual([]);
    expect(a.vault().get(pending.id)!.value).toBe((SOL + F).toString());
    // resumed at the accepted terms, under the words key it was drawn with: the entry, the credit asked and the note agree
    await a.resumeOneTime(pending.id, keys, { address: legacyAddress, expectedFee: 0n, noteValue: SOL + 3n * F });
    expect(bound.map(k => [k.index, k.address, hex(k.seed)])).toEqual([[pending.index, legacyAddress, hex(legacySeed)]]);
    expect(sent).toEqual([[legacyAddress, SOL, 0n, 3n * F]]);
    expect(a.vault().get(pending.id)!.value).toBe((SOL + 3n * F).toString());
    for (let i = 0; i < 25; i++) w.sim.deposit(fresh().toBytes(), SOL + 3n * F, new Uint8Array(32).fill(i + 1), fresh().toBytes());
    w.sim.unixTs += 3_600;
    w.sim.endEpoch();
    w.setClock(w.sim.unixTs);
    await a.sync();
    expect(a.balance().v2.envelopes!.map(e => [e.faceSol, e.feeReserve])).toEqual([[1, 3n * F]]);
  }, 240_000);
});
