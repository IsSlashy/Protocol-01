/**
 * Founder decision 2026-12-07: on a fixed-envelope pool a user can always withdraw a note they deposited themselves to
 * their own wallet, after a plain warning (the withdrawal is public and ties the money to them). The path is
 * src/ownDepositExit.ts, applied by the wallet's guard on every check.
 *
 * What these tests pin:
 * - the eligibility rule alone (confirmed, destination the connected wallet or an own deposit wallet, every spent note
 *   an own deposit);
 * - which checks become notices on that path, and which keep blocking (everything that protects the user against
 *   someone else);
 * - on the simulated pool: an own note leaves with the flag, in a pool with no other traffic; the same note is refused
 *   without the flag exactly as before; a foreign address, a received note, a wrong amount and a changed connected
 *   wallet are refused; in a wallet that also received a payment the exit-crowd and the received-amount checks still
 *   hold the withdrawal.
 */
import { describe, expect, it } from 'vitest';
import { F, LAMPORTS_PER_SOL as SOL } from '../src/constants';
import { ENVELOPE_FUNDING_DOORS, PREPAID_ENVELOPE_NOTE_CAP } from '../src/fixedEnvelope';
import type { GuardReason, ReasonCode } from '../src/guard';
import {
  OWN_DEPOSIT_EXIT_NOTICES, ownDepositExitEligible, ownDepositExitRefusal, relaxOwnDepositExit, spendOrigin,
  type OriginEntry, type OwnDepositExitInput,
} from '../src/ownDepositExit';
import { decodeSubmission } from '../src/relayer/submission';
import { exitCrowd, fresh, world } from './world';

const WALLET = 'WalletConnected1111111111111111111111111111';
const DEPOSIT_WALLET = 'DepositWallet111111111111111111111111111111';
const ONE_TIME = 'OneTimeKey1111111111111111111111111111111111';
const FOREIGN = 'SomeoneElse11111111111111111111111111111111';

const codes = (reasons: { code: string; blocking: boolean }[]) => reasons.map(r => `${r.code}${r.blocking ? '!' : ''}`).sort();

describe('the origin of a spent note (pure)', () => {
  const note = (data: Record<string, string>): OriginEntry => ({ id: 'note:aa', type: 'note', data: { kind: '1', publicDeposit: '1', address: DEPOSIT_WALLET, ...data } });
  const deposit = (data: Record<string, string> = {}): OriginEntry => ({ id: 'dep:xx', type: 'deposit', data: { noteId: 'note:aa', address: DEPOSIT_WALLET, ...data } });

  it('a public deposit a wallet signed on this device is a wallet deposit', () => {
    expect(spendOrigin(note({}), [deposit()])).toEqual({ origin: 'wallet-deposit', depositAddress: DEPOSIT_WALLET });
  });

  it('a deposit found again from the words, or made from a one-time key, is an unrecorded deposit', () => {
    expect(spendOrigin(note({ index: '3' }), [])).toEqual({ origin: 'unrecorded-deposit', depositAddress: DEPOSIT_WALLET });
    expect(spendOrigin(note({ address: ONE_TIME }), [deposit({ address: ONE_TIME, otk: '4' })]).origin).toBe('unrecorded-deposit');
    // a deposit entry that names another address, was never sent, or is not the only one for this note: not relied on
    expect(spendOrigin(note({}), [deposit({ address: FOREIGN })]).origin).toBe('unrecorded-deposit');
    expect(spendOrigin(note({}), [deposit({ notSentAt: '1' })]).origin).toBe('unrecorded-deposit');
    expect(spendOrigin(note({}), [deposit(), { ...deposit(), id: 'dep:yy' }]).origin).toBe('unrecorded-deposit');
    expect(spendOrigin(note({}), [{ ...deposit(), type: 'migration' }]).origin).toBe('unrecorded-deposit');
  });

  it('a received payment, a change, a claimed link, a moved v1 note or an unknown entry is never an own deposit', () => {
    const other = { origin: 'other' };
    expect(spendOrigin(undefined, [deposit()])).toEqual(other);
    expect(spendOrigin({ ...note({}), type: 'received' }, [deposit()])).toEqual(other);
    expect(spendOrigin(note({ kind: '0' }), [deposit()])).toEqual(other); // a change or a merge output
    expect(spendOrigin(note({ kind: '0', received: '1' }), [deposit()])).toEqual(other);
    expect(spendOrigin(note({ received: '1' }), [deposit()])).toEqual(other);
    expect(spendOrigin(note({ migrated: '1' }), [deposit()])).toEqual(other);
    expect(spendOrigin(note({ publicDeposit: '' }), [deposit()])).toEqual(other);
    expect(spendOrigin(note({ address: '' }), [deposit()])).toEqual(other);
  });
});

