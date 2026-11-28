import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { HOLD_FORCE_ACK } from '@protocol-01/pool-core';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import FreeAmountSend from '@/components/pay/v2/FreeAmountSend';
import { FORCE_REASON } from '@/lib/pay-v2/hold';
import { PayV2Context } from '@/lib/pay-v2/wire';
import type { GuardVerdict, HoldView, PaymentPlan, StyxWalletView } from '@/lib/pay-v2/core';

/**
 * Repair of 2026-11-19 (correctness review C1 and C2, security review H2): a forced send's confirmation belongs to ONE
 * plan, by its id. These are the two reviews' scenarios, each asserting the fixed behaviour: the same payment typed
 * again, an amount changed and changed back, a later link of the same amount, the wallet view re-created or the
 * language switched with the sent card on screen or during the send, and a send that failed. In every one of them
 * nothing leaves without a new dialog, a new tick and a new press.
 * Part 6 (D64, founder 2026-11-28): the only forced send left is the user's own withdrawal taken back ("Take it back
 * now", inside the hold line's unfolded detail), so the scenarios run on it. A link payment and a payout to an address
 * paid before are queued (D63) and never taken back.
 */

// The language of this file's screens can be switched while they are mounted: `t` then changes identity, as it does
// under the site's real provider (the shared test setup pins one English `t` for every other suite).
const lang = vi.hoisted(() => ({ locale: 'en' as 'en' | 'fr', listeners: new Set<() => void>() }));
vi.mock('@/i18n', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const React = await import('react');
  const dict = { en: (await import('@/i18n/en')).default as unknown, fr: (await import('@/i18n/fr')).default as unknown };
  const lookup = (root: unknown, path: string): string => {
    let cur = root;
    for (const part of path.split('.')) {
      if (cur == null || typeof cur !== 'object') return path;
      cur = (cur as Record<string, unknown>)[part];
    }
    return typeof cur === 'string' ? cur : path;
  };
  const useT = () => {
    const [, bump] = React.useState(0);
    React.useEffect(() => {
      const l = () => bump((n: number) => n + 1);
      lang.listeners.add(l);
      return () => void lang.listeners.delete(l);
    }, []);
    const locale = lang.locale;
    return React.useCallback((path: string) => lookup(dict[locale], path), [locale]);
  };
  return { ...actual, useT, useLocale: () => ({ locale: lang.locale, setLocale: () => {}, t: (path: string) => lookup(dict[lang.locale], path) }) };
});
const setLang = (l: 'en' | 'fr') => act(async () => { lang.locale = l; for (const f of [...lang.listeners]) f(); });

const s = en.v2.send;
const SOL = 1_000_000_000n;
const ADDRESS = '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU';
const OPEN = (() => {
  const raw = Uint8Array.from({ length: 233 }, (_, i) => (i === 0 ? 1 : 7));
  raw.fill(0, 217, 225);
  return Buffer.from(raw).toString('base64url');
})();
const view = (o: Partial<HoldView> = {}): HoldView => ({ state: 'held', others: 7, of: 40, held: 1, afterRequest: false, ...o });
const HELD = { verdict: 'hold', crowd: 3, threshold: 20, reasons: [{ code: 'fresh-money', blocking: true, detail: 'x' }], waitSeconds: null, youngNote: false, hold: view() } as unknown as GuardVerdict;
// the user's own withdrawal under the hold, the exit guard not holding it as well: taken back, it goes through prepare
const OWN = { ...HELD, ownExit: 'own' } as unknown as GuardVerdict;

