import { describe, expect, it, vi } from 'vitest';
import { HOLD_COUNT_MAX, HOLD_FORCE_ACK } from '@protocol-01/pool-core';
import en from '@/i18n/en';
import { canForce, FORCE_REASON, FORCE_SENTENCE, forceHeldFor, holdShown, holdWords, moneyHeld, ownMoney, queueWords, refusedRequest, requestRefused } from '@/lib/pay-v2/hold';
import { errorKey } from '@/lib/pay-v2/errors';
import { requestFunding } from '@protocol-01/pool-core';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { scheduleSend, type ScheduleState } from '@/lib/pay-v2/scheduled';
import type { GuardVerdict, HoldView, PaymentPlan, Payee, StyxWalletView } from '@/lib/pay-v2/core';

/**
 * The hold on money just added (founder D39 and D42 to D49), the web's own logic: what of a HoldView reaches a screen
 * (lib/pay-v2/hold.ts), what forces a held send, and how the scheduled send waits on a hold (lib/pay-v2/scheduled.ts).
 * Part 6 (D63, D64, founder 2026-11-28): only the user's own money is forced (an own withdrawal, a move); the queue's
 * words and its estimate.
 */

const view = (o: Partial<HoldView> = {}): HoldView => ({ state: 'held', others: 7, of: 40, held: 1, afterRequest: false, ...o });
const guard = (o: Partial<GuardVerdict> = {}): GuardVerdict => ({ verdict: 'hold', crowd: 3, threshold: 20, reasons: [], waitSeconds: null, youngNote: false, ...o });
const plan = (g: GuardVerdict, id = 'pay:7'): PaymentPlan => ({ id, route: { route: 'v2' }, amount: 1_000_000n, to: { kind: 'static', text: 'x' }, guard: g, fee: 1n, abandonLamports: 0n });
const t = (key: string) => key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], en) as string;