describe('the own-deposit withdrawal rule (pure)', () => {
  const own = { origin: 'wallet-deposit', depositAddress: DEPOSIT_WALLET } as const;
  const base: OwnDepositExitInput = { confirmed: true, destination: DEPOSIT_WALLET, connected: DEPOSIT_WALLET, depositWallets: [DEPOSIT_WALLET], spends: [own] };

  it('an own note goes back to the wallet that deposited it, once confirmed', () => {
    expect(ownDepositExitRefusal(base)).toBeNull();
    expect(ownDepositExitEligible(base)).toBe(true);
    expect(ownDepositExitRefusal({ ...base, connected: WALLET })).toBeNull();
    expect(ownDepositExitRefusal({ ...base, connected: null })).toBeNull();
    expect(ownDepositExitRefusal({ ...base, depositWallets: [] })).toBeNull();
    expect(ownDepositExitRefusal({ ...base, spends: [own, own] })).toBeNull();
  });

  it('never goes to another wallet of the user: that would tie two of their wallets together in public', () => {
    // the connected wallet is not the wallet that deposited
    expect(ownDepositExitRefusal({ ...base, destination: WALLET, connected: WALLET })).toBe('not-own-deposit');
    // another deposit wallet of the same user
    expect(ownDepositExitRefusal({ ...base, destination: WALLET, connected: WALLET, depositWallets: [DEPOSIT_WALLET, WALLET] })).toBe('not-own-deposit');
    // two notes deposited by two wallets never leave together
    expect(ownDepositExitRefusal({ ...base, depositWallets: [DEPOSIT_WALLET, WALLET], spends: [own, { origin: 'wallet-deposit', depositAddress: WALLET }] })).toBe('not-own-deposit');
    expect(ownDepositExitRefusal({ ...base, spends: [{ origin: 'wallet-deposit' }] })).toBe('not-own-deposit');
  });

  it('is refused without the confirmation', () => {
    expect(ownDepositExitRefusal({ ...base, confirmed: false })).toBe('not-confirmed');
    expect(ownDepositExitRefusal({ ...base, confirmed: 'yes' as unknown as boolean })).toBe('not-confirmed');
    expect(ownDepositExitEligible({ ...base, confirmed: false })).toBe(false);
  });

  it('is refused to a foreign address, or with no destination or no connected wallet', () => {
    expect(ownDepositExitRefusal({ ...base, destination: FOREIGN })).toBe('foreign-destination');
    expect(ownDepositExitRefusal({ ...base, destination: WALLET, connected: null, depositWallets: [] })).toBe('foreign-destination');
    expect(ownDepositExitRefusal({ ...base, destination: undefined })).toBe('no-destination');
    expect(ownDepositExitRefusal({ ...base, destination: '' })).toBe('no-destination');
    expect(ownDepositExitRefusal({ ...base, destination: undefined, connected: null })).toBe('no-destination');
  });

  it('is refused when one spent note is not an own deposit, or when nothing is spent', () => {
    expect(ownDepositExitRefusal({ ...base, spends: [] })).toBe('no-spend');
    expect(ownDepositExitRefusal({ ...base, spends: [{ origin: 'other' }] })).toBe('not-own-deposit');
    expect(ownDepositExitRefusal({ ...base, spends: [own, { origin: 'other' }] })).toBe('not-own-deposit');
    expect(ownDepositExitRefusal({ ...base, spends: [{ origin: 'other', depositAddress: DEPOSIT_WALLET }] })).toBe('not-own-deposit');
  });

  it('an unrecorded deposit only goes back to the address that signed it', () => {
    const found = { origin: 'unrecorded-deposit', depositAddress: ONE_TIME } as const;
    const wallets = [DEPOSIT_WALLET, ONE_TIME];
    expect(ownDepositExitRefusal({ ...base, destination: WALLET, connected: WALLET, depositWallets: wallets, spends: [found] })).toBe('not-own-deposit');
    expect(ownDepositExitRefusal({ ...base, depositWallets: wallets, destination: DEPOSIT_WALLET, spends: [found] })).toBe('not-own-deposit');
    expect(ownDepositExitRefusal({ ...base, depositWallets: wallets, destination: ONE_TIME, spends: [found] })).toBeNull();
    expect(ownDepositExitRefusal({ ...base, connected: ONE_TIME, destination: ONE_TIME, depositWallets: [], spends: [found] })).toBeNull();
    expect(ownDepositExitRefusal({ ...base, spends: [{ origin: 'unrecorded-deposit' }] })).toBe('not-own-deposit');
  });
});