function fakeWallet(guard: GuardVerdict = OWN) {
  const listeners = new Set<(e: { kind: string }) => void>();
  let n = 0;
  const ready = 5n * SOL;
  const w = {
    balance: vi.fn(() => ({
      totalLamports: ready,
      v1: { notes: [], lamports: 0n },
      v2: { ready, maturing: [], lamports: ready },
      backup: { backedLamports: 0n, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false },
    })),
    poolParams: vi.fn(() => ({ F: 650_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10n * SOL, doors: [SOL] })),
    planPayment: vi.fn((p: { to: PaymentPlan['to']; amountLamports: bigint }) => ({ id: `pay:${++n}`, route: { route: 'v2' }, amount: p.amountLamports, to: p.to, guard, fee: 650_000n, abandonLamports: 0n }) as PaymentPlan),
    prepare: vi.fn(async (plan: PaymentPlan, opt?: { forceHeld?: unknown }) => ({
      plan: opt?.forceHeld ? { ...plan, guard: { ...plan.guard, verdict: 'send' as const, forced: true, notice: true } } : plan,
      proofStartedAt: 1,
      cancel: vi.fn(),
    })),
    send: vi.fn(async (): Promise<{ planId: string; attempts: number; slot: bigint; claimLink?: string }> => ({ planId: 'pay', attempts: 1, slot: 4242n })),
    moneyHold: vi.fn(() => view()),
    requestSeen: vi.fn(() => 1),
    withdraw: vi.fn(async (): Promise<{ planId: string; attempts: number; slot: bigint }> => ({ planId: 'pay', attempts: 1, slot: 777n })),
    on: vi.fn((l: (e: { kind: string }) => void) => (listeners.add(l), () => listeners.delete(l))),
  };
  return w as unknown as StyxWalletView & typeof w;
}
const ui = (wallet: StyxWalletView) => (
  <PayV2Context.Provider value={{ wallet, depositSigner: null }}>
    <FreeAmountSend />
  </PayV2Context.Provider>
);
function type(amount: string, to: string | null = ADDRESS) {
  fireEvent.change(screen.getByLabelText(s.amountLabel), { target: { value: amount } });
  if (to !== null) fireEvent.change(screen.getByLabelText(s.toLabel), { target: { value: to } });
}
async function forceOnce() {
  // D64: "Take it back now" is inside the hold line's unfolded detail
  const block = await screen.findByTestId('v2-money-hold');
  if (!screen.queryByTestId('v2-hold-line-take-back')) fireEvent.click(within(block).getByTestId('v2-hold-line-more'));
  fireEvent.click(screen.getByTestId('v2-hold-line-take-back'));
  fireEvent.click(screen.getByTestId('v2-force-tick'));
  await act(async () => fireEvent.click(screen.getByTestId('v2-force-confirm')));
}
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });
const forcedCalls = (w: ReturnType<typeof fakeWallet>) => w.prepare.mock.calls.filter((c) => (c as unknown as [PaymentPlan, { forceHeld?: unknown } | undefined])[1]?.forceHeld);

afterEach(() => {
  vi.clearAllMocks();
  lang.locale = 'en';
});

