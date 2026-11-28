import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOLD_FORCE_ACK } from '@protocol-01/pool-core';
import { FORCE_REASON } from '@/lib/pay-v2/hold';
import { requestSighted, resetRequestSights, seeRequest } from '@/lib/pay-v2/requestSight';
import { scheduleSend, type ScheduleState } from '@/lib/pay-v2/scheduled';
import { recordOf, sameDecision, sendMoved, type GuardDecisionRecord } from '@/lib/v2/live/adapter';
import type { GuardVerdict, HoldView, PaymentPlan, Payee, StyxWalletView } from '@/lib/pay-v2/core';

/**
 * The hold lane's repair round of 2026-11-19, the web's own logic: the first sight of a request kept with no balance
 * open (security review M1), a scheduled send's confirmation used for one look (security L1, correctness L9), a
 * forced payout to an address paid before (security H1), the send of a moved v1 note under the hold (correctness M1)
 * and the device's flow record (security L3).
 */

const view = (o: Partial<HoldView> = {}): HoldView => ({ state: 'held', others: 7, of: 40, held: 1, afterRequest: false, ...o });
const guard = (o: Partial<GuardVerdict> = {}): GuardVerdict => ({ verdict: 'hold', crowd: 3, threshold: 20, reasons: [], waitSeconds: null, youngNote: false, ...o });
const HELD = guard({ hold: view({ others: 5 }) });
const SEND = guard({ verdict: 'send', waitSeconds: 0, hold: view({ state: 'ready', others: 40, held: 0 }) });
const signer = { address: 'A', sendDeposit: vi.fn(async () => 'sig') };
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

function schedWallet(guards: (GuardVerdict | 'insufficient')[]) {
  const listeners = new Set<(e: { kind: string }) => void>();
  const order: string[] = [];
  let n = 0;
  const w = {
    order,
    balance: vi.fn(() => ({ totalLamports: 0n, v1: { notes: [], lamports: 0n }, v2: { ready: 0n, maturing: [], lamports: 0n }, backup: { backedLamports: 0n, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false } })),
    poolParams: vi.fn(),
    planPayment: vi.fn((o: { to: Payee; amountLamports: bigint; requestSeenAt?: number }) => {
      order.push('plan');
      const g = guards.length > 1 ? guards.shift()! : guards[0];
      if (g === 'insufficient') throw Object.assign(new Error('insufficient'), { code: 'insufficient' });
      return { id: `pay:${++n}`, route: { route: 'v2' }, amount: o.amountLamports, to: o.to, guard: g, fee: 1n, abandonLamports: 0n } as PaymentPlan;
    }),
    prepare: vi.fn(async (p: PaymentPlan, o?: { forceHeld?: unknown }) => {
      order.push(o?.forceHeld ? 'prepare-forced' : 'prepare');
      const forced = o?.forceHeld ? { ...p, guard: { ...p.guard, verdict: 'send' as const, forced: true, notice: true } } : p;
      return { plan: forced, proofStartedAt: 1, cancel: vi.fn() };
    }),
    send: vi.fn(async () => (order.push('send'), { planId: 'x', attempts: 1, slot: 9n })),
    withdraw: vi.fn(async (o: { address: string; amountLamports: bigint; forceHeld?: unknown; signal?: AbortSignal; onHold?: (h: { leavesBy: number }) => void }) => (order.push(`withdraw ${o.address}`), { planId: 'x', attempts: 1, slot: 11n })),
    createRequest: vi.fn(),
    deposit: vi.fn(async () => (order.push('deposit'), 'sig')),
    requestSeen: vi.fn((_text: string, at?: number) => (order.push('requestSeen'), at ?? 1_000)),
    // a core with the hold on money just added (D65's refusal of a deposit for a request is asked on that ground)
    moneyHold: vi.fn(() => view()),
    on: vi.fn((l: (e: { kind: string }) => void) => (listeners.add(l), () => listeners.delete(l))),
    emit: () => [...listeners].forEach((l) => l({ kind: 'noteReady' })),
  };
  return w as unknown as StyxWalletView & typeof w;
}

