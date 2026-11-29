import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import en from '@/i18n/en';
import FreeAmountTopUp from '@/components/pay/v2/FreeAmountTopUp';
import RequestBlock from '@/components/pay/v2/RequestBlock';
import { PayV2Context } from '@/lib/pay-v2/wire';
import { splitIntoDoors } from '@/lib/pay-v2/amount';
import { ENVELOPE_FUNDING_DOORS, ENVELOPE_NOTE_CAP } from '@protocol-01/pool-core/fixed-envelope';
import type { BalanceView, DepositSigner, StyxWalletView } from '@/lib/pay-v2/core';

const DOORS = [5_000_000n, 10_000_000n, 20_000_000n, 50_000_000n, 100_000_000n, 200_000_000n, 500_000_000n, 1_000_000_000n, 2_000_000_000n, 5_000_000_000n];

function wallet(backup: Partial<BalanceView['backup']> = {}) {
  return {
    balance: vi.fn(() => ({
      totalLamports: 0n,
      v1: { notes: [], lamports: 0n },
      v2: { ready: 0n, maturing: [], lamports: 0n },
      backup: { backedLamports: 0n, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false, ...backup },
    })),
    poolParams: vi.fn(() => ({ F: 650_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10_000_000_000n, doors: DOORS })),
    planPayment: vi.fn(),
    prepare: vi.fn(),
    send: vi.fn(),
    createRequest: vi.fn(async () => ({ id: 'r1', text: 'REQ-TEXT' })),
    deposit: vi.fn(async () => 'sig'),
    on: vi.fn(() => () => {}),
  } satisfies StyxWalletView;
}
const signer: DepositSigner = { address: 'one-time', sendDeposit: vi.fn() };

function renderWith(node: React.ReactNode, w: StyxWalletView | null, sign: DepositSigner | null = signer) {
  return render(<PayV2Context.Provider value={{ wallet: w, depositSigner: sign }}>{node}</PayV2Context.Provider>);
}

const t = en.v2.topup;
const r = en.v2.request;

afterEach(() => vi.unstubAllEnvs());

const envelopeParams = {
  ...wallet().poolParams(), a: 0n, claimsOn: true, C_note: ENVELOPE_NOTE_CAP, doors: ENVELOPE_FUNDING_DOORS, depositFeeBps: 100n,
};
const sixDoorParams = { ...envelopeParams, doors: [1n, 5n, 10n, 20n, 50n, 100n].map(sol => sol * 1_000_000_000n) };