describe('what a screen shows of a hold (holdShown)', () => {
  it('nothing with no view, and nothing once ready: a hold that ended never shows the count it ended at', () => {
    expect(holdShown(null)).toEqual({ kind: 'none' });
    expect(holdShown(undefined)).toEqual({ kind: 'none' });
    for (const others of [0, 1, 17, 39, 40]) expect(holdShown(view({ state: 'ready', others }))).toEqual({ kind: 'none' });
    expect(holdShown(view({ state: 'ready', afterRequest: true }))).toEqual({ kind: 'none' });
  });

  it('held: the public count of the view and the most the hold can ask for, read from the view, never written here', () => {
    expect(holdShown(view({ others: 0 }))).toEqual({ kind: 'held', n: 0, of: 40 });
    expect(holdShown(view({ others: 17 }))).toEqual({ kind: 'held', n: 17, of: 40 });
    expect(holdShown(view({ others: 3, of: 20 }))).toEqual({ kind: 'held', n: 3, of: 20 });
    expect(holdShown(view({ others: 40, of: HOLD_COUNT_MAX }))).toEqual({ kind: 'held', n: HOLD_COUNT_MAX, of: HOLD_COUNT_MAX });
  });

  it('a count above the most is shown as the most; a view that cannot be read shows nothing', () => {
    expect(holdShown(view({ others: 55 }))).toEqual({ kind: 'held', n: 40, of: 40 });
    for (const bad of [{ others: -1 }, { others: 1.5 }, { others: Number.NaN }, { of: 0 }, { of: -4 }, { of: 2.5 }, { others: '7' as unknown as number }])
      expect(holdShown(view(bad))).toEqual({ kind: 'none' });
  });

  it('money added after the request: no count at all (a count would read as progress, and waiting never helps)', () => {
    for (const others of [0, 12, 40]) expect(holdShown(view({ afterRequest: true, others }))).toEqual({ kind: 'after-request' });
  });

  it('is a function of the state, the public count, the most and the request flag alone', () => {
    const a = holdShown(view({ held: 1 }));
    for (const held of [0, 2, 9]) expect(holdShown(view({ held }))).toEqual(a);
    // extra fields a later core could add never reach the screen
    expect(holdShown({ ...view(), k: 23, waitSeconds: 4_000, endsAt: 1_800_000_000 } as HoldView)).toEqual(a);
  });

  it('the words (D54): the line shown by default is one sentence with NO figure; the count is one separate sentence with the two figures of the view and no other, with the warning not to share it', () => {
    const w = holdWords(t, holdShown(view({ others: 17 })))!;
    // the default line: the same for every count, no digit, no placeholder left
    expect(w.line).toBe(en.hold.line.held);
    expect(w.line).not.toMatch(/\d|\{/);
    expect(new Set([0, 1, 17, 20, 39, 40].map((n) => holdWords(t, holdShown(view({ others: n })))!.line)).size).toBe(1);
    // the count: for the unfolded detail only
    expect(w.folded).toBe(true);
    expect(w.count).toBe(en.hold.line.count.replace('{n}', '17').replace('{of}', '40'));
    expect(w.count!.match(/\d+/g)).toEqual(['17', '40']);
    expect(w.countNote).toBe(en.hold.line.share);
    // the same sentence at 0, in the middle and at the most: the screen never says which condition is missing
    const shape = (n: number) => holdWords(t, holdShown(view({ others: n })))!.count!.replace(String(n), 'N');
    expect(new Set([0, 1, 20, 39].map(shape)).size).toBe(1);
    // the notes carry no figure. D53's wording: beside a payment, the count is of wallets that could pay its amount;
    // on the balance card, it is the count of a small payment
    expect(w.notes).toEqual([en.hold.line.amountBalance, en.hold.line.secret, en.hold.line.notPeople]);
    const pay = holdWords(t, holdShown(view({ others: 17 })), { payment: true })!;
    expect(pay.notes).toEqual([en.hold.line.amountPayment, en.hold.line.secret, en.hold.line.notPeople]);
    expect(pay.line).toBe(w.line);
    expect(pay.count).toBe(w.count);
    for (const n of [...w.notes, ...pay.notes, w.countNote!]) expect(n).not.toMatch(/\d/);
    expect(holdWords(t, holdShown(view({ others: 40 })))!.notes).toEqual(w.notes);
    // the request case: no count at all, shown unfolded
    const r = holdWords(t, holdShown(view({ afterRequest: true })), { payment: true })!;
    expect(r.line).toBe(en.hold.line.afterRequest);
    expect(r.count).toBeNull();
    expect(r.countNote).toBeNull();
    expect(r.folded).toBe(false);
    expect(`${r.line} ${r.notes.join(' ')}`).not.toMatch(/\d/);
    expect(holdWords(t, { kind: 'none' })).toBeNull();
  });
});

describe('the queue\'s words (D63): a function of the hold\'s public state and the estimate alone', () => {
  it('queued words for a held payment: the line, the estimate in whole days or none, the note that it leaves only while Styx is open, how the estimate is made', () => {
    const q = queueWords(t, view(), { days: 12, able: 24 })!;
    expect(q).toEqual({ line: en.hold.queue.line, estimate: en.hold.queue.estimate.replace('{days}', '12'), open: en.hold.queue.open, how: en.hold.queue.how });
    expect(queueWords(t, view(), { days: 12, able: 24 }, { move: true })!.line).toBe(en.hold.queue.lineMove);
    for (const e of [null, undefined, { days: null, able: 3 }, { days: 0, able: 9 }, { days: -2, able: 9 }, { days: 1.5, able: 9 }, { days: Number.NaN, able: 9 }])
      expect(queueWords(t, view(), e as never)!.estimate).toBe(en.hold.queue.noEstimate);
  });
  it('no queue words where waiting cannot help (the request case) or nothing is held', () => {
    expect(queueWords(t, view({ afterRequest: true }), { days: 9, able: 30 })).toBeNull();
    expect(queueWords(t, view({ state: 'ready' }), { days: 9, able: 30 })).toBeNull();
    expect(queueWords(t, null, { days: 9, able: 30 })).toBeNull();
  });
  it('never a function of the count or of anything a later core adds to the view (a draw, an end time): the same words for every count', () => {
    const e = { days: 15, able: 19 };
    const a = queueWords(t, view({ others: 0 }), e);
    for (const others of [1, 17, 39, 40]) for (const held of [0, 1, 6]) expect(queueWords(t, view({ others, held }), e)).toEqual(a);
    expect(queueWords(t, { ...view(), k: 23, waitSeconds: 4_000, endsAt: 1_800_000_000 } as HoldView, e)).toEqual(a);
    expect(JSON.stringify(a)).not.toMatch(/\b(0|19|23|4000|1800000000)\b/);
  });
});

describe('D65 (founder 2026-11-28, OPEN; the interim): the screens ask pool-core requestFunding, and nothing else', () => {
  it('requestRefused is pool-core\'s verdict, case by case; refusedRequest reads the hold\'s view', () => {
    for (const request of [false, true]) for (const addsMoney of [undefined, false, true]) for (const afterRequest of [undefined, false, true]) {
      const x = { request, ...(addsMoney === undefined ? {} : { addsMoney }), ...(afterRequest === undefined ? {} : { afterRequest }) };
      expect(requestRefused(x), JSON.stringify(x)).toBe(requestFunding(x).verdict === 'refuse');
    }
    expect(requestRefused({ request: true, addsMoney: true })).toBe(true);
    expect(requestRefused({ request: true, afterRequest: true })).toBe(true);
    expect(requestRefused({ request: true })).toBe(false);
    expect(requestRefused({ request: false, addsMoney: true, afterRequest: true })).toBe(false);
    expect(refusedRequest(view({ afterRequest: true }))).toBe(true);
    for (const v of [view(), view({ state: 'ready', afterRequest: true }), null, undefined]) expect(refusedRequest(v)).toBe(false);
    // the screen's words follow it: the request line, no queue
    expect(holdShown(view({ afterRequest: true }))).toEqual({ kind: 'after-request' });
    expect(queueWords(t, view({ afterRequest: true }), { days: 9, able: 30 })).toBeNull();
  });

  it('no screen decides the request case on its own: the Send card, the pair tab and the queue read refusedRequest or requestRefused, never the view\'s flag', () => {
    const web = path.resolve(__dirname, '../..');
    const code = (f: string) => readFileSync(path.join(web, f), 'utf8').replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const f of ['components/pay/v2/FreeAmountSend.tsx', 'components/embed/PairPage.tsx', 'lib/pay-v2/scheduled.ts']) {
      // the one read left is the queue handing the view's flag to the decision point
      expect(code(f).replaceAll('afterRequest: held.afterRequest', ''), f).not.toMatch(/\.afterRequest\b/);
      expect(code(f), f).not.toMatch(/kind === "request" && !!wallet\?\.moneyHold/);
    }
    expect(code('components/pay/v2/FreeAmountSend.tsx')).toMatch(/requestRefused\(\{ request: recipient\?\.kind === "request", addsMoney: true \}\)/);
    expect(code('components/embed/PairPage.tsx')).toMatch(/requestRefused\(\{ request: true, addsMoney: true \}\)/);
    expect(code('lib/pay-v2/scheduled.ts')).toMatch(/requestRefused\(\{ request: toRequest, addsMoney: true \}\)/);
    expect(code('lib/pay-v2/scheduled.ts')).toMatch(/requestRefused\(\{ request: toRequest, afterRequest: held\.afterRequest \}\)/);
  });
});