beforeEach(() => resetRequestSights());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the first sight of a request with no balance open (security review M1)', () => {
  const stored = () => localStorage.getItem('p01-v2-request-sights');

  it('the page keeps the earliest sight, by a salted hash: never the request, and another device salt gives another name', () => {
    const text = 'styx-request-text-AAAA-1234567890';
    expect(requestSighted(text, 1_000)).toBe(1_000);
    expect(requestSighted(text, 5_000)).toBe(1_000);
    expect(requestSighted(` ${text}\n`, 6_000)).toBe(1_000);
    const raw = stored()!;
    expect(raw).not.toContain('AAAA');
    expect(raw).not.toContain(text);
    const a = JSON.parse(raw) as { salt: string; seen: Record<string, number> };
    expect(a.salt).toMatch(/^[0-9a-f]{32}$/);
    expect(Object.entries(a.seen)).toEqual([[expect.stringMatching(/^[0-9a-f]{24}$/), 1_000]]);
    resetRequestSights();
    requestSighted(text, 1_000);
    const b = JSON.parse(stored()!) as { salt: string; seen: Record<string, number> };
    expect(b.salt).not.toBe(a.salt);
    expect(Object.keys(b.seen)).not.toEqual(Object.keys(a.seen));
  });

  it('at most 32 sights, none past 60 days: the oldest go first', () => {
    for (let i = 0; i < 40; i++) requestSighted(`r-${i}`, 1_000 + i);
    expect(Object.keys((JSON.parse(stored()!) as { seen: object }).seen)).toHaveLength(32);
    // the newest 32 are kept
    expect(requestSighted('r-39', 9_000)).toBe(1_039);
    expect(requestSighted('r-0', 9_000)).toBe(9_000);
    const later = 9_000 + 61 * 86_400;
    requestSighted('much-later', later);
    expect(Object.keys((JSON.parse(stored()!) as { seen: object }).seen)).toHaveLength(1);
  });

  it('a balance that opens later is told the first sight, and the page then forgets it', () => {
    const text = 'the-request';
    // /pay, then /app with no balance, then a locked balance (requestSeen throws): three sights, one moment
    expect(seeRequest(null, text, { nowSeconds: 1_000 })).toBe(1_000);
    expect(seeRequest(undefined, text, { nowSeconds: 2_000 })).toBe(1_000);
    const locked = { requestSeen: vi.fn(() => { throw new Error('locked'); }) } as unknown as StyxWalletView;
    expect(seeRequest(locked, text, { nowSeconds: 3_000 })).toBe(1_000);
    expect(stored()).not.toBeNull();
    // hours later the balance is open: it gets the page's first sight, not "now"
    const open = { requestSeen: vi.fn((_t: string, at?: number) => at ?? 99_999) } as unknown as StyxWalletView & { requestSeen: ReturnType<typeof vi.fn> };
    expect(seeRequest(open, text, { nowSeconds: 50_000 })).toBe(1_000);
    expect(open.requestSeen).toHaveBeenCalledWith(text, 1_000);
    expect(stored()).toBeNull();
    // from then on the wallet's own record answers, and the page writes nothing
    open.requestSeen.mockImplementation(() => 1_000);
    expect(seeRequest(open, text, { nowSeconds: 60_000 })).toBe(1_000);
    expect(open.requestSeen).toHaveBeenLastCalledWith(text);
    expect(stored()).toBeNull();
  });

  it('a partner\'s tab: every request it shows in one page counts from the first one, for that partner alone', () => {
    const open = { requestSeen: vi.fn((_t: string, at?: number) => at ?? 99_999) } as unknown as StyxWalletView & { requestSeen: ReturnType<typeof vi.fn> };
    expect(seeRequest(open, 'r1', { group: 'partner:Shop', nowSeconds: 1_000 })).toBe(1_000);
    // the frame hands over another request an hour later: seen when the first one was
    expect(seeRequest(open, 'r2', { group: 'partner:Shop', nowSeconds: 4_600 })).toBe(1_000);
    expect(open.requestSeen).toHaveBeenLastCalledWith('r2', 1_000);
    // another partner starts from its own first request; a request with no partner from now
    expect(seeRequest(open, 'r3', { group: 'partner:Other', nowSeconds: 4_700 })).toBe(4_700);
    seeRequest(open, 'r4', { nowSeconds: 4_800 });
    expect(open.requestSeen).toHaveBeenLastCalledWith('r4');
  });

  it('storage that refuses (a private window) keeps the sight for the page\'s life and breaks nothing', () => {
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
    expect(requestSighted('x', 1_000)).toBe(1_000);
    expect(requestSighted('x', 2_000)).toBe(1_000);
    expect(set).toHaveBeenCalled();
  });

  it('the scheduled send hands the page\'s first sight to the wallet before it plans, and plans with it', async () => {
    requestSighted('req-text', 1_234);
    const w = schedWallet([HELD]);
    const run = scheduleSend({ wallet: w, signer, to: { kind: 'request', text: 'req-text' }, amountLamports: 5n, pieces: [], onState: () => {}, recheckMs: 3_600_000 });
    await flush();
    expect(w.requestSeen).toHaveBeenCalledWith('req-text', 1_234);
    expect(w.order.slice(0, 2)).toEqual(['requestSeen', 'plan']);
    expect(w.planPayment.mock.calls[0][0]).toMatchObject({ requestSeenAt: 1_234 });
    run.cancel();
    await run.done;
  });

  it('D65 (open, the interim): a send that would deposit for a request stops before anything is seen, deposited or planned', async () => {
    requestSighted('req-text', 1_234);
    const w = schedWallet([HELD]);
    const states: ScheduleState[] = [];
    await scheduleSend({ wallet: w, signer, to: { kind: 'request', text: 'req-text' }, amountLamports: 5n, pieces: [10n], onState: (s) => states.push(s), recheckMs: 3_600_000 }).done;
    expect(w.order).toEqual([]);
    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({ phase: 'failed', deposited: false, error: { code: 'money-after-request' } });
    // a move pays the caller's own request: not this rule's business, it deposits and waits as before
    const m = schedWallet([HELD]);
    const run = scheduleSend({ wallet: m, signer, to: { kind: 'request', text: 'mine' }, amountLamports: 5n, pieces: [10n], ownMove: true, onState: () => {}, recheckMs: 3_600_000 });
    await flush();
    expect(m.order.slice(0, 2)).toEqual(['deposit', 'plan']);
    run.cancel();
    await run.done;
  });

  it('D65 (open, the interim): the queue refuses on the same ground as the Send card and the pair tab, a wallet that holds money just added (moneyHold); a core with no hold (no moneyHold) deposits for the request those screens offered, and it leaves', async () => {
    const REQ: Payee = { kind: 'request', text: 'req-text' };
    // a wallet with the hold: refused before anything is seen, deposited or planned (its guard would send at once, so
    // a queue that did not refuse ends 'sent' here instead of waiting out the test)
    const held = schedWallet([SEND]);
    Object.assign(held, { moneyHold: vi.fn(() => view()) });
    const s1: ScheduleState[] = [];
    await scheduleSend({ wallet: held, signer, to: REQ, amountLamports: 5n, pieces: [10n], onState: (s) => s1.push(s), recheckMs: 3_600_000 }).done;
    expect(held.order).toEqual([]);
    expect(s1.at(-1)).toMatchObject({ phase: 'failed', deposited: false, error: { code: 'money-after-request' } });
    // a core with no hold has no request rule (D47 is the hold's): the Send card shows the deposit and its button
    // (oneGoRequest needs moneyHold), so the queue makes that deposit, plans after it and sends
    const old = schedWallet([SEND]);
    delete (old as { moneyHold?: unknown }).moneyHold;
    const s2: ScheduleState[] = [];
    await scheduleSend({ wallet: old, signer, to: REQ, amountLamports: 5n, pieces: [10n], onState: (s) => s2.push(s), recheckMs: 3_600_000 }).done;
    expect(old.order).toEqual(['requestSeen', 'deposit', 'plan', 'prepare', 'send']);
    expect(s2.map((s) => s.phase)).toEqual(['depositing', 'leaving', 'sent']);
  });
});

