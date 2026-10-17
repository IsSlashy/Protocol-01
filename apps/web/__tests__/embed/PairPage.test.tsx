import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { deriveKeys, msFromWords, partnerBalanceWords, wordsOf } from '@protocol-01/pool-core/keys';
import { PayV2Context, type PayV2Value } from '@/lib/pay-v2/wire';
import { integratorById } from '@/lib/embed/integrators';
import type { ScheduleState } from '@/lib/pay-v2/scheduled';

/**
 * sdkv2-2026-10-17, founder pick "a styx.cash tab, once": the light tab /embed/pair. Inside the user's open balance it
 * posts the partner balance's words (derived, never this balance's own) to the frame that opened it, addressed to
 * styx.cash's origin alone; then funds exactly what the frame asks with ONE button (r3 and r4: the whole send form
 * hid a failed deposit); closes itself once the payment left.
 */

const NONCE = '0123456789abcdef0123456789abcdef';
const MAIN = wordsOf(new Uint8Array(32).fill(7));
const REQUEST = 'R'.repeat(311);
const ask = () => ({ integrator: integratorById('loofta')!, nonce: NONCE });
const balance = { backup: () => ({ wordsNoted: true, urgent: false }), confirm: async () => true, words: async () => [...MAIN], markWordsNoted: async () => {}, canRestore: () => false, restore: async () => {}, cannotOpen: false };
const runs = vi.hoisted(() => ({ calls: [] as { pieces: bigint[]; amountLamports: bigint; to: unknown; onState: (s: ScheduleState) => void }[] }));
vi.mock('@/lib/pay-v2/scheduled', async (orig) => ({
  ...(await orig<object>()),
  scheduleSend: (o: (typeof runs.calls)[number]) => {
    runs.calls.push(o);
    return { cancel: () => {}, done: Promise.resolve() };
  },
}));
vi.mock('@/lib/pay-v2/amount', async (orig) => ({ ...(await orig<object>()), requestAmount: () => 3_150_000n, parseRecipient: (s: string) => ({ kind: 'request', text: s }) }));

const wallet = {
  poolParams: () => ({ F: 650_000n, V_min: 2_250_000n, V_exit: 1_600_000n }),
  balance: () => ({ v2: { ready: 0n, maturing: [] }, v1: { lamports: 0n }, totalLamports: 0n }),
  planPaymentTopUp: () => [10_000_000n],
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

beforeEach(() => {
  opener = { postMessage: vi.fn(), closed: false };
  runs.calls.length = 0;
  wallet.scheduleStore.save.mockClear();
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

  it('a funding ask: one button with the amount, no form; it deposits what lacks and pays; closes once the payment left', async () => {
    const close = vi.spyOn(window, 'close').mockImplementation(() => {});
    await show(async () => 20_000_000n);
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    // a funding ask from the partner's origin, another window, another nonce or a damaged request: ignored
    deliver('https://pay.loofta.com', opener, { type: 'styx:fund', v: 1, nonce: NONCE, request: REQUEST });
    deliver(window.location.origin, {}, { type: 'styx:fund', v: 1, nonce: NONCE, request: REQUEST });
    deliver(window.location.origin, opener, { type: 'styx:fund', v: 1, nonce: NONCE.replace('0', '1'), request: REQUEST });
    deliver(window.location.origin, opener, { type: 'styx:fund', v: 1, nonce: NONCE, request: 'x' });
    expect(screen.queryByTestId('pair-fund')).toBeNull();
    deliver(window.location.origin, opener, { type: 'styx:fund', v: 1, nonce: NONCE, request: REQUEST });
    const button = screen.getByTestId('pair-fund-button');
    expect(button.textContent).toBe('Add 0.00315 SOL to Loofta');
    expect(screen.queryAllByRole('textbox')).toHaveLength(0);
    fireEvent.click(button);
    await waitFor(() => expect(runs.calls).toHaveLength(1));
    expect(runs.calls[0]).toMatchObject({ pieces: [10_000_000n], amountLamports: 3_150_000n, to: { kind: 'request', text: REQUEST } });
    act(() => runs.calls[0].onState({ phase: 'depositing', n: 1, count: 1 }));
    expect(screen.getByTestId('pair-fund-state').textContent).toContain('Deposit 1 of 1');
    expect(screen.queryByTestId('pair-fund-button')).toBeNull();
    vi.useFakeTimers();
    act(() => runs.calls[0].onState({ phase: 'sent', slot: 9n }));
    expect(screen.getByTestId('pair-done')).toBeInTheDocument();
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
      deliver(window.location.origin, opener, { type: 'styx:fund', v: 1, nonce: NONCE, request: REQUEST });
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
    deliver(window.location.origin, opener, { type: 'styx:fund', v: 1, nonce: NONCE, request: REQUEST });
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
    deliver(window.location.origin, opener, { type: 'styx:fund', v: 1, nonce: NONCE, request: REQUEST });
    fireEvent.click(screen.getByTestId('pair-fund-button'));
    await waitFor(() => expect(runs.calls).toHaveLength(1));
    act(() => runs.calls[0].onState({ phase: 'depositing', n: 1, count: 1 }));
    act(() => runs.calls[0].onState({ phase: 'failed', error: Object.assign(new Error('x'), { code: 'deposit' }), deposited: false }));
    expect(screen.getByTestId('pair-fund-failed').textContent).toMatch(/^It stopped: /);
    expect(screen.getByTestId('pair-fund').getAttribute('data-phase')).toBe('failed');
    expect(screen.getByTestId('pair-fund-button').textContent).toBe('Try again');
    // no generic send form: no field to type in, no other button than Try again
    expect(screen.queryAllByRole('textbox')).toHaveLength(0);
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(close).not.toHaveBeenCalled();
    // Try again starts a new run
    fireEvent.click(screen.getByTestId('pair-fund-button'));
    await waitFor(() => expect(runs.calls).toHaveLength(2));
  });

  it('two clicks on the funding button in one batch fund once (verify6 probe P3)', async () => {
    await show(async () => 20_000_000n);
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    deliver(window.location.origin, opener, { type: 'styx:fund', v: 1, nonce: NONCE, request: REQUEST });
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
    deliver(window.location.origin, opener, { type: 'styx:fund', v: 1, nonce: NONCE, request: null });
    expect(screen.getByTestId('pair-done')).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(1_600);
    });
    vi.useRealTimers();
    expect(close).toHaveBeenCalledTimes(1);
    expect(runs.calls).toHaveLength(0);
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
