import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup as cleanupRender, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { deriveKeys, msFromWords, partnerBalanceWords, wordsOf } from '@protocol-01/pool-core/keys';
import { PayV2Context, type PayV2Value } from '@/lib/pay-v2/wire';
import { integratorById } from '@/lib/embed/integrators';
import type { ScheduleState } from '@/lib/pay-v2/scheduled';
import { DEFAULT_POOL_PARAMS, oneDoorReach, planPaymentTopUp, twoDoorReach } from '@protocol-01/pool-core';
import en from '@/i18n/en';
import { fundingPlan } from '@/lib/embed/funding';

/** privacy-2026-11 fix 2: the zero rng draws the first top-up the core offers, the smallest door (the plan of before) */
const first = { fill: (o: Uint8Array) => void o.fill(0) };

/**
 * sdkv2-2026-10-17, founder pick "a styx.cash tab, once": the light tab /embed/pair. Inside the user's open balance it
 * posts the partner balance's words (derived, never this balance's own) to the frame that opened it, addressed to
 * styx.cash's origin alone; then funds what the frame asks with ONE amount and ONE button (r3 and r4: the whole send
 * form hid a failed deposit; sdkux-2026-10-17: the amount is the user's, the shortfall by default and at least, with
 * one door at most); closes itself once the payment left.
 */

const NONCE = '0123456789abcdef0123456789abcdef';
const MAIN = wordsOf(new Uint8Array(32).fill(7));
const REQUEST = 'R'.repeat(311);
const ask = () => ({ integrator: integratorById('loofta')!, nonce: NONCE });
const balance = { backup: () => ({ wordsNoted: true, urgent: false }), confirm: async () => true, words: async () => [...MAIN], markWordsNoted: async () => {}, canRestore: () => false, restore: async () => {}, cannotOpen: false };
const runs = vi.hoisted(() => ({ calls: [] as { pieces: bigint[]; amountLamports: bigint; to: unknown; chain?: string; onState: (s: ScheduleState) => void; cancelled?: number }[] }));
vi.mock('@/lib/pay-v2/scheduled', async (orig) => ({
  ...(await orig<object>()),
  scheduleSend: (o: (typeof runs.calls)[number]) => {
    runs.calls.push(o);
    return {
      cancel: () => {
        o.cancelled = (o.cancelled ?? 0) + 1;
      },
      done: Promise.resolve(),
    };
  },
}));
// the frame's ask is an open request of the partner balance (no amount in it); `priced` stands for one that names one
const req = vi.hoisted(() => ({ priced: 0n }));
vi.mock('@/lib/pay-v2/amount', async (orig) => ({ ...(await orig<object>()), requestAmount: () => req.priced, parseRecipient: (s: string) => ({ kind: 'request', text: s }) }));

// the user's own balance: its notes, read by the core's own one-door planner
// privacy-2026-11 fix 2: the core's draw, the smallest door unless a test asks for the second
const draw: { rng: { fill(o: Uint8Array): void } } = { rng: first };
const second = { fill: (o: Uint8Array) => void o.set([0, 0, 0, 1]) };
const held = { notes: [] as bigint[] };
// the pool the tab reads: no deposit fee by default; `fee` switches on the launch fee (100 bps, verify8 L1)
const pool = { fee: false };
const params = () => (pool.fee ? { ...DEFAULT_POOL_PARAMS, depositFeeBps: 100n } : DEFAULT_POOL_PARAMS);
const P = DEFAULT_POOL_PARAMS;
const wallet = {
  poolParams: () => params(),
  balance: () => {
    const sum = held.notes.reduce((a, b) => a + b, 0n);
    return { v2: { ready: sum, maturing: [] }, v1: { lamports: 0n }, totalLamports: sum };
  },
  planPaymentTopUp: vi.fn((o: { amountLamports: bigint; oneDoor?: boolean }) => planPaymentTopUp({ ...o, params: params(), notes: held.notes, rng: draw.rng })),
  oneDoorReach: () => oneDoorReach({ params: params(), notes: held.notes }),
  twoDoorReach: () => twoDoorReach({ params: params(), notes: held.notes }),
  syncState: () => ({ everSynced: true }),
  on: () => () => {},
  // /app's saved scheduled send: the tab must never write one (a stray payment to a partner resumed later)
  scheduleStore: { load: vi.fn(async () => null), save: vi.fn(async () => {}), clear: vi.fn(async () => {}) },
};
const signer = { address: 'W', sendDeposit: vi.fn(async () => 'sig'), funders: async () => [] };