describe('which payment the hold holds (moneyHeld)', () => {
  it('a hold verdict that carries a held view', () => {
    const v = view();
    expect(moneyHeld(plan(guard({ hold: v })))).toBe(v);
  });
  it('not the user\'s own withdrawal (its verdict carries no view), not a payment that may leave, not a forced one', () => {
    expect(moneyHeld(plan(guard()))).toBeNull();
    expect(moneyHeld(plan(guard({ hold: view({ state: 'ready' }) })))).toBeNull();
    expect(moneyHeld(plan(guard({ verdict: 'send', hold: view() })))).toBeNull();
    expect(moneyHeld(plan(guard({ verdict: 'send', hold: view(), forced: true, notice: true })))).toBeNull();
    expect(moneyHeld(null)).toBeNull();
  });
});

describe('the forced send (D39): only the sentence the user ticked forces anything, and only the user\'s own money (D64)', () => {
  // the user's own withdrawal under the hold
  const held: PaymentPlan = { ...plan(guard({ hold: view(), ownExit: 'own' }), 'pay:abc'), to: { kind: 'address', address: 'A' } };
  it('the sentence shown is pool-core\'s, unchanged', () => {
    expect(FORCE_SENTENCE).toBe(HOLD_FORCE_ACK);
  });
  it('with the sentence: the core\'s forceHeld, with this plan\'s id and a reason the core accepts', () => {
    const f = forceHeldFor(held, HOLD_FORCE_ACK, 'send')!;
    expect(f).toEqual({ ack: HOLD_FORCE_ACK, planId: 'pay:abc', reason: FORCE_REASON.send });
    for (const r of Object.values(FORCE_REASON)) {
      expect(r.trim().length).toBeGreaterThan(0);
      expect(r.length).toBeLessThanOrEqual(200);
    }
  });
  it('anything else forces nothing: a boolean, an empty string, another case, a trailing space, null', () => {
    for (const bad of [true, '', HOLD_FORCE_ACK.toUpperCase(), `${HOLD_FORCE_ACK} `, 'yes', null, undefined])
      expect(forceHeldFor(held, bad as never, 'send')).toBeNull();
  });
  it('a payment the hold does not hold is never forced (an own withdrawal, a payment that may leave)', () => {
    expect(forceHeldFor(plan(guard()), HOLD_FORCE_ACK, 'send')).toBeNull();
    expect(forceHeldFor(plan(guard({ verdict: 'send', hold: view({ state: 'ready' }) })), HOLD_FORCE_ACK, 'send')).toBeNull();
  });
  it('D64: a payment to someone else is never forced, with the sentence or not: a link, a request, an address that is not the user\'s, a funder or an address paid before', () => {
    const someone: PaymentPlan[] = [
      plan(guard({ hold: view() })),
      { ...plan(guard({ hold: view() })), to: { kind: 'claim' } },
      { ...plan(guard({ hold: view() })), to: { kind: 'request', text: 'r' } },
      { ...plan(guard({ hold: view() })), to: { kind: 'address', address: 'B' } },
      { ...plan(guard({ hold: view(), ownExit: 'linked' })), to: { kind: 'address', address: 'B' } },
      // an own-looking guard on a payee that is not an address is not a withdrawal
      { ...plan(guard({ hold: view(), ownExit: 'own' })), to: { kind: 'request', text: 'r' } },
    ];
    for (const p of someone) for (const where of ['send', 'scheduled'] as const) {
      expect(ownMoney(p, where)).toBe(false);
      expect(forceHeldFor(p, HOLD_FORCE_ACK, where)).toBeNull();
    }
    // a move (the caller's own request, from the move's screens) and the own withdrawal are the user's own money
    const move: PaymentPlan = { ...plan(guard({ hold: view() })), to: { kind: 'request', text: 'mine' } };
    expect(forceHeldFor(move, HOLD_FORCE_ACK, 'move')).toEqual({ ack: HOLD_FORCE_ACK, planId: move.id, reason: FORCE_REASON.move });
    expect(forceHeldFor(move, HOLD_FORCE_ACK, 'sweep')).toEqual({ ack: HOLD_FORCE_ACK, planId: move.id, reason: FORCE_REASON.sweep });
    // but a move's place never forces an address payout, nor the send's place a request
    expect(forceHeldFor(held, HOLD_FORCE_ACK, 'move')).toBeNull();
    expect(forceHeldFor(move, HOLD_FORCE_ACK, 'send')).toBeNull();
    expect(forceHeldFor(held, HOLD_FORCE_ACK, 'scheduled')).toEqual({ ack: HOLD_FORCE_ACK, planId: 'pay:abc', reason: FORCE_REASON.scheduled });
    // the pair tab's place is gone: it pays a request
    expect(Object.keys(FORCE_REASON).sort()).toEqual(['move', 'scheduled', 'send', 'sweep']);
  });
  it('the dialog\'s button is live only once the sentence is ticked and nothing is being sent', () => {
    expect(canForce({ ticked: false, busy: false })).toBe(false);
    expect(canForce({ ticked: true, busy: true })).toBe(false);
    expect(canForce({ ticked: false, busy: true })).toBe(false);
    expect(canForce({ ticked: true, busy: false })).toBe(true);
  });
});