describe('a forced send is confirmed for one plan (reviews C1, C2, sec H2)', () => {
  it('C1 scenario A: after one forced send, "send another" and the same amount and payee typed again show the held block; nothing is proved or sent without a new dialog', async () => {
    const w = fakeWallet();
    render(ui(w));
    type('0.5');
    await forceOnce();
    await waitFor(() => expect(w.send).toHaveBeenCalledTimes(1));
    const [plan1, opt1] = w.prepare.mock.calls[0] as unknown as [PaymentPlan, { forceHeld: unknown }];
    expect(opt1.forceHeld).toEqual({ ack: HOLD_FORCE_ACK, planId: plan1.id, reason: FORCE_REASON.send });
    fireEvent.click(await screen.findByRole('button', { name: s.another }));
    await act(async () => type('0.5'));
    await settle();
    expect(await screen.findByTestId('v2-money-hold')).toBeInTheDocument();
    expect(screen.queryByTestId('v2-hold-forced')).toBeNull();
    expect(screen.queryByTestId('v2-force-dialog')).toBeNull();
    expect(w.prepare).toHaveBeenCalledTimes(1);
    expect(w.send).toHaveBeenCalledTimes(1);
    // a second payment takes the whole confirmation again, for its own plan
    await forceOnce();
    await waitFor(() => expect(w.send).toHaveBeenCalledTimes(2));
    const [plan2, opt2] = w.prepare.mock.calls[1] as unknown as [PaymentPlan, { forceHeld: { planId: string } }];
    expect(plan2.id).not.toBe(plan1.id);
    expect(opt2.forceHeld.planId).toBe(plan2.id);
  });

  it('C1: a force confirmed for 0.5 does not come back when the amount goes to 0.6 and back to 0.5, nor through the "0.5" a longer amount passes by', async () => {
    const w = fakeWallet();
    w.prepare.mockImplementationOnce(() => new Promise(() => {}) as never); // the first proof never ends
    render(ui(w));
    type('0.5');
    await forceOnce();
    expect(w.prepare).toHaveBeenCalledTimes(1);
    await act(async () => type('0.6', null));
    expect(await screen.findByTestId('v2-money-hold')).toBeInTheDocument();
    await act(async () => type('0.5', null));
    await settle();
    expect(screen.getByTestId('v2-money-hold')).toBeInTheDocument();
    await act(async () => type('0.55', null));
    await act(async () => type('0.5', null));
    await settle();
    expect(w.prepare).toHaveBeenCalledTimes(1);
    expect(w.send).not.toHaveBeenCalled();
    expect(screen.queryByTestId('v2-hold-forced')).toBeNull();
  });

  it('D64, the link payee: a held link payment is someone else\'s payment: queued, with no take-back folded or not, and nothing is proved', async () => {
    const w = fakeWallet(HELD);
    render(ui(w));
    fireEvent.click(screen.getByTestId('v2-by-link'));
    type('0.5', null);
    const block = await screen.findByTestId('v2-money-hold');
    fireEvent.click(within(block).getByTestId('v2-hold-line-more'));
    expect(screen.queryByTestId('v2-hold-line-take-back')).toBeNull();
    expect(screen.getByTestId('v2-hold-queue').textContent).toBe(en.hold.queue.button);
    await settle();
    expect(w.prepare).not.toHaveBeenCalled();
    expect(w.send).not.toHaveBeenCalled();
  });

  it('D64, a request: the same, whatever the guard says of the payee (only ownExit "own" is the user\'s own money)', async () => {
    const w = fakeWallet(HELD);
    render(ui(w));
    type('0.5', OPEN);
    const block = await screen.findByTestId('v2-money-hold');
    fireEvent.click(within(block).getByTestId('v2-hold-line-more'));
    expect(screen.queryByTestId('v2-hold-line-take-back')).toBeNull();
    expect(screen.getByTestId('v2-hold-queue')).toBeEnabled();
    await settle();
    expect(forcedCalls(w)).toHaveLength(0);
  });

  it('C2: with the sent card on screen after a forced send, a re-created wallet view plans, proves and sends nothing', async () => {
    const w1 = fakeWallet();
    const r = render(ui(w1));
    type('0.5');
    await forceOnce();
    await waitFor(() => expect(w1.send).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(s.sentBody.replace('{slot}', '4242'))).toBeInTheDocument();
    const w2 = fakeWallet();
    await act(async () => r.rerender(ui(w2)));
    await settle();
    expect(w2.planPayment).not.toHaveBeenCalled();
    expect(w2.prepare).not.toHaveBeenCalled();
    expect(w2.send).not.toHaveBeenCalled();
    expect(w1.send).toHaveBeenCalledTimes(1);
  });

  it('C2: a language switch with the sent card on screen sends nothing again', async () => {
    const w = fakeWallet();
    render(ui(w));
    type('0.5');
    await forceOnce();
    await waitFor(() => expect(w.send).toHaveBeenCalledTimes(1));
    const plans = w.planPayment.mock.calls.length;
    await setLang('fr');
    await waitFor(() => expect(document.body.textContent).toContain(fr.v2.send.another));
    await settle();
    expect(w.planPayment.mock.calls.length).toBe(plans);
    expect(w.prepare).toHaveBeenCalledTimes(1);
    expect(w.send).toHaveBeenCalledTimes(1);
  });

  it('C2: the wallet view re-created DURING the forced send: the send in flight ends once, the new view is asked for no forced payment', async () => {
    const w1 = fakeWallet();
    let land: (r: { planId: string; attempts: number; slot: bigint }) => void = () => {};
    w1.send.mockImplementationOnce(() => new Promise((ok) => { land = ok; }));
    const r = render(ui(w1));
    type('0.5');
    await forceOnce();
    await waitFor(() => expect(w1.send).toHaveBeenCalledTimes(1));
    const w2 = fakeWallet();
    await act(async () => r.rerender(ui(w2)));
    await settle();
    // the new view planned the payment (it is still typed) and holds it: no force carried over
    expect(forcedCalls(w2)).toHaveLength(0);
    expect(w2.send).not.toHaveBeenCalled();
    await act(async () => land({ planId: 'pay', attempts: 1, slot: 4242n }));
    expect(await screen.findByText(s.sentBody.replace('{slot}', '4242'))).toBeInTheDocument();
    await settle();
    expect(w1.send).toHaveBeenCalledTimes(1);
    expect(w2.send).not.toHaveBeenCalled();
    expect(forcedCalls(w2)).toHaveLength(0);
  });

  it('sec H2 scenario C: a forced send that failed is not sent again by itself; the Send button sends it once more, on a press', async () => {
    const w = fakeWallet();
    w.send.mockRejectedValueOnce(Object.assign(new Error('relayer'), { code: 'send-failed' }));
    const r = render(ui(w));
    type('0.5');
    await forceOnce();
    await waitFor(() => expect(w.send).toHaveBeenCalledTimes(1));
    await settle();
    expect(w.send).toHaveBeenCalledTimes(1);
    // the confirmation stands for this plan: the screen says what was chosen and offers the way back
    expect(screen.getByTestId('v2-hold-forced').textContent).toContain(en.hold.send.forcedChosenOwn);
    const button = screen.getByRole('button', { name: s.button });
    await waitFor(() => expect(button).toBeEnabled());
    await act(async () => fireEvent.click(button));
    await waitFor(() => expect(w.send).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(s.sentBody.replace('{slot}', '4242'))).toBeInTheDocument();
    // and a re-plan after a failure (the language switched) drops the confirmation instead of sending
    const w2 = fakeWallet();
    w2.send.mockRejectedValueOnce(Object.assign(new Error('relayer'), { code: 'send-failed' }));
    r.unmount();
    render(ui(w2));
    type('0.5');
    await forceOnce();
    await waitFor(() => expect(w2.send).toHaveBeenCalledTimes(1));
    await setLang('fr');
    await settle();
    expect(w2.send).toHaveBeenCalledTimes(1);
    expect(forcedCalls(w2)).toHaveLength(1);
    expect(screen.getByTestId('v2-money-hold').textContent).toContain(fr.hold.send.heldTitleOwn);
  });

  it('control: an ordinary, unforced send is sent once; a re-created wallet view with the sent card on screen proves nothing', async () => {
    const SENDS = { verdict: 'send', crowd: 41, threshold: 20, reasons: [], waitSeconds: 0, youngNote: false } as unknown as GuardVerdict;
    const w1 = fakeWallet(SENDS);
    const r = render(ui(w1));
    type('0.5');
    const button = await screen.findByRole('button', { name: s.button });
    await waitFor(() => expect(button).toBeEnabled());
    await act(async () => fireEvent.click(button));
    await waitFor(() => expect(w1.send).toHaveBeenCalledTimes(1));
    const w2 = fakeWallet(SENDS);
    await act(async () => r.rerender(ui(w2)));
    await settle();
    expect(w2.prepare).not.toHaveBeenCalled();
    expect(w2.send).not.toHaveBeenCalled();
  });
});

