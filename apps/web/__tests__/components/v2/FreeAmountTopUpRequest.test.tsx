import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import en from '@/i18n/en';
import FreeAmountTopUp from '@/components/pay/v2/FreeAmountTopUp';
import RequestBlock from '@/components/pay/v2/RequestBlock';
import { PayV2Context } from '@/lib/pay-v2/wire';
import { splitIntoDoors } from '@/lib/pay-v2/amount';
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