/* ---------------- the scheduled send under a hold ---------------- */

const REQUEST: Payee = { kind: 'request', text: 'req-text' };

function schedWallet(guards: GuardVerdict[]) {
  const listeners = new Set<(e: { kind: string }) => void>();
  const order: string[] = [];
  let n = 0;
  const w = {
    order,
    balance: vi.fn(() => ({ totalLamports: 0n, v1: { notes: [], lamports: 0n }, v2: { ready: 0n, maturing: [], lamports: 0n }, backup: { backedLamports: 0n, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false } })),
    poolParams: vi.fn(),
    planPayment: vi.fn((o: { to: Payee; amountLamports: bigint }) => {
      order.push('plan');
      const g = guards.length > 1 ? guards.shift()! : guards[0];
      return { ...plan(g, `pay:${++n}`), to: o.to, amount: o.amountLamports };
    }),
    prepare: vi.fn(async (p: PaymentPlan, o?: { forceHeld?: unknown }) => {
      order.push(o?.forceHeld ? 'prepare-forced' : 'prepare');
      const forced = o?.forceHeld ? { ...p, guard: { ...p.guard, verdict: 'send' as const, forced: true, notice: true } } : p;
      return { plan: forced, proofStartedAt: 1, cancel: vi.fn() };
    }),
    send: vi.fn(async () => (order.push('send'), { planId: 'x', attempts: 1, slot: 9n })),
    createRequest: vi.fn(),
    deposit: vi.fn(async () => (order.push('deposit'), 'sig')),
    requestSeen: vi.fn(() => (order.push('requestSeen'), 1)),
    on: vi.fn((l: (e: { kind: string }) => void) => (listeners.add(l), () => listeners.delete(l))),
    emit: () => [...listeners].forEach((l) => l({ kind: 'noteReady' })),
  };
  return w as unknown as StyxWalletView & typeof w;
}
const signer = { address: 'A', sendDeposit: vi.fn(async () => 'sig') };
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