describe('single-denomination envelope top-up', () => {
  it('quotes gross, fee and net before the signer is asked, then deposits only the selected public door', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const w = { ...wallet(), poolParams: () => envelopeParams, planDeposit: vi.fn() };
    renderWith(<FreeAmountTopUp />, w);
    expect(screen.getByText(t.strictAvailability)).toBeVisible();
    const select = screen.getByRole('combobox', { name: t.netFaceLabel }) as HTMLSelectElement;
    expect(Array.from(select.options).slice(1).map(o => o.textContent)).toEqual(['1 SOL', '2 SOL', '3 SOL', '4 SOL', '5 SOL', '10 SOL', '20 SOL', '50 SOL', '100 SOL']);
    expect(screen.queryByLabelText(t.amountLabel)).toBeNull();
    expect(screen.getByRole('button', { name: t.envelopeConfirm })).toBeDisabled();
    fireEvent.change(select, { target: { value: '6000000000' } });
    expect(screen.getByRole('button', { name: t.envelopeConfirm })).toBeDisabled();
    fireEvent.change(select, { target: { value: '1000000000' } });
    expect(screen.getByText(t.netReserve.replace('{face}', '1').replace('{credit}', '1.00065').replace('{reserve}', '0.00065'))).toBeVisible();
    expect(screen.getByText(t.netFee.replace('{fee}', '0.01'))).toBeVisible();
    expect(screen.getByText(t.netTotal.replace('{total}', '1.010650469').replace('{extra}', '0.000000469'))).toBeVisible();
    fireEvent.change(select, { target: { value: '100000000000' } });
    expect(screen.getByText(t.netTotal.replace('{total}', '101.000650469').replace('{extra}', '0.000000469'))).toBeVisible();
    expect(w.deposit).not.toHaveBeenCalled();
    expect(w.planDeposit).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: t.envelopeConfirm })));
    expect(w.deposit).toHaveBeenCalledExactlyOnceWith(100_000_000_000n, signer, { expectedFee: 1_000_000_000n });
    expect(await screen.findByText(t.envelopeSubmittedBody)).toBeVisible();
    expect(screen.queryByText(t.doneBody)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: t.envelopeNew }));
    expect(screen.getByRole('combobox')).toHaveValue('');
    expect(w.deposit).toHaveBeenCalledTimes(1);
  });

  it.each([2n, 3n, 4n])('deposits the %s SOL door exactly once without splitting it', async sol => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const w = { ...wallet(), poolParams: () => envelopeParams, planDeposit: vi.fn() };
    renderWith(<FreeAmountTopUp />, w);
    const amount = sol * 1_000_000_000n;
    fireEvent.change(screen.getByRole('combobox'), { target: { value: String(amount) } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: t.envelopeConfirm })));
    expect(w.deposit).toHaveBeenCalledExactlyOnceWith(amount, signer, { expectedFee: amount / 100n });
    expect(w.planDeposit).not.toHaveBeenCalled();
  });

  it('moves the ferryman only on wallet milestones and leaves Send in place after arrival fades', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    vi.useFakeTimers();
    try {
      const signature = 'this-deposit';
      const credit = 1_000_650_000n;
      let resolveSignature!: (submitted: string) => void;
      let wake = () => {};
      let state: 'submitted' | 'maturing' | 'ready' = 'submitted';
      const onSend = vi.fn();
      const w = {
        ...wallet(), poolParams: () => envelopeParams,
        deposit: vi.fn(() => new Promise<string>(resolve => { resolveSignature = resolve; })),
        depositStatus: vi.fn((sig: string) => sig === signature ? { state, credited: credit, secondsLeft: 180, secondsLeftMin: 90 } : null),
        on: (listener: (e: { kind: string }) => void) => { wake = () => listener({ kind: 'noteReady' }); return () => {}; },
      };
      // Another note is already ready. This deposit still needs its own checkpoint.
      const balance = w.balance();
      w.balance.mockReturnValue({ ...balance, v2: { ...balance.v2, ready: 5_000_000_000n, lamports: 5_000_000_000n } });
      renderWith(<FreeAmountTopUp onSend={onSend} />, w);
      fireEvent.change(screen.getByRole('combobox'), { target: { value: '1000000000' } });
      fireEvent.click(screen.getByRole('button', { name: t.envelopeConfirm }));
      const notice = screen.getByRole('status');
      expect(notice).toHaveAttribute('data-phase', 'pending');
      expect(notice).toHaveAttribute('data-step', 'signing');
      expect(notice).toHaveTextContent(t.envelopeInProgress);
      expect(screen.queryByRole('progressbar')).toBeNull();
      const poster = notice.querySelector('img')!;
      expect(poster).toHaveAttribute('alt', '');
      expect(poster).toHaveAttribute('src', '/styx/ferryman-poster.jpg');
      expect(poster.closest('[aria-hidden="true"]')).toHaveStyle({ backgroundImage: 'url("/styx/calm-river.jpg")' });
      const clip = notice.querySelector('video')!;
      expect(clip).toHaveAttribute('src', '/styx/ferryman.mp4');
      expect(clip).toHaveAttribute('playsinline');
      expect(clip.muted).toBe(true);
      expect(clip.loop).toBe(false);
      Object.defineProperty(clip, 'paused', { value: false });
      const pause = vi.spyOn(clip, 'pause').mockImplementation(() => {});
      clip.currentTime = 4;
      fireEvent.timeUpdate(clip);
      expect(pause).toHaveBeenCalledOnce();
      act(() => { vi.advanceTimersByTime(12_000); });
      expect(notice).toHaveAttribute('data-step', 'signing');
      expect(w.depositStatus).not.toHaveBeenCalled();
      await act(async () => resolveSignature(signature));
      act(() => wake());
      expect(w.depositStatus).toHaveBeenCalledWith(signature);
      expect(notice).toHaveAttribute('data-step', 'submitted');
      expect(screen.queryByRole('button', { name: en.v2.app.tabSend })).toBeNull();
      state = 'maturing';
      act(() => wake());
      expect(notice).toHaveAttribute('data-step', 'maturing');
      expect(screen.getByText(t.envelopeEstimate.replace('{wait}', '2-3 min'))).toBeVisible();
      state = 'ready';
      act(() => wake());
      expect(notice).toBe(screen.getByRole('status'));
      expect(notice).toHaveAttribute('data-phase', 'ready');
      expect(notice).toHaveAttribute('data-step', 'arrived');
      expect(notice.querySelector('video')).toBeNull();
      expect(notice).toHaveTextContent(t.envelopeReceived);
      expect(screen.getByText(t.netReady.replace('{face}', '1').replace('{reserve}', '0.00065'))).toBeVisible();
      const send = screen.getByRole('button', { name: en.v2.app.tabSend });
      act(() => { vi.advanceTimersByTime(5000); });
      expect(notice).toBeInTheDocument();
      expect(notice).toHaveAttribute('data-dismissed', 'true');
      expect(screen.getByText(t.netReady.replace('{face}', '1').replace('{reserve}', '0.00065'))).toBeVisible();
      expect(screen.getByRole('button', { name: en.v2.app.tabSend })).toBe(send);
      expect(onSend).not.toHaveBeenCalled();
      expect(w.send).not.toHaveBeenCalled();
      fireEvent.click(send);
      expect(onSend).toHaveBeenCalledOnce();
      expect(w.send).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('uses the poster under reduced motion, follows preference changes and keeps the receipt when the clip fails', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const preference = new EventTarget() as MediaQueryList & { matches: boolean };
    Object.defineProperty(preference, 'matches', { writable: true, value: true });
    const off = vi.spyOn(preference, 'removeEventListener');
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = () => preference;
    try {
      const w = { ...wallet(), poolParams: () => envelopeParams };
      const view = renderWith(<FreeAmountTopUp />, w);
      fireEvent.change(screen.getByRole('combobox'), { target: { value: '1000000000' } });
      await act(async () => fireEvent.click(screen.getByRole('button', { name: t.envelopeConfirm })));
      const notice = screen.getByRole('status');
      expect(notice.querySelector('img')).toHaveAttribute('src', '/styx/ferryman-poster.jpg');
      expect(notice.querySelector('video')).toBeNull();
      expect(screen.getByText(t.envelopeSubmittedBody)).toBeVisible();
      function setReduced(value: boolean) {
        act(() => { preference.matches = value; preference.dispatchEvent(new Event('change')); });
      }
      setReduced(false);
      expect(notice.querySelector('video')).toHaveAttribute('src', '/styx/ferryman.mp4');
      setReduced(true);
      expect(notice.querySelector('video')).toBeNull();
      setReduced(false);
      fireEvent.error(notice.querySelector('video')!);
      expect(notice.querySelector('video')).toBeNull();
      expect(notice.querySelector('img')).toHaveAttribute('src', '/styx/ferryman-poster.jpg');
      expect(w.deposit).toHaveBeenCalledOnce();
      view.unmount();
      expect(off).toHaveBeenCalledWith('change', expect.any(Function));
    } finally { window.matchMedia = originalMatchMedia; }
  });

  it('retries sync without depositing again; an old net credit of 0.99 SOL stays distinct from a 1 SOL face', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    let wake = () => {};
    let state: 'submitted' | 'ready' | 'spent' = 'submitted';
    let failed = true;
    const onSend = vi.fn();
    const w = {
      ...wallet(), poolParams: () => sixDoorParams,
      depositStatus: (sig: string) => sig === 'sig' ? { state, credited: 990_000_000n } : null,
      on: (listener: (e: { kind: string }) => void) => { wake = () => listener({ kind: 'syncState' }); return () => {}; },
      syncState: () => ({ phase: failed ? 'failed' as const : 'synced' as const, error: failed ? 'network' as const : null,
        everSynced: true, startedAt: null, done: 1, total: 1 }),
      resync: vi.fn(() => { failed = false; state = 'ready'; wake(); }),
    };
    const balance = w.balance();
    w.balance.mockReturnValue({ ...balance, v2: { ...balance.v2, ready: 990_000_000n, lamports: 990_000_000n } });
    renderWith(<FreeAmountTopUp onSend={onSend} />, w);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '1000000000' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: t.envelopeConfirm })));
    expect(screen.getByRole('alert')).toHaveTextContent(en.v2.app.syncFailedNetwork);
    expect(screen.getByRole('status')).toHaveAttribute('data-phase', 'paused');
    expect(screen.getByRole('status').querySelector('video')).toBeNull();
    expect(screen.queryByRole('button', { name: en.v2.app.tabSend })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: en.v2.app.syncRetry }));
    expect(w.resync).toHaveBeenCalledOnce();
    expect(w.deposit).toHaveBeenCalledOnce();
    expect(screen.getByText(t.envelopeReady.replace('{amount}', '0.99'))).toBeVisible();
    expect(screen.getByText(t.envelopeBelowMinimum.replace('{available}', '0.99').replace('{minimum}', '1.00065'))).toBeVisible();
    expect(onSend).not.toHaveBeenCalled();
    // The note was consumed before the click; opening Send requires a fresh reading.
    state = 'spent';
    fireEvent.click(screen.getByRole('button', { name: en.v2.app.tabSend }));
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByText(t.envelopeSpent)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: t.envelopeNew }));
    expect(screen.getByRole('combobox')).toHaveValue('');
    expect(w.deposit).toHaveBeenCalledOnce();
  });

  it('offers only the six configured doors on an older envelope pool', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const sizes = [1n, 5n, 10n, 20n, 50n, 100n];
    const w = { ...wallet(), poolParams: () => sixDoorParams };
    renderWith(<FreeAmountTopUp />, w);
    const select = screen.getByRole('combobox') as HTMLSelectElement;
    expect(Array.from(select.options).slice(1).map(o => o.textContent)).toEqual(sizes.map(sol => `${sol} SOL`));
    for (const sol of [2n, 3n, 4n]) {
      fireEvent.change(select, { target: { value: String(sol * 1_000_000_000n) } });
      expect(screen.getByRole('button', { name: t.envelopeConfirm })).toBeDisabled();
    }
    expect(w.deposit).not.toHaveBeenCalled();
    fireEvent.change(select, { target: { value: '5000000000' } });
    expect(screen.getByText(t.legacyFunding)).toBeVisible();
    expect(screen.getByText(t.fee.replace('{fee}', '0.05').replace('{pct}', '1').replace('{net}', '4.95'))).toBeVisible();
    expect(screen.queryByTestId('envelope-net-quote')).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: t.envelopeConfirm })));
    expect(w.deposit).toHaveBeenCalledExactlyOnceWith(5_000_000_000n, signer, { expectedFee: null });
  });

  it('requires the local profile, a matching pool, a signer and a fresh backup', () => {
    const ready = { ...wallet(), poolParams: () => envelopeParams };
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    for (const loading of [null, { ...ready, poolParams: () => { throw new Error('syncing'); } }]) {
      const view = renderWith(<FreeAmountTopUp />, loading);
      expect(screen.getByRole('status')).toHaveTextContent(t.envelopeOpening);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByRole('button', { name: t.envelopeConfirm })).toBeDisabled();
      view.unmount();
    }
    for (const [flag, w] of [['0', ready], ['1', wallet()]] as const) {
      vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', flag);
      const view = renderWith(<FreeAmountTopUp />, w);
      expect(screen.getByRole('combobox')).toBeDisabled();
      expect(screen.getByRole('alert')).toHaveTextContent(t.envelopeUnavailable);
      expect(screen.queryByLabelText(t.amountLabel)).toBeNull();
      expect(screen.getByRole('button', { name: t.envelopeConfirm })).toBeDisabled();
      view.unmount();
    }
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    for (const [w, sign] of [[ready, null], [{ ...wallet({ blockNewNotes: true }), poolParams: ready.poolParams }, signer]] as const) {
      const view = renderWith(<FreeAmountTopUp />, w, sign);
      fireEvent.change(screen.getByRole('combobox'), { target: { value: '1000000000' } });
      expect(screen.getByRole('button', { name: t.envelopeConfirm })).toBeDisabled();
      expect(screen.queryByRole('checkbox')).toBeNull();
      expect(w.deposit).not.toHaveBeenCalled();
      view.unmount();
    }
  });

  it('rechecks the fee on click and displays a new quote before accepting the deposit', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const w = { ...wallet(), poolParams: vi.fn(() => ({ ...envelopeParams, depositFeeBps: 0n })) };
    renderWith(<FreeAmountTopUp />, w);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '5000000000' } });
    expect(screen.getByText(t.netFee.replace('{fee}', '0'))).toBeVisible();
    w.poolParams.mockReturnValue(envelopeParams);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: t.envelopeConfirm })));
    expect(w.deposit).not.toHaveBeenCalled();
    expect(screen.getByText(t.envelopeChanged)).toBeVisible();
    expect(screen.getByText(t.netFee.replace('{fee}', '0.05'))).toBeVisible();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: t.envelopeConfirm })));
    expect(w.deposit).toHaveBeenCalledExactlyOnceWith(5_000_000_000n, signer, { expectedFee: 50_000_000n });
  });
});