function deliver(origin: string, source: unknown, data: unknown) {
  const e = new Event('message');
  Object.defineProperties(e, { origin: { value: origin }, source: { value: source }, data: { value: data } });
  act(() => {
    window.dispatchEvent(e);
  });
}

let opener: { postMessage: ReturnType<typeof vi.fn>; closed: boolean };
const show = async (walletLamports?: () => Promise<bigint>) => {
  const { PairBridge } = await import('@/components/embed/PairPage');
  const value = { wallet, depositSigner: signer, privateBalance: balance } as unknown as PayV2Value;
  return render(
    <PayV2Context.Provider value={value}>
      <PairBridge ask={ask()} opener={opener as unknown as Window} walletLamports={walletLamports} />
    </PayV2Context.Provider>,
  );
};

const FUND = { type: 'styx:fund', v: 1, nonce: NONCE, request: REQUEST, min: '3150000' };
const amountField = () => screen.getByTestId('pair-fund-amount') as HTMLInputElement;
const type = (v: string) => fireEvent.change(amountField(), { target: { value: v } });

beforeEach(() => {
  opener = { postMessage: vi.fn(), closed: false };
  runs.calls.length = 0;
  wallet.scheduleStore.save.mockClear();
  wallet.planPaymentTopUp.mockClear();
  held.notes = [];
  req.priced = 0n;
  pool.fee = false;
  draw.rng = first;
});
afterEach(() => vi.restoreAllMocks());