describe('the scheduled send under the hold', () => {
  const HELD = guard({ hold: view({ others: 5 }) });
  const SEND = guard({ verdict: 'send', waitSeconds: 0, hold: view({ state: 'ready', others: 40, held: 0 }) });

  it('waits on the hold with the hold\'s public view, proves nothing and sends nothing; it leaves by itself, unforced, once ready', async () => {
    vi.useFakeTimers();
    try {
      const w = schedWallet([HELD, HELD, SEND]);
      const states: ScheduleState[] = [];
      const run = scheduleSend({ wallet: w, signer, to: { kind: 'static', text: 's' }, amountLamports: 5n, pieces: [], onState: (s) => states.push(s), recheckMs: 30_000 });
      await flush();
      // (D63: the estimate is null with a core that gives none)
      expect(states.at(-1)).toEqual({ phase: 'waiting', waitSeconds: null, reason: 'hold', hold: HELD.hold, estimate: null });
      expect(w.prepare).not.toHaveBeenCalled();
      expect(w.send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(w.planPayment).toHaveBeenCalledTimes(2);
      expect(w.send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      await run.done;
      expect(w.prepare).toHaveBeenCalledTimes(1);
      expect(w.prepare.mock.calls[0]).toHaveLength(1);
      expect(states.at(-1)).toMatchObject({ phase: 'sent' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks the core again at one pace, held by the hold or by an own withdrawal\'s crowd: the page behaves the same', async () => {
    vi.useFakeTimers();
    try {
      const looks = async (g: GuardVerdict) => {
        const w = schedWallet([g]);
        const run = scheduleSend({ wallet: w, signer, to: { kind: 'static', text: 's' }, amountLamports: 5n, pieces: [], onState: () => {}, recheckMs: 30_000 });
        await flush();
        await vi.advanceTimersByTimeAsync(10 * 30_000);
        run.cancel();
        await run.done;
        return w.planPayment.mock.calls.length;
      };
      const byHold = await looks(HELD);
      expect(byHold).toBe(11);
      expect(await looks(guard({ hold: view({ afterRequest: true }) }))).toBe(byHold);
      expect(await looks(guard({ waitSeconds: null }))).toBe(byHold);
    } finally {
      vi.useRealTimers();
    }
  });

  it('D63: the waiting state carries the core\'s estimate for this amount, read again at every look; none when the core gives none or fails', async () => {
    const w = schedWallet([HELD, HELD]);
    const holdEstimate = vi.fn().mockReturnValueOnce({ days: 21, able: 14 }).mockImplementationOnce(() => { throw new Error('no row'); });
    Object.assign(w, { holdEstimate });
    const states: ScheduleState[] = [];
    const run = scheduleSend({ wallet: w, signer, to: { kind: 'static', text: 's' }, amountLamports: 5n, pieces: [], onState: (s) => states.push(s), recheckMs: 3_600_000 });
    await flush();
    expect(states.at(-1)).toMatchObject({ phase: 'waiting', reason: 'hold', estimate: { days: 21, able: 14 } });
    expect(holdEstimate).toHaveBeenCalledWith({ amountLamports: 5n });
    w.emit();
    await flush();
    expect(states.at(-1)).toMatchObject({ phase: 'waiting', reason: 'hold', estimate: null });
    run.cancel();
    await run.done;
  });

  it('forceNow with the ticked sentence on the user\'s own withdrawal: the core\'s forced send, with the id of the plan it forces, sent with the plan prepare returned', async () => {
    const w = schedWallet([guard({ hold: view({ others: 5 }), ownExit: 'own' })]);
    const states: ScheduleState[] = [];
    const run = scheduleSend({ wallet: w, signer, to: { kind: 'address', address: 'A' }, amountLamports: 5n, pieces: [], onState: (s) => states.push(s), recheckMs: 3_600_000 });
    await flush();
    run.forceNow(HOLD_FORCE_ACK, 'scheduled');
    await run.done;
    const [planned, opt] = w.prepare.mock.calls[0] as [PaymentPlan, { forceHeld: { ack: string; planId: string; reason: string } }];
    expect(opt.forceHeld).toEqual({ ack: HOLD_FORCE_ACK, planId: planned.id, reason: FORCE_REASON.scheduled });
    expect(planned.id).toBe('pay:2');
    const sent = (w.send.mock.calls[0] as unknown as [{ plan: PaymentPlan }, { mode: string }]);
    expect(sent[0].plan.guard.forced).toBe(true);
    expect(sent[1]).toEqual({ mode: 'immediate' });
    expect(states.at(-1)).toMatchObject({ phase: 'sent' });
  });

  it('D64: forceNow on a payment to someone else forces nothing, even with the sentence: it keeps waiting, then leaves unforced once ready', async () => {
    for (const to of [{ kind: 'static', text: 's' }, REQUEST, { kind: 'address', address: 'B' }, { kind: 'claim' }] as Payee[]) {
      const w = schedWallet([HELD, HELD, SEND]);
      const states: ScheduleState[] = [];
      const run = scheduleSend({ wallet: w, signer, to, amountLamports: 5n, pieces: [], onState: (s) => states.push(s), recheckMs: 3_600_000 });
      await flush();
      run.forceNow(HOLD_FORCE_ACK, 'scheduled');
      await flush();
      expect(w.prepare).not.toHaveBeenCalled();
      expect(states.at(-1)).toMatchObject({ phase: 'waiting', reason: 'hold' });
      w.emit();
      await run.done;
      expect(w.order.filter((x) => x.startsWith('prepare'))).toEqual(['prepare']);
    }
  });

  it('forceNow with anything but the sentence forces nothing: the send keeps waiting', async () => {
    vi.useFakeTimers();
    try {
      const w = schedWallet([HELD]);
      const states: ScheduleState[] = [];
      const run = scheduleSend({ wallet: w, signer, to: { kind: 'static', text: 's' }, amountLamports: 5n, pieces: [], onState: (s) => states.push(s), recheckMs: 30_000 });
      await flush();
      for (const bad of ['', 'true', HOLD_FORCE_ACK.toUpperCase()]) run.forceNow(bad, 'scheduled');
      await vi.advanceTimersByTimeAsync(90_000);
      expect(w.prepare).not.toHaveBeenCalled();
      expect(w.send).not.toHaveBeenCalled();
      expect(states.at(-1)).toMatchObject({ phase: 'waiting', reason: 'hold' });
      run.cancel();
      await run.done;
      expect(states.at(-1)).toMatchObject({ phase: 'cancelled' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a send that is ready by the time the force is read leaves as any other: not forced, nothing recorded as forced', async () => {
    const w = schedWallet([HELD, SEND]);
    const run = scheduleSend({ wallet: w, signer, to: { kind: 'static', text: 's' }, amountLamports: 5n, pieces: [], onState: () => {}, recheckMs: 3_600_000 });
    await flush();
    run.forceNow(HOLD_FORCE_ACK, 'scheduled');
    await run.done;
    expect(w.order.filter((x) => x.startsWith('prepare'))).toEqual(['prepare']);
  });

  it('an own withdrawal held by its crowd is never forced by forceNow (the hold\'s force is the hold\'s alone)', async () => {
    vi.useFakeTimers();
    try {
      const w = schedWallet([guard({ waitSeconds: 600 })]);
      const states: ScheduleState[] = [];
      const run = scheduleSend({ wallet: w, signer, to: { kind: 'address', address: 'A' }, amountLamports: 5n, pieces: [], onState: (s) => states.push(s), recheckMs: 30_000 });
      await flush();
      expect(states.at(-1)).toEqual({ phase: 'waiting', waitSeconds: 600, reason: 'crowd' });
      run.forceNow(HOLD_FORCE_ACK, 'scheduled');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(w.prepare).not.toHaveBeenCalled();
      run.cancel();
      await run.done;
    } finally {
      vi.useRealTimers();
    }
  });

  it('D47 with D65 (open, the interim): a request is told to the wallet before it is planned; a queued request whose money came after it stops at that look, unsent, with the one line', async () => {
    const after = guard({ hold: view({ afterRequest: true }) });
    const w = schedWallet([after]);
    const states: ScheduleState[] = [];
    const run = scheduleSend({ wallet: w, signer, to: REQUEST, amountLamports: 5n, pieces: [], onState: (s) => states.push(s), recheckMs: 3_600_000 });
    await run.done;
    expect(w.requestSeen).toHaveBeenCalledWith('req-text');
    expect(w.order).toEqual(['requestSeen', 'plan']);
    expect(w.prepare).not.toHaveBeenCalled();
    expect(w.send).not.toHaveBeenCalled();
    const last = states.at(-1) as Extract<ScheduleState, { phase: 'failed' }>;
    expect(last).toMatchObject({ phase: 'failed', deposited: false, error: { code: 'money-after-request' } });
    expect(errorKey(last.error, 'sendGeneric')).toBe('hold.errors.afterRequest');
    // queued while the money was from before the request, then money added after it: it stops at the next look
    const w1 = schedWallet([HELD, after]);
    const s1: ScheduleState[] = [];
    const r1 = scheduleSend({ wallet: w1, signer, to: REQUEST, amountLamports: 5n, pieces: [], onState: (s) => s1.push(s), recheckMs: 3_600_000 });
    await flush();
    expect(s1.at(-1)).toMatchObject({ phase: 'waiting', reason: 'hold' });
    w1.emit();
    await r1.done;
    expect(s1.at(-1)).toMatchObject({ phase: 'failed', error: { code: 'money-after-request' } });
    expect(w1.send).not.toHaveBeenCalled();
    // a payee that is not a request tells the wallet of none
    const w2 = schedWallet([SEND]);
    await scheduleSend({ wallet: w2, signer, to: { kind: 'static', text: 's' }, amountLamports: 5n, pieces: [], onState: () => {} }).done;
    expect(w2.requestSeen).not.toHaveBeenCalled();
  });
});
