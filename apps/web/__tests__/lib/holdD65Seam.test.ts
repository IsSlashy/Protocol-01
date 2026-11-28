import { afterEach, describe, expect, it, vi } from 'vitest';
import en from '@/i18n/en';
import { holdShown, queueWords, refusedRequest, requestRefused } from '@/lib/pay-v2/hold';
import { scheduleSend, type ScheduleState } from '@/lib/pay-v2/scheduled';
import type { GuardVerdict, HoldView, PaymentPlan, Payee, StyxWalletView } from '@/lib/pay-v2/core';

/**
 * D65 (founder 2026-11-28, OPEN): a request paid with money added after it is decided in ONE place, pool-core
 * requestFunding over constants.HOLD_MONEY_AFTER_REQUEST, so that the solution still to be found plugs in there
 * without touching the screens' logic again (the lead's brief, 2026-11-28). Pinned here: with that one function
 * answering 'pay' (pool-core mocked, nothing else changed), the web's words, its refusal and its queue follow it; with
 * the real one ('refuse', the interim) they refuse. The interim's screens are pinned in holdLogic, holdRepair,
 * HoldScreens and HoldFrame.
 */
const seam = vi.hoisted(() => ({ pay: false }));
vi.mock('@protocol-01/pool-core', async (orig) => {
  const real = await orig<Record<string, unknown>>();
  const decide = real.requestFunding as (x: unknown) => { verdict: string };
  return { ...real, requestFunding: (x: unknown) => (seam.pay ? { verdict: 'pay' } : decide(x)) };
});

const view = (o: Partial<HoldView> = {}): HoldView => ({ state: 'held', others: 7, of: 40, held: 1, afterRequest: false, ...o });
const guard = (o: Partial<GuardVerdict> = {}): GuardVerdict => ({ verdict: 'hold', crowd: 3, threshold: 20, reasons: [], waitSeconds: null, youngNote: false, ...o });
const t = (key: string) => key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], en) as string;
const REQUEST: Payee = { kind: 'request', text: 'req-text' };
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const signer = { address: 'A', sendDeposit: vi.fn(async () => 'sig') };

function schedWallet(g: GuardVerdict) {
  const order: string[] = [];
  let n = 0;
  const w = {
    order,
    planPayment: vi.fn((o: { to: Payee; amountLamports: bigint }) => {
      order.push('plan');
      return { id: `pay:${++n}`, route: { route: 'v2' }, amount: o.amountLamports, to: o.to, guard: g, fee: 1n, abandonLamports: 0n } as PaymentPlan;
    }),
    prepare: vi.fn(async (p: PaymentPlan) => (order.push('prepare'), { plan: p, proofStartedAt: 1, cancel: vi.fn() })),
    send: vi.fn(async () => (order.push('send'), { planId: 'x', attempts: 1, slot: 9n })),
    deposit: vi.fn(async () => (order.push('deposit'), 'sig')),
    requestSeen: vi.fn(() => (order.push('requestSeen'), 1)),
    // a core with the hold on money just added, as every screen asks D65 on that ground
    moneyHold: vi.fn(() => view()),
    holdEstimate: vi.fn(() => ({ days: 9, able: 30 })),
    on: vi.fn(() => () => {}),
  };
  return w as unknown as StyxWalletView & typeof w;
}

afterEach(() => {
  seam.pay = false;
});

describe('D65: the screens and the queue follow pool-core requestFunding, and nothing else', () => {
  it('the decision point refuses (the interim): refused, said, and the queue stops before any deposit', async () => {
    expect(requestRefused({ request: true, addsMoney: true })).toBe(true);
    expect(refusedRequest(view({ afterRequest: true }))).toBe(true);
    expect(holdShown(view({ afterRequest: true }))).toEqual({ kind: 'after-request' });
    expect(queueWords(t, view({ afterRequest: true }), { days: 9, able: 30 })).toBeNull();
    const w = schedWallet(guard({ hold: view({ afterRequest: true }) }));
    const states: ScheduleState[] = [];
    await scheduleSend({ wallet: w, signer, to: REQUEST, amountLamports: 5n, pieces: [10n], onState: (s) => states.push(s), recheckMs: 3_600_000 }).done;
    expect(w.order).toEqual([]);
    expect(states.at(-1)).toMatchObject({ phase: 'failed', error: { code: 'money-after-request' } });
  });

  it('a solution plugged in at the decision point (it answers pay): the same screens queue the request with its estimate, and the queue deposits and waits, with no other change', async () => {
    seam.pay = true;
    expect(requestRefused({ request: true, addsMoney: true })).toBe(false);
    expect(requestRefused({ request: true, afterRequest: true })).toBe(false);
    expect(refusedRequest(view({ afterRequest: true }))).toBe(false);
    // the ordinary held words: queued, with the count under the fold and the estimate
    expect(holdShown(view({ afterRequest: true }))).toEqual({ kind: 'held', n: 7, of: 40 });
    expect(queueWords(t, view({ afterRequest: true }), { days: 9, able: 30 })!.estimate).toBe(en.hold.queue.estimate.replace('{days}', '9'));
    const w = schedWallet(guard({ hold: view({ afterRequest: true }) }));
    const states: ScheduleState[] = [];
    const run = scheduleSend({ wallet: w, signer, to: REQUEST, amountLamports: 5n, pieces: [10n], onState: (s) => states.push(s), recheckMs: 3_600_000 });
    await flush();
    expect(w.order).toEqual(['requestSeen', 'deposit', 'plan']);
    expect(states.at(-1)).toMatchObject({ phase: 'waiting', reason: 'hold', estimate: { days: 9, able: 30 } });
    expect(w.send).not.toHaveBeenCalled();
    run.cancel();
    await run.done;
    expect(states.at(-1)).toMatchObject({ phase: 'cancelled' });
  });
});