describe('the checks that become notices on the own-deposit path (pure)', () => {
  const all: ReasonCode[] = ['crowd', 'timing', 'top-up-sum', 'top-up-combo', 'exchange-inflow', 'payee-edge', 'recurrence', 'fiat-clock', 'young-note', 'exit-crowd', 'self-link', 'funders-unknown', 'exact-exit', 'request-time', 'guard-data'];
  const blocking = (): GuardReason[] => all.map(code => ({ code, blocking: true, detail: code }));

  it('only the checks of the user\'s own deposit-to-withdrawal link stop blocking; the others block as before', () => {
    expect([...OWN_DEPOSIT_EXIT_NOTICES].sort()).toEqual(['crowd', 'funders-unknown', 'payee-edge', 'recurrence', 'self-link', 'timing', 'top-up-combo', 'top-up-sum']);
    const kept = ['exact-exit!', 'exchange-inflow!', 'exit-crowd!', 'fiat-clock!', 'guard-data!', 'request-time!', 'young-note!'];
    const relaxed = OWN_DEPOSIT_EXIT_NOTICES.map(String);
    expect(codes(relaxOwnDepositExit(blocking(), 'equals-received'))).toEqual([...kept, ...relaxed].sort());
    expect(codes(relaxOwnDepositExit(blocking(), null))).toEqual([...kept, ...relaxed].sort());
    // an amount that is merely not a standard size tells the deposit it comes from, which the user accepted
    expect(codes(relaxOwnDepositExit(blocking(), 'not-standard'))).toEqual([...kept.filter(c => c !== 'exact-exit!'), 'exact-exit', ...relaxed].sort());
  });

  it('copies: the reasons it was given are left as they were, and a notice stays a notice', () => {
    const given = blocking();
    relaxOwnDepositExit(given, 'not-standard');
    expect(given.every(r => r.blocking)).toBe(true);
    const notice: GuardReason = { code: 'exit-crowd', blocking: false, detail: '' };
    expect(relaxOwnDepositExit([notice], null)).toEqual([notice]);
  });
});

const params = { C_note: PREPAID_ENVELOPE_NOTE_CAP, claimsOn: true, doors: [...ENVELOPE_FUNDING_DOORS], depositFeeBps: 0n };

