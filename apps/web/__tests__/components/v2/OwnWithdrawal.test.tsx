import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import FreeAmountSend from '@/components/pay/v2/FreeAmountSend';
import { PayV2Context } from '@/lib/pay-v2/wire';
import type { GuardVerdict, PaymentPlan, SendResult, StyxWalletView } from '@/lib/pay-v2/core';

/**
 * Point 84 (founder 2026-10-07): the user's OWN withdrawal waits at most about 10 minutes. A held own withdrawal offers
 * Withdraw with a short notice; the click hands it to the core's withdraw (the exit guard until a limit the core draws,
 * 8 to 12 minutes), with the time left on screen and a Cancel. Nothing is proved or sent by the screen meanwhile.
 */

const ADDRESS = '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU';
const EXITS: GuardVerdict = { verdict: 'hold', crowd: 1, threshold: 20, reasons: [{ code: 'exit-crowd', blocking: true, crowd: 1, detail: '0 withdrawals to other wallets landed since your latest received payment' }], waitSeconds: 720, youngNote: false };
const CROWD: GuardVerdict = { verdict: 'hold', crowd: 3, threshold: 20, reasons: [{ code: 'crowd', blocking: true, crowd: 3, detail: '3 distinct funders' }], waitSeconds: 720, youngNote: false };

function heldWallet(guard: GuardVerdict) {
  let release: (r: SendResult) => void = () => {};
  let fail: (e: unknown) => void = () => {};
  const w: StyxWalletView = {
    balance: vi.fn(() => ({
      totalLamports: 2_000_000_000n,
      v1: { notes: [], lamports: 0n },
      v2: { ready: 2_000_000_000n, maturing: [], lamports: 2_000_000_000n },
      backup: { backedLamports: 0n, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false },
    })),
    poolParams: vi.fn(() => ({ F: 650_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10_000_000_000n, doors: [] })),
    planPayment: vi.fn((o) => ({ id: 'pay:1', route: { route: 'v2' }, amount: o.amountLamports, to: o.to, guard, fee: 650_000n, abandonLamports: 0n }) as PaymentPlan),
    prepare: vi.fn(),
    send: vi.fn(),
    createRequest: vi.fn(),
    deposit: vi.fn(),
    on: vi.fn(() => () => {}),
    withdraw: vi.fn((o) => {
      o.onHold?.({ leavesBy: Math.floor(Date.now() / 1000) + 540 });
      o.signal?.addEventListener('abort', () => fail(Object.assign(new Error('cancelled'), { code: 'cancelled' })));
      return new Promise<SendResult>((ok, ko) => { release = ok; fail = ko; });
    }),
  };
  return { w, release: (r: SendResult) => release(r) };
}

function renderHeld(w: StyxWalletView) {
  render(
    <PayV2Context.Provider value={{ wallet: w, depositSigner: { address: ADDRESS, sendDeposit: vi.fn() } }}>
      <FreeAmountSend />
    </PayV2Context.Provider>,
  );
  fireEvent.change(screen.getByLabelText(en.v2.send.amountLabel), { target: { value: '0.5' } });
  fireEvent.change(screen.getByLabelText(en.v2.send.toLabel), { target: { value: ADDRESS } });
}

const s = en.v2.send;

describe('point 84: the user\'s own withdrawal leaves at the latest about 10 minutes after the click', () => {
  it('held after a received payment: the notice says few others withdrew; Withdraw hands it to the core, which shows the time left, then it is sent', async () => {
    const { w, release } = heldWallet(EXITS);
    renderHeld(w);
    await screen.findByTestId('v2-guard-hold');
    expect(screen.getByTestId('v2-own-cap').textContent).toBe(s.ownCapExits);
    const button = screen.getByTestId('v2-own-withdraw');
    expect(button.textContent).toBe(s.withdraw);
    expect(button).toBeEnabled();
    await act(async () => fireEvent.click(button));
    expect(w.withdraw).toHaveBeenCalledWith(expect.objectContaining({ address: ADDRESS, amountLamports: 500_000_000n }));
    expect(w.prepare).not.toHaveBeenCalled();
    expect(w.send).not.toHaveBeenCalled();
    expect((await screen.findByTestId('v2-own-leaving')).textContent).toContain(s.ownLeaving.replace('{wait}', '9 min'));
    await act(async () => release({ planId: 'w', attempts: 1, slot: 77n }));
    expect(await screen.findByText(s.sentBody.replace('{slot}', '77'))).toBeInTheDocument();
  });

  it('held by a small deposit crowd: the notice names the deposits', async () => {
    const { w } = heldWallet(CROWD);
    renderHeld(w);
    await screen.findByTestId('v2-guard-hold');
    expect(screen.getByTestId('v2-own-cap').textContent).toBe(s.ownCapCrowd);
  });

  it('Cancel stops the waiting withdrawal: nothing is sent, no error, and Withdraw is offered again', async () => {
    const { w } = heldWallet(EXITS);
    renderHeld(w);
    await act(async () => fireEvent.click(await screen.findByTestId('v2-own-withdraw')));
    const signal = vi.mocked(w.withdraw!).mock.calls[0][0].signal!;
    await act(async () => fireEvent.click(screen.getByTestId('v2-own-cancel')));
    expect(signal.aborted).toBe(true);
    expect(await screen.findByTestId('v2-own-withdraw')).toBeEnabled();
    expect(screen.queryByTestId('v2-own-leaving')).toBeNull();
    expect(screen.queryByText(/failed/i)).toBeNull();
    expect(w.send).not.toHaveBeenCalled();
  });

  it('without the core\'s withdraw (an older core) the hold stays as before: no Withdraw button', async () => {
    const { w } = heldWallet(EXITS);
    delete (w as Partial<StyxWalletView>).withdraw;
    renderHeld(w);
    await screen.findByTestId('v2-guard-hold');
    expect(screen.queryByTestId('v2-own-withdraw')).toBeNull();
    expect(screen.queryByTestId('v2-own-cap')).toBeNull();
  });

  it('the French notice and button exist and say the same', () => {
    expect(fr.v2.send.withdraw).toBe('Retirer');
    for (const k of ['ownCapExits', 'ownCapCrowd'] as const) expect(fr.v2.send[k]).toContain('12 minutes au plus');
    expect(fr.v2.send.ownLeaving).toContain('{wait}');
  });
});