describe('doors', () => {
  it('splits a top-up into the fewest doors, largest first, and refuses what no door sum reaches', () => {
    expect(splitIntoDoors(3_755_000_000n, DOORS)).toEqual([2_000_000_000n, 1_000_000_000n, 500_000_000n, 200_000_000n, 50_000_000n, 5_000_000n]);
    expect(splitIntoDoors(10_000_000_000n, DOORS)).toEqual([5_000_000_000n, 5_000_000_000n]);
    expect(splitIntoDoors(1_000_000n, DOORS)).toBeNull();
    expect(splitIntoDoors(7_000_000n, DOORS)).toBeNull();
  });
});

describe('the free amount top-up', () => {
  it('takes any amount up to 10 SOL on the 0.005 SOL step, says the deposit is public, and deposits each piece', async () => {
    const w = wallet();
    renderWith(<FreeAmountTopUp />, w);
    const field = screen.getByLabelText(t.amountLabel);
    fireEvent.change(field, { target: { value: '10.5' } });
    expect(screen.getByRole('alert').textContent).toBe(t.overCap);
    fireEvent.change(field, { target: { value: '0.123' } });
    expect(screen.getByRole('alert').textContent).toBe(t.step);
    fireEvent.change(field, { target: { value: '1.25' } });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText(t.publicLine)).toBeInTheDocument();
    expect(screen.getByTestId('v2-pieces').textContent).toContain('1 SOL');
    expect(screen.getByTestId('v2-pieces').textContent).toContain('0.2 SOL');
    expect(screen.getByTestId('v2-pieces').textContent).toContain('0.05 SOL');
    // WP10f item 2: several doors from one wallet never go at once (they would publish the amount): the screen says so
    // and the second door waits at least an hour
    expect(screen.getByTestId('v2-spread').textContent).toBe(t.spread);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: t.button })));
    await waitFor(() => expect(w.deposit).toHaveBeenCalledTimes(1));
    expect(w.deposit).toHaveBeenNthCalledWith(1, 1_000_000_000n, signer);
    await new Promise((r) => setTimeout(r, 300));
    expect(w.deposit).toHaveBeenCalledTimes(1);
  });

  it('WP10f item 2: a one-door top-up shows no spread line', () => {
    renderWith(<FreeAmountTopUp />, wallet());
    fireEvent.change(screen.getByLabelText(t.amountLabel), { target: { value: '0.05' } });
    expect(screen.getByTestId('v2-pieces').textContent).toContain('0.05 SOL');
    expect(screen.queryByTestId('v2-spread')).toBeNull();
  });

  it('blocks a new note while more than 1 SOL is unbacked, until the user overrides it explicitly', async () => {
    const w = wallet({ blockNewNotes: true, unbackedLamports: 2_000_000_000n });
    renderWith(<FreeAmountTopUp />, w);
    fireEvent.change(screen.getByLabelText(t.amountLabel), { target: { value: '0.5' } });
    const button = screen.getByRole('button', { name: t.button });
    expect(screen.getByTestId('v2-backup-block')).toBeInTheDocument();
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(w.deposit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText(t.backupOverride));
    expect(button).toBeEnabled();
  });

  it('m20: waits the plan\'s spreadSeconds between deposit pieces', async () => {
    vi.useFakeTimers();
    try {
      const w = { ...wallet(), planDeposit: vi.fn(() => ({ pieces: [1_000_000_000n, 250_000_000n], spreadSeconds: [0, 30] })) };
      renderWith(<FreeAmountTopUp />, w);
      fireEvent.change(screen.getByLabelText(t.amountLabel), { target: { value: '1.25' } });
      await act(async () => fireEvent.click(screen.getByRole('button', { name: t.button })));
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(w.deposit).toHaveBeenCalledTimes(1);
      await act(() => vi.advanceTimersByTimeAsync(29_900));
      expect(w.deposit).toHaveBeenCalledTimes(1);
      await act(() => vi.advanceTimersByTimeAsync(200));
      expect(w.deposit).toHaveBeenCalledTimes(2);
      expect(w.deposit).toHaveBeenNthCalledWith(2, 250_000_000n, signer);
    } finally {
      vi.useRealTimers();
    }
  });

  it('m21: when the wallet provides planDeposit, the core\'s pieces are shown and deposited, not the UI\'s door split', async () => {
    const core = [500_000_000n, 500_000_000n, 200_000_000n, 50_000_000n];
    const w = { ...wallet(), planDeposit: vi.fn(() => ({ pieces: core, spreadSeconds: [0, 0, 0, 0] })) };
    renderWith(<FreeAmountTopUp />, w);
    fireEvent.change(screen.getByLabelText(t.amountLabel), { target: { value: '1.25' } });
    expect(w.planDeposit).toHaveBeenCalledWith({ targetLamports: 1_250_000_000n });
    expect(screen.getByTestId('v2-pieces').textContent).toBe(
      t.pieces.replace('{count}', '4').replace('{list}', '0.5 SOL, 0.5 SOL, 0.2 SOL, 0.05 SOL'),
    );
    await act(async () => fireEvent.click(screen.getByRole('button', { name: t.button })));
    await waitFor(() => expect(w.deposit).toHaveBeenCalledTimes(4));
    expect(vi.mocked(w.deposit).mock.calls.map((c) => (c as unknown[])[0])).toEqual(core);
  });

  it('offers no deposit without a signer or a connected private balance', () => {
    renderWith(<FreeAmountTopUp />, wallet(), null);
    fireEvent.change(screen.getByLabelText(t.amountLabel), { target: { value: '0.5' } });
    expect(screen.getByRole('button', { name: t.button })).toBeDisabled();
  });
});

describe('the request', () => {
  it('asks for a free amount up to 10 SOL, or an open amount', async () => {
    const w = wallet();
    renderWith(<RequestBlock />, w);
    const field = screen.getByLabelText(r.amountLabel);
    fireEvent.change(field, { target: { value: '12' } });
    expect(screen.getByRole('alert').textContent).toBe(r.overCap);
    expect(screen.getByRole('button', { name: r.button })).toBeDisabled();
    fireEvent.change(field, { target: { value: '0.25' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: r.button })));
    expect(w.createRequest).toHaveBeenCalledWith({ amountLamports: 250_000_000n });
    expect(await screen.findByText('REQ-TEXT')).toBeInTheDocument();
    fireEvent.change(field, { target: { value: '' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: r.button })));
    expect(w.createRequest).toHaveBeenLastCalledWith({});
  });
});