describe('a scheduled send\'s confirmation is for its next look only (security L1, correctness L9)', () => {
  it('a confirmation given while the send cannot even be planned is gone after that look: held later, it waits and asks again (the user\'s own withdrawal, D64)', async () => {
    vi.useFakeTimers();
    const OWN = guard({ hold: view({ others: 5 }), ownExit: 'own' });
    const w = schedWallet([OWN, 'insufficient', OWN, OWN]);
    const states: ScheduleState[] = [];
    const run = scheduleSend({ wallet: w, signer, to: { kind: 'address', address: 'MINE' }, amountLamports: 5n, pieces: [], onState: (s) => states.push(s), recheckMs: 30_000 });
    await flush();
    expect(states.at(-1)).toMatchObject({ phase: 'waiting', reason: 'hold' });
    // the user confirms; the look it wakes finds the balance short (a new deposit is on its way): nothing to force
    run.forceNow(HOLD_FORCE_ACK, 'scheduled');
    await flush();
    expect(states.at(-1)).toMatchObject({ phase: 'waiting', reason: 'deposit' });
    // minutes or days later it is held again, under another hold than the dialog showed: no forced send
    await vi.advanceTimersByTimeAsync(5 * 30_000);
    expect(w.planPayment.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(w.prepare).not.toHaveBeenCalled();
    expect(w.send).not.toHaveBeenCalled();
    expect(states.at(-1)).toMatchObject({ phase: 'waiting', reason: 'hold' });
    // a new confirmation, for the look it wakes: it leaves, forced, with that plan's id
    run.forceNow(HOLD_FORCE_ACK, 'scheduled');
    await run.done;
    const [planned, opt] = w.prepare.mock.calls[0] as unknown as [PaymentPlan, { forceHeld: { planId: string; reason: string } }];
    expect(opt.forceHeld).toEqual({ ack: HOLD_FORCE_ACK, planId: planned.id, reason: FORCE_REASON.scheduled });
    expect(w.send).toHaveBeenCalledTimes(1);
  });

  it('a hold that ended by the look the confirmation wakes: sent unforced, and the confirmation does not live on', async () => {
    const w = schedWallet([HELD, SEND]);
    const run = scheduleSend({ wallet: w, signer, to: { kind: 'static', text: 's' }, amountLamports: 5n, pieces: [], onState: () => {}, recheckMs: 3_600_000 });
    await flush();
    run.forceNow(HOLD_FORCE_ACK, 'scheduled');
    await run.done;
    expect(w.order.filter((x) => x.startsWith('prepare'))).toEqual(['prepare']);
  });
});

describe('a payout to an address paid before, from a scheduled send (security H1; D64 with D61: never forced)', () => {
  const LINKED = guard({ hold: view({ others: 5 }), ownExit: 'linked', exitHeld: true });
  const to: Payee = { kind: 'address', address: 'SHOP' };

  it('the ticked sentence forces nothing: no withdrawal, nothing prepared; it keeps waiting with the hold', async () => {
    const w = schedWallet([LINKED]);
    const states: ScheduleState[] = [];
    const run = scheduleSend({ wallet: w, signer, to, amountLamports: 5n, pieces: [], onState: (s) => states.push(s), recheckMs: 3_600_000 });
    await flush();
    run.forceNow(HOLD_FORCE_ACK, 'scheduled');
    await flush();
    expect(w.withdraw).not.toHaveBeenCalled();
    expect(w.prepare).not.toHaveBeenCalled();
    expect(states.at(-1)).toMatchObject({ phase: 'waiting', reason: 'hold', ownExit: 'linked' });
    run.cancel();
    await run.done;
    expect(states.at(-1)).toMatchObject({ phase: 'cancelled' });
  });

  it('not forced, it waits like any held payment; Cancel ends it with nothing sent', async () => {
    const w = schedWallet([LINKED]);
    const states: ScheduleState[] = [];
    const run = scheduleSend({ wallet: w, signer, to, amountLamports: 5n, pieces: [], onState: (s) => states.push(s), recheckMs: 3_600_000 });
    await flush();
    expect(states.at(-1)).toMatchObject({ phase: 'waiting', reason: 'hold' });
    expect(w.withdraw).not.toHaveBeenCalled();
    run.cancel();
    await run.done;
    expect(states.at(-1)).toMatchObject({ phase: 'cancelled' });
    expect(w.send).not.toHaveBeenCalled();
  });
});

describe('D50: the user\'s own withdrawal left to wait under the hold, from a scheduled send', () => {
  const READY = view({ state: 'ready', others: 40, held: 0 });
  const OWN_HELD = guard({ hold: view({ others: 5 }), ownExit: 'own', exitHeld: true });
  // the hold is over; the exit guard of point 84 holds it (few others entered or withdrew)
  const OWN_EXIT_GUARD = guard({ hold: READY, ownExit: 'own', waitSeconds: 700 });
  const OWN_SENDS = guard({ verdict: 'send', waitSeconds: 0, hold: READY, ownExit: 'own' });
  const to: Payee = { kind: 'address', address: 'MINE' };
  /** the send's end, or 1.5 s (then it is stopped): a send that would wait for ever fails an assertion, not a timeout */
  const ended = (run: { done: Promise<void>; cancel(): void }) => Promise.race([run.done, new Promise<void>((r) => setTimeout(r, 1_500))]).finally(() => run.cancel());

  it('held by the hold: it waits with the hold line and no wait in seconds, however long; no withdrawal, no time limit', async () => {
    vi.useFakeTimers();
    const w = schedWallet([OWN_HELD]);
    const states: ScheduleState[] = [];
    const run = scheduleSend({ wallet: w, signer, to, amountLamports: 5n, pieces: [], onState: (s) => states.push(s), recheckMs: 30_000 });
    await flush();
    await vi.advanceTimersByTimeAsync(24 * 3_600_000);
    expect(w.planPayment.mock.calls.length).toBeGreaterThan(100);
    expect(states.every((s) => s.phase === 'waiting' && s.reason === 'hold' && s.waitSeconds === null)).toBe(true);
    expect(w.withdraw).not.toHaveBeenCalled();
    expect(w.prepare).not.toHaveBeenCalled();
    run.cancel();
    await run.done;
  });

  it('the hold is over and the exit guard holds it: it leaves through the core\'s withdrawal (the one that draws the time limit), with the warnings the user accepted, and not as a forced send', async () => {
    const w = schedWallet([OWN_HELD, OWN_EXIT_GUARD]);
    const states: ScheduleState[] = [];
    w.withdraw.mockImplementationOnce(async (o) => {
      o.onHold?.({ leavesBy: Math.floor(Date.now() / 1000) + 600 });
      return { planId: 'x', attempts: 1, slot: 12n };
    });
    const run = scheduleSend({ wallet: w, signer, to, amountLamports: 5n, pieces: [], onState: (s) => states.push(s), recheckMs: 5, confirm: { self: true, exact: true } });
    await ended(run);
    expect(w.withdraw).toHaveBeenCalledTimes(1);
    const arg = w.withdraw.mock.calls[0][0] as Record<string, unknown>;
    expect(arg).toMatchObject({ address: 'MINE', amountLamports: 5n, confirmSelfLink: true, confirmExactExit: true });
    expect('forceHeld' in arg).toBe(false);
    expect(w.prepare).not.toHaveBeenCalled();
    expect(states.some((s) => s.phase === 'waiting' && s.reason === 'hold')).toBe(true);
    expect(states.some((s) => s.phase === 'waiting' && s.reason === 'crowd' && (s.waitSeconds ?? 0) > 590)).toBe(true);
    expect(states.at(-1)).toEqual({ phase: 'sent', slot: 12n, claimLink: undefined });
  });

  it('a warning the user did not accept is not passed: the core then asks for it by refusing', async () => {
    const w = schedWallet([OWN_EXIT_GUARD]);
    const run = scheduleSend({ wallet: w, signer, to, amountLamports: 5n, pieces: [], onState: () => {}, recheckMs: 5, confirm: { exact: true } });
    await ended(run);
    expect(w.withdraw).toHaveBeenCalledTimes(1);
    const arg = w.withdraw.mock.calls[0][0] as Record<string, unknown>;
    expect(arg.confirmExactExit).toBe(true);
    expect('confirmSelfLink' in arg).toBe(false);
  });

  it('the hold is over and nothing holds it: prepared with the accepted warnings and sent; with none accepted, prepare keeps its one argument', async () => {
    const w = schedWallet([OWN_HELD, OWN_SENDS]);
    await scheduleSend({ wallet: w, signer, to, amountLamports: 5n, pieces: [], onState: () => {}, recheckMs: 5, confirm: { self: true } }).done;
    expect(w.withdraw).not.toHaveBeenCalled();
    expect(w.prepare.mock.calls[0][1]).toEqual({ confirmSelfLink: true });
    expect(w.send).toHaveBeenCalledTimes(1);
    const plain = schedWallet([OWN_SENDS]);
    await scheduleSend({ wallet: plain, signer, to, amountLamports: 5n, pieces: [], onState: () => {}, recheckMs: 5 }).done;
    expect(plain.prepare.mock.calls[0]).toHaveLength(1);
  });

  it('forced while the hold holds it and the exit guard too: the withdrawal with this plan\'s confirmation and the accepted warnings', async () => {
    const w = schedWallet([OWN_HELD]);
    const run = scheduleSend({ wallet: w, signer, to, amountLamports: 5n, pieces: [], onState: () => {}, recheckMs: 3_600_000, confirm: { self: true } });
    await flush();
    run.forceNow(HOLD_FORCE_ACK, 'scheduled');
    await run.done;
    const planned = w.planPayment.mock.results.at(-1)!.value as PaymentPlan;
    expect(w.withdraw.mock.calls[0][0]).toMatchObject({ address: 'MINE', confirmSelfLink: true, forceHeld: { ack: HOLD_FORCE_ACK, planId: planned.id, reason: FORCE_REASON.scheduled } });
  });

  it('money added between the look and the withdrawal: the core refuses with the hold, and the send waits again instead of failing', async () => {
    const w = schedWallet([OWN_EXIT_GUARD, OWN_HELD]);
    const states: ScheduleState[] = [];
    w.withdraw.mockImplementationOnce(async () => {
      throw Object.assign(new Error('the wallet guard holds this payment'), { name: 'GuardHoldError', verdict: OWN_HELD });
    });
    const run = scheduleSend({ wallet: w, signer, to, amountLamports: 5n, pieces: [], onState: (s) => states.push(s), recheckMs: 3_600_000 });
    await flush();
    expect(w.withdraw).toHaveBeenCalledTimes(1);
    expect(states.at(-1)).toMatchObject({ phase: 'waiting', reason: 'hold' });
    expect(states.some((s) => s.phase === 'failed')).toBe(false);
    run.cancel();
    await run.done;
  });

  it('any other refusal of the withdrawal is a failure, said as one', async () => {
    const w = schedWallet([OWN_EXIT_GUARD]);
    const states: ScheduleState[] = [];
    w.withdraw.mockImplementationOnce(async () => {
      throw Object.assign(new Error('confirm the warning first'), { code: 'self-link' });
    });
    await ended(scheduleSend({ wallet: w, signer, to, amountLamports: 5n, pieces: [], onState: (s) => states.push(s), recheckMs: 5 }));
    expect(w.withdraw).toHaveBeenCalledTimes(1);
    expect(states.at(-1)).toMatchObject({ phase: 'failed' });
  });

  it('a payment to someone else that only a crowd holds is not sent through the withdrawal', async () => {
    vi.useFakeTimers();
    const w = schedWallet([guard({ hold: READY, waitSeconds: 700 })]);
    const states: ScheduleState[] = [];
    const run = scheduleSend({ wallet: w, signer, to: { kind: 'address', address: 'SHOP' }, amountLamports: 5n, pieces: [], onState: (s) => states.push(s), recheckMs: 30_000 });
    await flush();
    expect(states.at(-1)).toMatchObject({ phase: 'waiting', reason: 'crowd' });
    expect(w.withdraw).not.toHaveBeenCalled();
    run.cancel();
    await run.done;
  });
});

describe('the send of a moved v1 note under the hold (correctness review M1)', () => {
  it('held at its first look: it stops and says "held" (hold-money); nothing is proved or sent and nothing keeps waiting', async () => {
    const w = schedWallet([HELD]);
    const end = vi.fn();
    const e = await sendMoved(w, { kind: 'static', text: 's' }, 5n, end).then(() => null, (x: unknown) => x);
    expect(e).toMatchObject({ code: 'hold-money' });
    expect(w.planPayment).toHaveBeenCalledTimes(1);
    expect(w.prepare).not.toHaveBeenCalled();
    expect(w.send).not.toHaveBeenCalled();
    await flush();
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('held only after the moved note landed (it waited for the deposit first): the same stop', async () => {
    vi.useFakeTimers();
    const w = schedWallet(['insufficient', 'insufficient', HELD]);
    const end = vi.fn();
    let out: unknown = 'pending';
    void sendMoved(w, { kind: 'static', text: 's' }, 5n, end).then((r) => { out = r; }, (x: unknown) => { out = x; });
    await flush();
    expect(out).toBe('pending');
    await vi.advanceTimersByTimeAsync(3 * 30_000);
    expect(out).toMatchObject({ code: 'hold-money' });
    expect(w.send).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('not held: it leaves by itself once the note is ready, as before', async () => {
    const w = schedWallet([SEND]);
    const end = vi.fn();
    await expect(sendMoved(w, { kind: 'static', text: 's' }, 5n, end)).resolves.toEqual({ planId: 'moved', attempts: 1, slot: 9n, claimLink: undefined });
    expect(w.order).toEqual(['plan', 'prepare', 'send']);
  });
});

describe('review F6: a move between two balances of the user takes no request sight', () => {
  const REQ = { kind: 'request' as const, text: 'Q'.repeat(311) };
  beforeEach(() => resetRequestSights());

  it('ownMove: the request is not told to the paying balance and the plan carries ownRequest; held, the state is the hold\'s with no "after the request"', async () => {
    const w = schedWallet([HELD]);
    const states: ScheduleState[] = [];
    const run = scheduleSend({ wallet: w as unknown as StyxWalletView, signer: { address: '', sendDeposit: async () => 'x' }, to: REQ, amountLamports: 5n, pieces: [], ownMove: true, onState: (s) => states.push(s), recheckMs: 20 });
    await vi.waitFor(() => expect(states.length).toBeGreaterThan(0));
    run.cancel();
    await run.done;
    expect(w.requestSeen).not.toHaveBeenCalled();
    expect(w.planPayment.mock.calls[0][0]).toMatchObject({ to: REQ, amountLamports: 5n, ownRequest: true });
    expect((w.planPayment.mock.calls[0][0] as { requestSeenAt?: number }).requestSeenAt).toBeUndefined();
    expect(states[0]).toMatchObject({ phase: 'waiting', reason: 'hold', hold: { afterRequest: false } });
  });

  it('a payment to anyone else keeps the sight, and its plan never carries ownRequest', async () => {
    const w = schedWallet([HELD]);
    const states: ScheduleState[] = [];
    const run = scheduleSend({ wallet: w as unknown as StyxWalletView, signer: { address: '', sendDeposit: async () => 'x' }, to: REQ, amountLamports: 5n, pieces: [], onState: (s) => states.push(s), recheckMs: 20 });
    await vi.waitFor(() => expect(states.length).toBeGreaterThan(0));
    run.cancel();
    await run.done;
    expect(w.requestSeen).toHaveBeenCalled();
    expect('ownRequest' in (w.planPayment.mock.calls[0][0] as object)).toBe(false);
  });
});

describe('the flow record under a hold keeps no count (part 5, the D54 note of the review)', () => {
  const held = (crowd: number, since: number): GuardDecisionRecord => ({
    kind: 'guardDecision', planId: `pay:${since}`, phase: 'plan', payment: 'exit', verdict: 'hold', crowd, threshold: 20, waitSeconds: 700 + since, at: 1_000 + since,
    reasons: [
      { code: 'crowd', blocking: true, crowd, detail: `${crowd} wallet groups (one per first funder) with mature notes in tree 0 that could pay this amount` },
      { code: 'timing', blocking: true, crowd: since + 1, detail: `${since} other wallet groups who could pay this amount entered since your last deposit` },
      { code: 'fresh-money', blocking: true, detail: 'money added to this balance is still held' },
    ],
  });

  it('a decision the hold holds is kept with the hold\'s reason alone: no crowd, no wait, no count in any text', () => {
    const r = recordOf(held(7, 3));
    expect(r).toEqual({ kind: 'guardDecision', planId: 'pay:3', phase: 'plan', payment: 'exit', verdict: 'hold', crowd: 0, threshold: 20, waitSeconds: null, at: 1_003, reasons: [{ code: 'fresh-money', blocking: true, detail: 'money added to this balance is still held' }] });
    expect(r.reasons.map((x) => x.detail).join(' ')).not.toMatch(/[0-9]/);
    expect(r.reasons.some((x) => 'crowd' in x)).toBe(false);
  });

  it('so a held payment is ONE entry while the pool moves: every later look says the same', () => {
    const looks = [held(7, 3), held(8, 4), held(9, 5), held(12, 8)].map(recordOf);
    for (let i = 1; i < looks.length; i++) expect(sameDecision(looks[i - 1], looks[i])).toBe(true);
    // (kept whole, each of them would have been a new entry: a count and its time)
    expect(sameDecision(held(7, 3), held(8, 4))).toBe(false);
  });

  it('what the hold does not hold is kept whole: a send, a forced send, a payout only the exit guard holds', () => {
    const send: GuardDecisionRecord = { ...held(7, 3), verdict: 'send', reasons: [{ code: 'crowd', blocking: true, crowd: 7, detail: '7 wallet groups' }] };
    expect(recordOf(send)).toEqual(send);
    const forced: GuardDecisionRecord = { ...held(7, 3), verdict: 'send', reasons: held(7, 3).reasons.map((x) => ({ ...x, blocking: false })) };
    expect(recordOf(forced)).toEqual(forced);
    const exitOnly: GuardDecisionRecord = { ...held(7, 3), reasons: held(7, 3).reasons.slice(0, 2) };
    expect(recordOf(exitOnly)).toEqual(exitOnly);
  });
});

describe('the device\'s flow record (security review L3)', () => {
  const d = (o: Partial<GuardDecisionRecord> = {}): GuardDecisionRecord => ({ kind: 'guardDecision', planId: 'pay:1', phase: 'plan', payment: 'internal', verdict: 'hold', crowd: 3, threshold: 20, waitSeconds: null, reasons: [{ code: 'fresh-money', blocking: true, detail: 'money added to this balance is still held' }], at: 1_000, ...o });

  it('the same plan decision as the one before it is not written again, whatever its plan id and its time', () => {
    expect(sameDecision(d(), d({ planId: 'pay:2', at: 1_030 }))).toBe(true);
    expect(sameDecision(undefined, d())).toBe(false);
  });

  it('anything that differs is written: the verdict, a reason, the crowd, or a decision at the send', () => {
    expect(sameDecision(d(), d({ verdict: 'send' }))).toBe(false);
    expect(sameDecision(d(), d({ crowd: 4 }))).toBe(false);
    expect(sameDecision(d(), d({ reasons: [] }))).toBe(false);
    expect(sameDecision(d(), d({ phase: 'send' }))).toBe(false);
    expect(sameDecision(d({ phase: 'recheck' }), d())).toBe(false);
    expect(sameDecision(d({ phase: 'send' }), d({ phase: 'send' }))).toBe(false);
  });
});