describe('sec H1 on the screen: an address paid before that the hold holds (D64 with D61: not the user\'s own money)', () => {
  const LINKED = { ...HELD, ownExit: 'linked', exitHeld: true, reasons: [{ code: 'timing', blocking: true, detail: 'x' }, { code: 'fresh-money', blocking: true, detail: 'x' }] } as unknown as GuardVerdict;

  it('shows the hold (not the own withdrawal\'s screen), queued like a payment to someone else; never taken back, and nothing reaches the withdrawal', async () => {
    const w = fakeWallet(LINKED);
    render(ui(w));
    type('0.5', ADDRESS);
    const block = await screen.findByTestId('v2-money-hold');
    expect(screen.getByTestId('v2-money-hold-title').textContent).toBe(en.hold.send.heldTitle);
    expect(screen.queryByTestId('v2-guard-hold')).toBeNull();
    expect(screen.queryByTestId('v2-own-withdraw')).toBeNull();
    fireEvent.click(within(block).getByTestId('v2-hold-line-more'));
    expect(screen.queryByTestId('v2-hold-line-take-back')).toBeNull();
    await act(async () => fireEvent.click(screen.getByTestId('v2-hold-queue')));
    await screen.findByTestId('v2-schedule-held');
    expect(screen.queryByTestId('v2-force-dialog')).toBeNull();
    await settle();
    expect(w.withdraw).not.toHaveBeenCalled();
    expect(w.prepare).not.toHaveBeenCalled();
    expect(w.send).not.toHaveBeenCalled();
  });
});
