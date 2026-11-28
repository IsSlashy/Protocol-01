import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import en from '@/i18n/en';
import { PayV2Context, type PayV2Value } from '@/lib/pay-v2/wire';
import type { GuardVerdict, HoldView, PaymentPlan } from '@/lib/pay-v2/core';

/**
 * The hold on money just added in the partner frame and in its funding tab (hold part 2; founder D39, D45, D47): a
 * frame whose own balance is held proves nothing, pays nothing and tells the partner's page nothing (no status, and
 * the fixed box keeps its height). Part 6 (D63, D64, founder 2026-11-28): the funding tab pays a request, so it is
 * never forced; held, it is queued with its estimate and Stop; a plan that would deposit first, while the hold is on,
 * has no button, because that money could never pay this request (D47 x D64, reading (a), a founder question).
 */

const LOOFTA = 'https://www.loofta.com';
const ID = 'abcdef0123456789';
const OPEN = (() => {
  const raw = Uint8Array.from({ length: 233 }, (_, i) => (i === 0 ? 1 : 7));
  raw.fill(0, 217, 225);
  return Buffer.from(raw).toString('base64url');
})();
const h = en.hold;
const view = (o: Partial<HoldView> = {}): HoldView => ({ state: 'held', others: 4, of: 40, held: 1, afterRequest: false, ...o });
const HELD: GuardVerdict = { verdict: 'hold', crowd: 3, threshold: 20, reasons: [{ code: 'fresh-money', blocking: true, detail: 'x' }], waitSeconds: null, youngNote: false, hold: view() };
const AFTER: GuardVerdict = { ...HELD, hold: view({ afterRequest: true }) };