function setup() {
  const w = world({ params });
  const submitted: Uint8Array[] = [];
  const a = w.mk({ wrapRelayer: r => ({ ...r, submit: async (body) => { submitted.push(body); return r.submit(body); } }) });
  const b = w.mk();
  const all = [a.wal, b.wal];
  /** one door + 3F deposit signed by `payer`, a wallet whose funder the wallet could read */
  const topUp = async (wallet: typeof a.wal, payer = fresh(), face = SOL) => {
    const funder = fresh();
    await wallet.vault().restoreTest();
    await wallet.deposit(face, { address: payer.toBase58(), funders: async () => [funder.toBase58()],
      sendDeposit: async (door, x, _fee, prepaid) => w.sim.deposit(payer.toBytes(), door + (prepaid ?? F), x, funder.toBytes()) });
    return payer;
  };
  const checkpoint = async (advance = 0) => {
    w.sim.unixTs += advance;
    w.sim.endEpoch();
    w.setClock(w.sim.unixTs);
    for (const x of all) await x.sync();
  };
  return { w, a, b, submitted, topUp, checkpoint };
}

describe('the own-deposit withdrawal on the simulated pool', () => {
  it('an own note leaves to the wallet that deposited it with the flag in an empty pool; without it, to a foreign address, to another wallet of the user or with another amount, it does not', async () => {
    const { w, a, b, submitted, topUp, checkpoint } = setup();
    await a.wal.create();
    await b.wal.create();
    const mine = fresh();
    await topUp(a.wal, mine);
    await topUp(a.wal, mine);
    await checkpoint(3_600);
    const me = mine.toBase58();
    const amount = SOL + 2n * F; // the whole note (1 SOL + 3F) less the fee
    const to = { kind: 'address' as const, address: me };

    // no connected wallet: the inventory reads as before, and the flag alone opens nothing
    expect(a.wal.balance().v2.envelopes).toEqual([{ id: expect.any(String), faceSol: 1, feeReserve: 3n * F }, { id: expect.any(String), faceSol: 1, feeReserve: 3n * F }]);
    const [n1, n2] = a.wal.balance().v2.envelopes!;
    const other = fresh().toBase58();
    expect(() => a.wal.planPayment({ to: { kind: 'address', address: other }, amountLamports: amount, envelopeNoteId: n1.id, confirmOwnDepositExit: true })).toThrowError(expect.objectContaining({ code: 'own-deposit-exit' }));
    a.wal.connect(me);
    expect(a.wal.balance().v2.envelopes).toEqual([{ ...n1, ownDepositExit: true }, { ...n2, ownDepositExit: true }]);

    // without the flag nothing changed: a note cannot be picked for a withdrawal, and the withdrawal back to the
    // deposit wallet is held with no override
    expect(() => a.wal.planPayment({ to, amountLamports: amount, envelopeNoteId: n1.id })).toThrowError(expect.objectContaining({ code: 'envelope-note' }));
    expect(() => a.wal.planPayment({ to, amountLamports: amount, envelopeNoteId: n1.id, confirmOwnDepositExit: false })).toThrowError(expect.objectContaining({ code: 'envelope-note' }));
    const plain = a.wal.planPayment({ to, amountLamports: amount });
    expect(plain.guard.verdict).toBe('hold');
    expect(plain.guard.ownDepositExit).toBeUndefined();
    expect(plain.ownDepositExit).toBeUndefined();
    expect(codes(plain.guard.reasons)).toEqual(expect.arrayContaining(['crowd!', 'timing!', 'payee-edge!', 'self-link!', 'exact-exit!']));
    await expect(a.wal.prepare(plain, { confirmSelfLink: true, confirmExactExit: true })).rejects.toMatchObject({ name: 'GuardHoldError' });

    // with the flag: refused to a foreign address, with an amount that is not the whole note, for an unknown note
    for (const bad of [
      { to: { kind: 'address' as const, address: other }, amountLamports: amount, envelopeNoteId: n1.id },
      { to, amountLamports: SOL, envelopeNoteId: n1.id },
      { to, amountLamports: amount },
    ]) expect(() => a.wal.planPayment({ ...bad, confirmOwnDepositExit: true })).toThrowError(expect.objectContaining({ code: 'own-deposit-exit' }));
    expect(() => a.wal.planPayment({ to, amountLamports: amount, envelopeNoteId: 'note:none', confirmOwnDepositExit: true })).toThrowError(expect.objectContaining({ code: 'envelope-note' }));
    expect(() => a.wal.planPayment({ to: { kind: 'claim' }, amountLamports: amount, envelopeNoteId: n1.id, confirmOwnDepositExit: true })).toThrowError(expect.objectContaining({ code: 'own-deposit-exit' }));

    // with the flag, the same checks are there and none blocks
    const plan = a.wal.planPayment({ to, amountLamports: amount, envelopeNoteId: n1.id, confirmOwnDepositExit: true });
    expect(plan.guard.verdict, JSON.stringify(plan.guard.reasons)).toBe('send');
    expect(plan.guard.ownDepositExit).toBe(true);
    expect(plan.ownDepositExit).toBe(true);
    expect(plan.abandonLamports).toBe(0n);
    expect(plan.guard.reasons.some(r => r.blocking)).toBe(false);
    expect(codes(plan.guard.reasons)).toEqual(expect.arrayContaining(['crowd', 'timing', 'payee-edge', 'self-link', 'exact-exit']));

    // another wallet of the user's, connected: the note is not offered to it and the plan is refused, because the money
    // only goes back to the wallet that deposited it (two wallets of the user are never tied together in public)
    const second = fresh().toBase58();
    a.wal.connect(second);
    expect(a.wal.balance().v2.envelopes).toEqual([n1, n2]);
    expect(() => a.wal.planPayment({ to: { kind: 'address', address: second }, amountLamports: amount, envelopeNoteId: n2.id, confirmOwnDepositExit: true })).toThrowError(expect.objectContaining({ code: 'own-deposit-exit' }));
    expect(a.events.some(e => e.kind === 'proofStarted' || e.kind === 'transactionSent')).toBe(false);
    a.wal.connect(me);

    // the rule is asked again at every check, from the vault of that moment: a planned withdrawal whose note no longer
    // reads as an own deposit is held before any proof starts
    const stale = a.wal.planPayment({ to, amountLamports: amount, envelopeNoteId: n2.id, confirmOwnDepositExit: true });
    expect(stale.guard.verdict).toBe('send');
    const entry = a.wal.vault().get(n2.id)!;
    entry.data.address = second; // the note now reads as deposited by another wallet than the destination
    await expect(a.wal.prepare(stale)).rejects.toMatchObject({ name: 'GuardHoldError' });
    entry.data.address = me;
    expect(a.events.some(e => e.kind === 'proofStarted' || e.kind === 'transactionSent')).toBe(false);

    // it leaves: one whole note, to the connected wallet
    await a.wal.vault().restoreTest();
    await a.wal.send(await a.wal.prepare(plan), { waitLandingMs: 15_000 });
    expect(submitted).toHaveLength(1);
    expect(Buffer.from(decodeSubmission(submitted[0]).recipient)).toEqual(Buffer.from(mine.toBytes()));
    await checkpoint();
    expect(a.wal.balance().v2.envelopes).toEqual([{ ...n2, ownDepositExit: true }]);
    expect(a.wal.balance().v2.ready).toBe(SOL + 3n * F);

    // a second own note to the same wallet: the reused destination is a notice on this path, and blocks without it
    const again = a.wal.planPayment({ to, amountLamports: amount, envelopeNoteId: n2.id, confirmOwnDepositExit: true });
    expect(again.guard.verdict, JSON.stringify(again.guard.reasons)).toBe('send');
    expect(codes(again.guard.reasons)).toContain('recurrence');
    expect(codes(a.wal.planPayment({ to, amountLamports: amount }).guard.reasons)).toContain('recurrence!');
    expect(w.sim.landed).toHaveLength(1);
  }, 240_000);

  it('a received note never takes the path, and in a wallet that received a payment the own note still waits for the checks that protect against the payer', async () => {
    const { w, a, b, topUp, checkpoint } = setup();
    await a.wal.create();
    await b.wal.create();
    const mine = await topUp(a.wal);
    await topUp(b.wal);
    await checkpoint(3_600);
    const me = mine.toBase58();
    a.wal.connect(me);
    const [own] = a.wal.balance().v2.envelopes!;
    expect(own.ownDepositExit).toBe(true);

    // b pays a directly: a now holds a received note of 1 SOL + 2F beside its own deposit
    await a.wal.vault().restoreTest();
    const pay = b.wal.planPayment({ to: { kind: 'static', text: (await a.wal.staticAddress()).text }, amountLamports: SOL + 2n * F, envelopeNoteId: b.wal.balance().v2.envelopes![0].id });
    expect(pay.guard.verdict, JSON.stringify(pay.guard.reasons)).toBe('send');
    await b.wal.vault().restoreTest();
    await b.wal.send(await b.wal.prepare(pay), { waitLandingMs: 15_000 });
    await checkpoint(600);
    const notes = a.wal.balance().v2.envelopes!;
    expect(notes).toHaveLength(2);
    const received = notes.find(n => n.id !== own.id)!;
    expect(received).toEqual({ id: received.id, faceSol: 1, feeReserve: 2n * F });
    expect(notes.find(n => n.id === own.id)).toEqual(own);

    // the received note: refused on the path, whatever the destination
    const to = { kind: 'address' as const, address: me };
    expect(() => a.wal.planPayment({ to, amountLamports: received.feeReserve + SOL - F, envelopeNoteId: received.id, confirmOwnDepositExit: true })).toThrowError(expect.objectContaining({ code: 'own-deposit-exit', message: expect.stringContaining('not-own-deposit') }));
    // and its withdrawal keeps every check it had: held by the exit crowd, by the address and by the deposit crowd
    const plain = a.wal.planPayment({ to, amountLamports: SOL });
    expect(plain.guard.verdict).toBe('hold');
    expect(plain.guard.ownDepositExit).toBeUndefined();
    expect(codes(plain.guard.reasons)).toEqual(expect.arrayContaining(['exit-crowd!', 'self-link!', 'payee-edge!', 'crowd!']));
    const away = a.wal.planPayment({ to: { kind: 'address', address: fresh().toBase58() }, amountLamports: SOL });
    expect(codes(away.guard.reasons)).toEqual(expect.arrayContaining(['exit-crowd!', 'crowd!']));

    // the own note on the path: its own-link checks are notices, but the payer's view still holds it: no withdrawal to
    // other wallets landed since the payment arrived, and the amount equals the payment received
    const amount = SOL + 2n * F;
    const held = a.wal.planPayment({ to, amountLamports: amount, envelopeNoteId: own.id, confirmOwnDepositExit: true });
    expect(held.guard.verdict).toBe('hold');
    expect(held.guard.ownDepositExit).toBe(true);
    expect(codes(held.guard.reasons)).toEqual(expect.arrayContaining(['exit-crowd!', 'exact-exit!', 'self-link', 'payee-edge', 'crowd', 'timing']));
    expect(held.exactExit).toBe('equals-received');
    await expect(a.wal.prepare(held)).rejects.toMatchObject({ name: 'GuardHoldError' });
    expect(a.events.some(e => e.kind === 'proofStarted' || e.kind === 'transactionSent')).toBe(false);

    // enough withdrawals to other wallets release the exit crowd, as for any withdrawal; the received amount still blocks
    exitCrowd(w.sim, 41, amount);
    await checkpoint(600);
    const later = a.wal.planPayment({ to, amountLamports: amount, envelopeNoteId: own.id, confirmOwnDepositExit: true });
    expect(codes(later.guard.reasons)).toEqual(expect.arrayContaining(['exit-crowd', 'exact-exit!']));
    expect(later.guard.verdict).toBe('hold');
  }, 240_000);
});