describe('the light pairing tab', () => {
  it('posts the derived words alone, to styx.cash origin alone; what crosses cannot open the main balance', async () => {
    await show();
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    const [msg, target] = opener.postMessage.mock.calls[0];
    expect(target).toBe(window.location.origin);
    expect(msg).toEqual({ type: 'styx:pair', v: 1, integrator: 'loofta', nonce: NONCE, words: partnerBalanceWords(MAIN, 'loofta') });
    expect(JSON.stringify(msg)).not.toContain(MAIN.join(' '));
    // what crosses opens the partner balance and nothing else: not the main secret, none of the main balance's keys
    const crossed = msFromWords(msg.words);
    const main = msFromWords(MAIN);
    const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
    expect(hex(crossed)).not.toBe(hex(main));
    for (let i = 0; i + 8 <= 32; i++) expect(hex(crossed)).not.toContain(hex(main.subarray(i, i + 8)));
    const [km, kp] = [deriveKeys(main), deriveKeys(crossed)];
    for (const k of ['sk', 'bk', 'self'] as const) expect(hex(kp[k]), k).not.toBe(hex(km[k]));
    expect(JSON.stringify(msg)).not.toContain(hex(main));
  });

  it('a funding ask: one amount, the shortfall by default, one button; it deposits one door and pays; closes once the payment left', async () => {
    const close = vi.spyOn(window, 'close').mockImplementation(() => {});
    await show(async () => 20_000_000n);
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    // a funding ask from the partner's origin, another window, another nonce, a damaged request or minimum: ignored
    deliver('https://www.loofta.com', opener, FUND);
    deliver(window.location.origin, {}, FUND);
    deliver(window.location.origin, opener, { ...FUND, nonce: NONCE.replace('0', '1') });
    deliver(window.location.origin, opener, { ...FUND, request: 'x' });
    deliver(window.location.origin, opener, (({ min: _min, ...noMin }) => noMin)(FUND));
    for (const min of ['0', '-5', '3.15', '10000000001', '', 3150000, null]) deliver(window.location.origin, opener, { ...FUND, min });
    expect(screen.queryByTestId('pair-fund')).toBeNull();
    deliver(window.location.origin, opener, FUND);
    expect(amountField().value).toBe('0.00315');
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
    const button = screen.getByTestId('pair-fund-button');
    expect(button.textContent).toBe('Add 0.00315 SOL to Loofta');
    // both said before the click: the one deposit, and what of it stays in the user's own balance
    expect(screen.getByTestId('pair-fund-plan').textContent).toBe('Your wallet deposits 0.01 SOL in one deposit, the smallest size that fits. What is left, 0.0062 SOL, stays in your Styx balance.');
    fireEvent.click(button);
    await waitFor(() => expect(runs.calls).toHaveLength(1));
    expect(runs.calls[0]).toMatchObject({ pieces: [10_000_000n], amountLamports: 3_150_000n, to: { kind: 'request', text: REQUEST } });
    // the core's planner, one door only
    expect(wallet.planPaymentTopUp).toHaveBeenCalledWith({ amountLamports: 3_150_000n, oneDoor: true });
    act(() => runs.calls[0].onState({ phase: 'depositing', n: 1, count: 1 }));
    expect(screen.getByTestId('pair-fund-state').textContent).toContain('Deposit 1 of 1');
    // framedesign-2026-10-20 (founder): the deposit's wait beside the ferryman, larger than in the frame; no spinner
    const ferry = screen.getByTestId('pair-fund-state').querySelector<SVGElement>('[data-testid="ferry"]')!;
    expect(ferry.style.height).toBe('3rem');
    expect(document.querySelector('.animate-spin')).toBeNull();
    // the plan was said before the click; once funding, it is not drawn again from the moving balance (devnet r3)
    expect(screen.queryByTestId('pair-fund-plan')).toBeNull();
    expect(screen.queryByTestId('pair-fund-button')).toBeNull();
    vi.useFakeTimers();
    act(() => runs.calls[0].onState({ phase: 'sent', slot: 9n }));
    expect(screen.getByTestId('pair-done')).toBeInTheDocument();
    // lisavideo f2: the frame hears its payment left before the tab closes, to styx.cash's origin alone
    expect(opener.postMessage).toHaveBeenCalledWith({ type: 'styx:funded', v: 1, nonce: NONCE }, window.location.origin);
    act(() => {
      vi.advanceTimersByTime(1_600);
    });
    vi.useRealTimers();
    expect(close).toHaveBeenCalledTimes(1);
    // nothing saved for /app to resume
    expect(wallet.scheduleStore.save).not.toHaveBeenCalled();
  });

  it('a funding asked before the balance finished its first sync: the button wakes when the sync ends (r8)', async () => {
    let synced = false;
    const listeners: ((e: { kind: string }) => void)[] = [];
    const prev = { syncState: wallet.syncState, on: wallet.on };
    wallet.syncState = () => ({ everSynced: synced });
    wallet.on = ((l: (e: { kind: string }) => void) => {
      listeners.push(l);
      return () => {};
    }) as never;
    try {
      await show(async () => 20_000_000n);
      await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
      deliver(window.location.origin, opener, FUND);
      expect(screen.getByTestId('pair-fund-button')).toBeDisabled();
      synced = true;
      act(() => listeners.forEach((l) => l({ kind: 'syncState' })));
      expect(screen.getByTestId('pair-fund-button')).not.toBeDisabled();
    } finally {
      wallet.syncState = prev.syncState;
      wallet.on = prev.on;
    }
  });

  it('a wallet too low for the deposit is said plainly before anything is asked; a stop says why, with one Try again', async () => {
    let has = 10_000_000n;
    await show(async () => has);
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    deliver(window.location.origin, opener, FUND);
    fireEvent.click(screen.getByTestId('pair-fund-button'));
    // 0.01 door + 0.0001 fee margin, said in all; nothing asked of the wallet, nothing broadcast
    expect((await screen.findByTestId('pair-fund-low')).textContent).toBe('Your wallet holds 0.01 SOL; adding this needs 0.0101 SOL in all in it (the deposit and its network fee). Add SOL to your wallet, then try again.');
    expect(runs.calls).toHaveLength(0);
    expect(signer.sendDeposit).not.toHaveBeenCalled();
    expect(screen.getByTestId('pair-fund-button').textContent).toBe('Try again');
    // SOL added to the wallet: Try again funds
    has = 20_000_000n;
    fireEvent.click(screen.getByTestId('pair-fund-button'));
    await waitFor(() => expect(runs.calls).toHaveLength(1));
  });

  it('a scheduled send that stops shows why and offers Try again; nothing closes', async () => {
    const close = vi.spyOn(window, 'close').mockImplementation(() => {});
    await show(async () => 20_000_000n);
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    deliver(window.location.origin, opener, FUND);
    fireEvent.click(screen.getByTestId('pair-fund-button'));
    await waitFor(() => expect(runs.calls).toHaveLength(1));
    act(() => runs.calls[0].onState({ phase: 'depositing', n: 1, count: 1 }));
    act(() => runs.calls[0].onState({ phase: 'failed', error: Object.assign(new Error('x'), { code: 'deposit' }), deposited: false }));
    expect(screen.getByTestId('pair-fund-failed').textContent).toMatch(/^It stopped: /);
    expect(screen.getByTestId('pair-fund').getAttribute('data-phase')).toBe('failed');
    expect(screen.getByTestId('pair-fund-button').textContent).toBe('Try again');
    // no generic send form: the amount alone, no other button than Try again
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(close).not.toHaveBeenCalled();
    // Try again starts a new run
    fireEvent.click(screen.getByTestId('pair-fund-button'));
    await waitFor(() => expect(runs.calls).toHaveLength(2));
  });

  it('two clicks on the funding button in one batch fund once (verify6 probe P3)', async () => {
    await show(async () => 20_000_000n);
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    deliver(window.location.origin, opener, FUND);
    const button = screen.getByTestId('pair-fund-button');
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    await waitFor(() => expect(runs.calls.length).toBeGreaterThan(0));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(runs.calls).toHaveLength(1);
  });

  it('nothing to pay: done and closed at once', async () => {
    const close = vi.spyOn(window, 'close').mockImplementation(() => {});
    await show();
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    vi.useFakeTimers();
    // a request without a minimum, or a minimum without a request: ignored
    deliver(window.location.origin, opener, { type: 'styx:fund', v: 1, nonce: NONCE, request: null, min: '5' });
    expect(screen.queryByTestId('pair-done')).toBeNull();
    deliver(window.location.origin, opener, { type: 'styx:fund', v: 1, nonce: NONCE, request: null, min: null });
    expect(screen.getByTestId('pair-done')).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(1_600);
    });
    vi.useRealTimers();
    expect(close).toHaveBeenCalledTimes(1);
    expect(runs.calls).toHaveLength(0);
  });

  it('the user adds more than the shortfall: one door for it, its excess said and kept in the user own balance', async () => {
    await show(async () => 1_000_000_000n);
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    deliver(window.location.origin, opener, FUND);
    type('0.3');
    // the core's one-door choice for 0.3 SOL, said plainly with what stays in the user's own balance
    const door = planPaymentTopUp({ amountLamports: 300_000_000n, params: P, notes: [], oneDoor: true, rng: first })![0];
    expect(door).toBe(500_000_000n);
    expect(screen.getByTestId('pair-fund-plan').textContent).toBe('Your wallet deposits 0.5 SOL in one deposit, the smallest size that fits. What is left, 0.19935 SOL, stays in your Styx balance.');
    expect(screen.getByTestId('pair-fund-button').textContent).toBe('Add 0.3 SOL to Loofta');
    fireEvent.click(screen.getByTestId('pair-fund-button'));
    await waitFor(() => expect(runs.calls).toHaveLength(1));
    expect(runs.calls[0]).toMatchObject({ pieces: [door], amountLamports: 300_000_000n });
  });

  it('with the deposit fee (verify8 L1): the fee said, and what stays counts the door after its fee', async () => {
    pool.fee = true;
    await show(async () => 20_000_000n);
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    deliver(window.location.origin, opener, { ...FUND, min: '3150000' });
    type('0.004');
    // devnet r3 said 0.00535 SOL; with the fee 0.00525 SOL stays
    expect(screen.getByTestId('pair-fund-plan').textContent).toBe(
      'Your wallet deposits 0.01 SOL in one deposit, the smallest size that fits. What is left, 0.00525 SOL, stays in your Styx balance. Deposit fee: 0.0001 SOL, paid to the Styx treasury.',
    );
  });

  it('never below the shortfall: a smaller amount is said and the button stays off; a bad amount too', async () => {
    await show(async () => 1_000_000_000n);
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    deliver(window.location.origin, opener, FUND);
    type('0.003');
    expect(screen.getByTestId('pair-fund-amount-wrong').textContent).toBe('At least 0.00315 SOL: what this payment lacks.');
    expect(screen.getByTestId('pair-fund-button')).toBeDisabled();
    fireEvent.click(screen.getByTestId('pair-fund-button'));
    for (const v of ['abc', '0.0000000001', '11']) {
      type(v);
      expect(screen.getByTestId('pair-fund-button')).toBeDisabled();
      expect(screen.getByTestId('pair-fund-amount-wrong')).toBeInTheDocument();
    }
    await act(async () => {});
    expect(runs.calls).toHaveLength(0);
  });

  it('covered by the user own balance: nothing deposited, said so; the payment alone goes', async () => {
    held.notes = [500_000_000n];
    await show(async () => 0n);
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    deliver(window.location.origin, opener, FUND);
    type('0.2');
    expect(screen.getByTestId('pair-fund-plan').textContent).toBe('It comes from your Styx balance: nothing is deposited.');
    fireEvent.click(screen.getByTestId('pair-fund-button'));
    await waitFor(() => expect(runs.calls).toHaveLength(1));
    // no deposit, so the wallet's SOL is not even asked (it holds 0 here)
    expect(runs.calls[0]).toMatchObject({ pieces: [], amountLamports: 200_000_000n });
  });

  it('framedesign-2026-10-20 (founder): one door not enough, two deposits one after the other: the sizes, the fees and ONE warning line before any signature; the confirm runs them under one chained funding', async () => {
    pool.fee = true;
    await show(async () => 20_000_000_000n);
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    deliver(window.location.origin, opener, FUND);
    type('7');
    // the plan and the warning, on the screen before the click; nothing asked of the wallet yet
    expect(screen.getByTestId('pair-fund-plan').textContent).toBe('2 deposits from your wallet, one signature each: 5 + 5 SOL. What is left, 2.89935 SOL, stays in your Styx balance.');
    expect(screen.getByTestId('pair-fund-doors').textContent).toContain('Deposit fees: 0.1 SOL, paid to the Styx treasury.');
    expect(screen.getByTestId('pair-fund-warn').textContent).toBe(en.v2.pairPage.fundDoorsWarn);
    expect(screen.getAllByRole('note')).toHaveLength(1);
    const button = screen.getByTestId('pair-fund-button');
    expect(button.textContent).toBe('Add 7 SOL to Loofta in 2 deposits');
    expect(signer.sendDeposit).not.toHaveBeenCalled();
    expect(runs.calls).toHaveLength(0);
    fireEvent.click(button);
    await waitFor(() => expect(runs.calls).toHaveLength(1));
    expect(runs.calls[0]).toMatchObject({ pieces: [5_000_000_000n, 5_000_000_000n], amountLamports: 7_000_000_000n });
    expect(runs.calls[0].chain).toMatch(/^[0-9a-f]{32}$/);
    // the core's own planner: one door first, then two
    expect(wallet.planPaymentTopUp).toHaveBeenCalledWith({ amountLamports: 7_000_000_000n, oneDoor: true });
    expect(wallet.planPaymentTopUp).toHaveBeenCalledWith({ amountLamports: 7_000_000_000n });
    // between the deposits the user may stop
    act(() => runs.calls[0].onState({ phase: 'depositing', n: 2, count: 2 }));
    expect(screen.getByTestId('pair-fund-state').textContent).toContain('Deposit 2 of 2');
    fireEvent.click(screen.getByTestId('pair-fund-stop'));
    expect(runs.calls[0].cancelled).toBe(1);
    act(() => runs.calls[0].onState({ phase: 'cancelled', deposited: true, deposits: 1 }));
    expect(screen.getByTestId('pair-fund-partway').textContent).toBe('Stopped after 1 of 2 deposits. What was deposited stays in your Styx balance.');
    expect(screen.queryByTestId('pair-fund-stop')).toBeNull();
  });

  it('privacy-2026-11 fix 2: a drawn door the wallet cannot pay is drawn again within it, said, and runs at the next press', async () => {
    // 0.00315 SOL from an empty balance: the core offers 0.01 and 0.02 SOL; the draw gave 0.02, the wallet holds 0.015
    expect(planPaymentTopUp({ amountLamports: 3_150_000n, params: P, notes: [], oneDoor: true, rng: second })).toEqual([20_000_000n]);
    draw.rng = second;
    await show(async () => 15_000_000n);
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    deliver(window.location.origin, opener, FUND);
    expect(screen.getByTestId('pair-fund-plan').textContent).toContain('0.02 SOL');
    fireEvent.click(screen.getByTestId('pair-fund-button'));
    expect((await screen.findByTestId('pair-fund-redrawn')).textContent).toBe('Your wallet holds 0.015 SOL: the deposit is now 0.01 SOL. Check it and press again.');
    expect(screen.getByTestId('pair-fund-plan').textContent).toContain('0.01 SOL');
    expect(screen.queryByTestId('pair-fund-low')).toBeNull();
    expect(runs.calls).toHaveLength(0);
    fireEvent.click(screen.getByTestId('pair-fund-button'));
    await waitFor(() => expect(runs.calls).toHaveLength(1));
    expect(runs.calls[0].pieces).toEqual([10_000_000n]);
  });

  it('privacy-2026-11 fix 2: no door of the draw fits the wallet: said low, as before', async () => {
    draw.rng = second;
    await show(async () => 8_000_000n);
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    deliver(window.location.origin, opener, FUND);
    fireEvent.click(screen.getByTestId('pair-fund-button'));
    expect((await screen.findByTestId('pair-fund-low')).textContent).toContain('Your wallet holds 0.008 SOL');
    expect(screen.queryByTestId('pair-fund-redrawn')).toBeNull();
    expect(runs.calls).toHaveLength(0);
  });

  it('two doors: the wallet SOL check counts both deposits and their network fees before anything is asked', async () => {
    pool.fee = true;
    await show(async () => 6_000_000_000n);
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    deliver(window.location.origin, opener, FUND);
    type('7');
    fireEvent.click(screen.getByTestId('pair-fund-button'));
    expect((await screen.findByTestId('pair-fund-low')).textContent).toBe('Your wallet holds 6 SOL; adding this needs 10.0002 SOL in all in it (the deposit and its network fee). Add SOL to your wallet, then try again.');
    expect(runs.calls).toHaveLength(0);
  });

  it('one door: no warning, no chain, no Stop, as before', async () => {
    await show(async () => 20_000_000n);
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    deliver(window.location.origin, opener, FUND);
    expect(screen.queryByTestId('pair-fund-warn')).toBeNull();
    fireEvent.click(screen.getByTestId('pair-fund-button'));
    await waitFor(() => expect(runs.calls).toHaveLength(1));
    expect(runs.calls[0].chain).toBeUndefined();
    act(() => runs.calls[0].onState({ phase: 'depositing', n: 1, count: 1 }));
    expect(screen.queryByTestId('pair-fund-stop')).toBeNull();
  });

  it('the plan the user saw is the plan that runs: two doors needed since the draw are drawn first, with their warning, never signed unseen', async () => {
    await show(async () => 20_000_000_000n);
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    deliver(window.location.origin, opener, FUND);
    type('4.99');
    expect(screen.getByTestId('pair-fund-plan').textContent).toContain('Your wallet deposits 5 SOL in one deposit');
    expect(screen.queryByTestId('pair-fund-warn')).toBeNull();
    // the deposit fee switched on after the draw: one 5 SOL door no longer covers it
    pool.fee = true;
    fireEvent.click(screen.getByTestId('pair-fund-button'));
    await act(async () => {});
    expect(runs.calls).toHaveLength(0);
    expect(screen.getByTestId('pair-fund-warn')).toBeInTheDocument();
    expect(screen.getByTestId('pair-fund-button').textContent).toBe('Add 4.99 SOL to Loofta in 2 deposits');
    fireEvent.click(screen.getByTestId('pair-fund-button'));
    await waitFor(() => expect(runs.calls).toHaveLength(1));
    expect(runs.calls[0].pieces).toHaveLength(2);
  });

  it('a deposit that fails mid-plan: said with what was deposited; Try again deposits the rest under the same chained funding, warned again', async () => {
    pool.fee = true;
    await show(async () => 20_000_000_000n);
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    deliver(window.location.origin, opener, FUND);
    type('7');
    fireEvent.click(screen.getByTestId('pair-fund-button'));
    await waitFor(() => expect(runs.calls).toHaveLength(1));
    const chain = runs.calls[0].chain;
    act(() => runs.calls[0].onState({ phase: 'depositing', n: 2, count: 2 }));
    act(() => runs.calls[0].onState({ phase: 'failed', error: Object.assign(new Error('x'), { code: 'deposit-rejected' }), deposited: true, deposits: 1 }));
    // one line: what was deposited and why the next one stopped (never a bare "nothing was sent")
    expect(screen.getByTestId('pair-fund-failed').textContent).toBe(
      `1 of 2 deposits made; they stay in your Styx balance. The next one stopped: ${en.v2.errors.depositRejected}. Try again adds the rest.`,
    );
    expect(screen.queryByTestId('pair-fund-partway')).toBeNull();
    // the first door landed in the user's balance: the rest is one more door of the same chain, warned of again
    held.notes = [4_950_000_000n];
    type('7.0');
    expect(screen.getByTestId('pair-fund-plan').textContent).toContain('Your wallet deposits 5 SOL in one deposit');
    expect(screen.getByTestId('pair-fund-warn')).toBeInTheDocument();
    expect(screen.getByTestId('pair-fund-button').textContent).toBe('Try again');
    fireEvent.click(screen.getByTestId('pair-fund-button'));
    await waitFor(() => expect(runs.calls).toHaveLength(2));
    expect(runs.calls[1]).toMatchObject({ pieces: [5_000_000_000n], chain });
  });

  it('beyond two doors: a maximum is said as a maximum; lower the amount here, or in the partner card when the shortfall itself is beyond (the founder 10 SOL case)', async () => {
    const close = vi.spyOn(window, 'close').mockImplementation(() => {});
    pool.fee = true;
    await show(async () => 20_000_000_000n);
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    deliver(window.location.origin, opener, FUND);
    type('9.95');
    expect(screen.getByTestId('pair-fund-too-large').textContent).toBe('At most 9.89935 SOL can be added now: lower the amount above.');
    expect(screen.getByTestId('pair-fund-button')).toBeDisabled();
    expect(screen.queryByTestId('pair-fund-warn')).toBeNull();
    cleanupRender();
    // the founder's case: 9.99 SOL lacking for a 10 SOL payment
    opener = { postMessage: vi.fn(), closed: false };
    await show(async () => 20_000_000_000n);
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    deliver(window.location.origin, opener, { ...FUND, min: '9990000000' });
    expect(amountField().value).toBe('9.99');
    const said = screen.getByTestId('pair-fund-too-large').textContent!;
    expect(said).toBe('At most 9.89935 SOL can be added now: lower the amount in Loofta by at least 0.09065 SOL, then top up again.');
    expect(screen.getByTestId('pair-fund').textContent).not.toMatch(/at least [0-9.]+ SOL here|le plus qu/i);
    expect(screen.queryByTestId('pair-fund-button')).toBeNull();
    fireEvent.click(screen.getByTestId('pair-fund-back'));
    expect(close).toHaveBeenCalledTimes(1);
    expect(runs.calls).toHaveLength(0);
    expect(signer.sendDeposit).not.toHaveBeenCalled();
  });

  it('framedesign-2026-10-20: a new ask from the frame (the partner amount changed) resets the field to the new least; while a funding runs, the frame\'s "nothing more" does not close the tab under it', async () => {
    const close = vi.spyOn(window, 'close').mockImplementation(() => {});
    await show(async () => 20_000_000_000n);
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    deliver(window.location.origin, opener, { ...FUND, min: '9990000000' });
    expect(amountField().value).toBe('9.99');
    // the partner's card now says 1 SOL: the frame asks again, the field follows
    deliver(window.location.origin, opener, { ...FUND, min: '990000000' });
    expect(amountField().value).toBe('0.99');
    expect(screen.getByTestId('pair-fund').textContent).toContain('at least 0.99 SOL, what this payment lacks.');
    fireEvent.click(screen.getByTestId('pair-fund-button'));
    await waitFor(() => expect(runs.calls).toHaveLength(1));
    expect(runs.calls[0].amountLamports).toBe(990_000_000n);
    act(() => runs.calls[0].onState({ phase: 'depositing', n: 1, count: 1 }));
    // while it deposits: neither a close nor a new amount changes the run
    vi.useFakeTimers();
    deliver(window.location.origin, opener, { type: 'styx:fund', v: 1, nonce: NONCE, request: null, min: null });
    deliver(window.location.origin, opener, { ...FUND, min: '500000000' });
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    vi.useRealTimers();
    expect(screen.queryByTestId('pair-done')).toBeNull();
    expect(close).not.toHaveBeenCalled();
    expect(screen.getByTestId('pair-fund').getAttribute('data-phase')).toBe('depositing');
    // once the run stopped, the last amount asked shows
    act(() => runs.calls[0].onState({ phase: 'failed', error: Object.assign(new Error('x'), { code: 'deposit' }), deposited: false }));
    expect(amountField().value).toBe('0.5');
  });

  it('an ask whose request names its own amount is refused at the click: the amount is the user own', async () => {
    req.priced = 3_150_000n;
    await show(async () => 20_000_000n);
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    deliver(window.location.origin, opener, FUND);
    fireEvent.click(screen.getByTestId('pair-fund-button'));
    expect(await screen.findByTestId('pair-fund-failed')).toBeInTheDocument();
    expect(runs.calls).toHaveLength(0);
  });

  it('framedesign-2026-10-20: the wallet ask: once the user balance is open, the connected wallet and its self-link on the user own record go to the frame alone; then the tab closes', async () => {
    const close = vi.spyOn(window, 'close').mockImplementation(() => {});
    const { WalletBridge } = await import('@/components/embed/PairPage');
    const ADDR = '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU';
    const selfLinkFor = vi.fn(() => ({ kind: 'own-deposit-wallet', address: ADDR }));
    const value = { wallet: { ...wallet, selfLinkFor }, depositSigner: signer, privateBalance: balance } as unknown as PayV2Value;
    vi.useFakeTimers();
    render(
      <PayV2Context.Provider value={value}>
        <WalletBridge ask={{ ...ask(), purpose: 'wallet' }} opener={opener as unknown as Window} owner={ADDR} />
      </PayV2Context.Provider>,
    );
    expect(selfLinkFor).toHaveBeenCalledWith(ADDR);
    expect(opener.postMessage).toHaveBeenCalledWith({ type: 'styx:wallet', v: 1, nonce: NONCE, address: ADDR, selfLink: 'own-deposit-wallet' }, window.location.origin);
    expect(opener.postMessage).toHaveBeenCalledTimes(1);
    // no words cross for a wallet ask
    expect(JSON.stringify(opener.postMessage.mock.calls)).not.toContain('styx:pair');
    act(() => {
      vi.advanceTimersByTime(1_600);
    });
    vi.useRealTimers();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('opened by hand (no opener) or without an ask: refused, nothing sent', async () => {
    Object.defineProperty(window, 'opener', { value: null, configurable: true });
    window.history.replaceState(null, '', `/embed/pair#pair=loofta.${NONCE}`);
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    const { default: PairPage } = await import('@/components/embed/PairPage');
    render(<PairPage />);
    expect(screen.getByTestId('pair-refused')).toBeInTheDocument();
    expect(window.location.hash).toBe('');
    vi.unstubAllEnvs();
  });
});