const live: { value: PayV2Value } = { value: { wallet: null, depositSigner: null } };
vi.mock('@/components/WalletProvider', () => ({ WalletProvider: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('next/dynamic', () => ({
  default: () => (props: { children?: ReactNode }) => <PayV2Context.Provider value={live.value}>{props.children}</PayV2Context.Provider>,
}));
vi.mock('@solana/wallet-adapter-react', () => ({ useConnection: () => ({ connection: { getSlot: async () => 1_000 } }), useWallet: () => ({}) }));
vi.mock('@/lib/v2/live/idbStore', () => {
  const kv = new Map<string, Uint8Array>();
  return { idbStore: () => ({ get: async (k: string) => kv.get(k), put: async (k: string, v: Uint8Array) => void kv.set(k, v) }) };
});
vi.mock('@/lib/embed/confirmGate', () => ({ useConfirmGate: () => ({ armed: true, press: () => {}, accepts: () => true, disarm: () => {}, covered: false }) }));

function wallet(o: { ready: bigint; guards: GuardVerdict[] }) {
  const guards = [...o.guards];
  let n = 0;
  const listeners = new Set<(e: { kind: string }) => void>();
  return {
    balance: () => ({ v2: { ready: o.ready, maturing: [] }, v1: { lamports: 0n }, totalLamports: o.ready }),
    poolParams: () => ({ F: 650_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10_000_000_000n, doors: [] }),
    planPayment: vi.fn((p: { to: PaymentPlan['to']; amountLamports: bigint }) => {
      const guard = guards.length > 1 ? guards.shift()! : guards[0];
      return { id: `pay:${++n}`, route: { route: 'v2' }, amount: p.amountLamports, to: p.to, guard, fee: 650_000n, abandonLamports: 0n } as PaymentPlan;
    }),
    prepare: vi.fn(async (plan: PaymentPlan, opt?: { forceHeld?: unknown }) => ({ plan: opt?.forceHeld ? { ...plan, guard: { ...plan.guard, verdict: 'send' as const, forced: true } } : plan, proofStartedAt: 1, cancel: vi.fn() })),
    send: vi.fn(async () => ({ planId: 'p', attempts: 1, slot: 5n })),
    createRequest: vi.fn(async () => ({ id: 'r1', text: OPEN })),
    planPaymentTopUp: vi.fn(() => (o.ready > 0n ? [] : [10_000_000n])),
    twoDoorReach: () => 5_000_000_000n,
    moneyHold: vi.fn(() => view({ state: 'ready', others: 40, held: 0 })),
    requestSeen: vi.fn(() => 1),
    deposit: vi.fn(async () => 'sig'),
    on: (l: (e: { kind: string }) => void) => (listeners.add(l), () => listeners.delete(l)),
    emit: () => [...listeners].forEach((l) => l({ kind: 'noteReady' })),
    syncState: () => ({ everSynced: true }),
  };
}
const signer = { address: 'W', sendDeposit: vi.fn(async () => 'sig') };

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('the funding tab of a partner frame under the hold', () => {
  async function fund(w: ReturnType<typeof wallet>, onDone = vi.fn()) {
    const { FundStep } = await import('@/components/embed/PairPage');
    render(
      <PayV2Context.Provider value={{ wallet: w as never, depositSigner: signer }}>
        <FundStep request={OPEN} min={50_000_000n} name="Loofta" onDone={onDone} />
      </PayV2Context.Provider>,
    );
    return onDone;
  }

  it('a funding that would deposit first, while the hold is on: said before any click that money added here could never pay this request, and no button deposits for it', async () => {
    const w = wallet({ ready: 0n, guards: [AFTER] });
    await fund(w);
    // (with the moment this page first showed a request of this partner: a frame that asks again changes nothing)
    expect(w.requestSeen).toHaveBeenCalledWith(OPEN, expect.any(Number));
    expect(screen.getByTestId('pair-fund-hold').textContent).toBe(h.pair.deposit.replaceAll('{name}', 'Loofta'));
    expect(screen.getByTestId('pair-fund-button')).toBeDisabled();
    fireEvent.click(screen.getByTestId('pair-fund-button'));
    await act(async () => {});
    expect(w.deposit).not.toHaveBeenCalled();
    expect(w.planPayment).not.toHaveBeenCalled();
    expect(screen.getByTestId('pair-fund').textContent).not.toMatch(/Send now/);
  });

  it('a funding from a standing balance says nothing of a hold before the click', async () => {
    await fund(wallet({ ready: 2_000_000_000n, guards: [{ ...HELD, verdict: 'send', hold: view({ state: 'ready' }) }] }));
    expect(screen.getByTestId('pair-fund-plan').textContent).toBe(en.v2.pairPage.fundFromBalance);
    expect(screen.queryByTestId('pair-fund-hold')).toBeNull();
  });

  it('held: queued (D63) with the partner\'s line, its estimate and Stop; no way to send it sooner, folded or not; it leaves unforced once the hold ends', async () => {
    const READY_SEND: GuardVerdict = { ...HELD, verdict: 'send', reasons: [], hold: view({ state: 'ready', others: 40, held: 0 }) };
    const w = wallet({ ready: 2_000_000_000n, guards: [HELD, HELD, READY_SEND] });
    const onDone = await fund(w);
    await act(async () => fireEvent.click(screen.getByTestId('pair-fund-button')));
    const held = await screen.findByTestId('pair-fund-held');
    expect(held.textContent).toContain(h.pair.held.replace('{name}', 'Loofta'));
    expect(screen.getByTestId('pair-fund-estimate').textContent).toBe(h.queue.noEstimate);
    expect(screen.getByTestId('pair-fund-state').textContent).toContain(h.queue.line);
    expect(held.textContent).not.toMatch(/\d/);
    expect(screen.getByTestId('pair-fund-stop')).toBeInTheDocument();
    expect(w.prepare).not.toHaveBeenCalled();
    // part 5 (the review's section 7): this tab's line is the one of a PAYMENT, to a request: unfolded, it says that
    // the count is of wallets that could pay this amount, and that a payment in parts is counted part by part; never
    // the balance card's sentence. Part 6: how the estimate is made, and no take-back (someone else's request)
    fireEvent.click(within(held).getByTestId('pair-fund-hold-line-more'));
    const detail = within(held).getByTestId('pair-fund-hold-line-detail').textContent!;
    expect(detail).toContain(h.line.amountPayment);
    expect(detail).toContain(h.line.partsAlone);
    expect(detail).not.toContain(h.line.amountBalance);
    expect(within(held).getByTestId('pair-fund-hold-line-estimate-how').textContent).toBe(h.queue.how);
    expect(within(held).queryByTestId('pair-fund-hold-line-take-back')).toBeNull();
    for (const id of ['pair-fund-now', 'v2-force-dialog']) expect(screen.queryByTestId(id)).toBeNull();
    // the hold ends: it leaves by itself, unforced
    await act(async () => w.emit());
    await act(async () => w.emit());
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(w.send).toHaveBeenCalledTimes(1);
    for (const c of w.prepare.mock.calls) expect((c as unknown as [PaymentPlan, { forceHeld?: unknown } | undefined])[1]?.forceHeld).toBeUndefined();
  });

  it('held after the request: the line says waiting does not help; Stop ends it and nothing was sent', async () => {
    const w = wallet({ ready: 2_000_000_000n, guards: [AFTER] });
    await fund(w);
    await act(async () => fireEvent.click(screen.getByTestId('pair-fund-button')));
    expect((await screen.findByTestId('pair-fund-state')).textContent).toContain(h.send.waitingAfterRequest);
    expect(screen.getByTestId('pair-fund-held').textContent).toContain(h.line.afterRequest);
    expect(screen.getByTestId('pair-fund-held').textContent).not.toMatch(/\d/);
    // waiting does not help here: no queue words, no estimate, and nothing that sends it sooner
    for (const id of ['pair-fund-estimate', 'pair-fund-now', 'pair-fund-hold-line-take-back']) expect(screen.queryByTestId(id)).toBeNull();
    await act(async () => fireEvent.click(screen.getByTestId('pair-fund-stop')));
    await waitFor(() => expect(screen.getByTestId('pair-fund').getAttribute('data-phase')).toBe('cancelled'));
    expect(w.send).not.toHaveBeenCalled();
  });
});

describe('a partner frame whose own balance is held', () => {
  let parent: { postMessage: ReturnType<typeof vi.fn> };
  const posted = () => parent.postMessage.mock.calls;
  function deliver(origin: string, source: unknown, data: unknown) {
    const e = new Event('message');
    Object.defineProperties(e, { origin: { value: origin }, source: { value: source }, data: { value: data } });
    act(() => {
      window.dispatchEvent(e);
    });
  }
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    parent = { postMessage: vi.fn() };
    Object.defineProperty(window, 'parent', { value: parent, configurable: true });
  });
  afterEach(() => {
    window.history.replaceState(null, '', '/');
    Object.defineProperty(window, 'parent', { value: window, configurable: true });
  });

  async function open(w: ReturnType<typeof wallet>, layout: 'inline' | 'page') {
    if (layout === 'inline') window.history.replaceState(null, '', '/embed/loofta?layout=inline');
    live.value = { wallet: w as never, depositSigner: null, privateBalance: null, opening: false };
    const { default: EmbedFrame } = await import('@/components/embed/EmbedFrame');
    render(<EmbedFrame integratorId="loofta" />);
    deliver(LOOFTA, parent, { type: 'styx:open', v: 2, id: ID, mode: 'link', amount: '0.25' });
  }

  it('proves nothing and pays nothing; it says it is held and offers the same payment on styx.cash, with the hold nowhere in that link', async () => {
    const w = wallet({ ready: 1_000_000_000n, guards: [HELD] });
    await open(w, 'page');
    expect((await screen.findByTestId('embed-held')).textContent).toBe(h.frame.heldLong);
    const out = screen.getByTestId('embed-held-out') as HTMLAnchorElement;
    expect(out.textContent).toBe(h.frame.open);
    expect(out.getAttribute('target')).toBe('_blank');
    expect(out.getAttribute('href')).not.toMatch(/held|hold|ready|others|40/i);
    await act(async () => {});
    expect(w.prepare).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('embed-confirm'));
    await act(async () => {});
    expect(w.send).not.toHaveBeenCalled();
    expect(screen.queryByTestId('embed-failed')).toBeNull();
  });

  it('correctness review M2: the held line is the current plan\'s: an amount the balance no longer covers takes it, and its styx.cash offer, away', async () => {
    const w = wallet({ ready: 1_000_000_000n, guards: [HELD] });
    await open(w, 'page');
    expect(await screen.findByTestId('embed-held')).toBeInTheDocument();
    expect(screen.getByTestId('embed-held-out')).toBeInTheDocument();
    // the partner raises the amount above the balance: the frame offers its funding, and says nothing of a hold
    deliver(LOOFTA, parent, { type: 'styx:amount', v: 2, id: ID, amount: '3' });
    await act(async () => {});
    expect(screen.queryByTestId('embed-held')).toBeNull();
    expect(screen.queryByTestId('embed-held-out')).toBeNull();
    // back to an amount it covers, and still held: the line is back with its plan
    deliver(LOOFTA, parent, { type: 'styx:amount', v: 2, id: ID, amount: '0.25' });
    expect(await screen.findByTestId('embed-held')).toBeInTheDocument();
    // a plan that fails takes it away too
    w.planPayment.mockImplementation(() => { throw Object.assign(new Error('tree'), { code: 'tree' }); });
    deliver(LOOFTA, parent, { type: 'styx:amount', v: 2, id: ID, amount: '0.3' });
    await act(async () => {});
    expect(screen.queryByTestId('embed-held')).toBeNull();
  });

  it('the partner\'s page hears nothing of it: the same messages, of the same sizes, held or not', async () => {
    const run = async (g: GuardVerdict) => {
      parent.postMessage.mockClear();
      const w = wallet({ ready: 1_000_000_000n, guards: [g] });
      await open(w, 'inline');
      await screen.findByTestId('embed-link');
      await act(async () => {});
      const box = screen.getByTestId('embed-box').style.height;
      const msgs = posted().map(([m, target]) => JSON.stringify([m, target]));
      document.body.innerHTML = '';
      return { box, msgs };
    };
    const held = await run(HELD);
    const ready = await run({ ...HELD, verdict: 'send', hold: view({ state: 'ready' }) });
    expect(held.msgs).toEqual(ready.msgs);
    expect(held.box).toBe(ready.box);
    for (const m of held.msgs) expect(m).not.toMatch(/held|hold|others/i);
  });

  it('inline: one line and one action, the longer words as the tooltip', async () => {
    const w = wallet({ ready: 1_000_000_000n, guards: [HELD] });
    await open(w, 'inline');
    const line = await screen.findByTestId('embed-held');
    expect(line.textContent).toBe(h.frame.held);
    expect(line.getAttribute('title')).toBe(h.frame.heldLong);
    expect(screen.getByTestId('embed-held-out').textContent).toBe(h.frame.open);
    expect(screen.queryByTestId('embed-confirm')).toBeNull();
  });
});
