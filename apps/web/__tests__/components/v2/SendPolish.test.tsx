import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import FreeAmountSend from '@/components/pay/v2/FreeAmountSend';
import { PayV2Context } from '@/lib/pay-v2/wire';
import type { DepositSigner, GuardVerdict, PaymentPlan, StyxWalletView } from '@/lib/pay-v2/core';

/**
 * Founder on production 2026-10-07 (12:00): with 1.98 SOL in the private balance he typed 1.98 and the screen offered a
 * public 0.005 SOL top-up, which adds a public deposit and restarts the crowd wait, for a shortfall that was only the
 * fee. Send now has "Max" (the balance less the fee) and, when the shortfall is only the fee, offers that amount first;
 * and a count of one is "1 person", not "1 people".
 */

const SOL = 1_000_000_000n;
const ADDRESS = '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU';
const REQUEST = 'A'.repeat(311);
const s = en.v2.send;
const signer: DepositSigner = { address: ADDRESS, sendDeposit: vi.fn() };

function wallet(o: { ready?: bigint; guard?: Partial<GuardVerdict>; requestTime?: PaymentPlan['requestTime'] } = {}) {
  const ready = o.ready ?? 1_980_000_000n;
  const w = {
    balance: () => ({
      totalLamports: ready, v1: { notes: [], lamports: 0n }, v2: { ready, maturing: [], lamports: ready },
      backup: { backedLamports: 0n, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false },
    }),
    poolParams: () => ({ F: 5_000_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10n * SOL, doors: [5_000_000n, SOL] }),
    planPayment: vi.fn((p: { to: PaymentPlan['to']; amountLamports: bigint }) => ({
      id: 'p', route: { route: 'v2' }, amount: p.amountLamports, to: p.to, fee: 5_000_000n, abandonLamports: 0n,
      guard: { verdict: 'send', crowd: 40, threshold: 20, reasons: [], waitSeconds: null, youngNote: false, ...(o.guard ?? {}) },
      ...(o.requestTime ? { requestTime: o.requestTime } : {}),
    }) as PaymentPlan),
    prepare: vi.fn(async (plan: PaymentPlan) => ({ plan, proofStartedAt: 1, cancel: vi.fn() })),
    send: vi.fn(),
    createRequest: vi.fn(),
    deposit: vi.fn(),
    planPaymentTopUp: vi.fn(() => [5_000_000n]),
    on: () => () => {},
  };
  return w as unknown as StyxWalletView;
}

function renderSend(w: StyxWalletView, withSigner = true) {
  return render(
    <PayV2Context.Provider value={{ wallet: w, depositSigner: withSigner ? signer : null }}>
      <FreeAmountSend />
    </PayV2Context.Provider>,
  );
}

const amount = () => (screen.getByLabelText(s.amountLabel) as HTMLInputElement).value;

describe('Max, and the fee-only shortfall first (founder 12:00)', () => {
  it('Max fills the private balance less the fee', () => {
    renderSend(wallet());
    fireEvent.click(screen.getByRole('button', { name: s.max }));
    expect(amount()).toBe('1.975');
  });

  it('to a Solana address, Max is rounded down to the 0.0001 SOL grid of a withdrawal', () => {
    renderSend(wallet({ ready: 1_980_012_345n }));
    fireEvent.change(screen.getByLabelText(s.toLabel), { target: { value: ADDRESS } });
    fireEvent.click(screen.getByRole('button', { name: s.max }));
    expect(amount()).toBe('1.975');
  });

  it('1.98 typed with 1.98 in the balance: "send 1.975 instead" comes first, before any top-up, and takes that amount', async () => {
    renderSend(wallet());
    fireEvent.change(screen.getByLabelText(s.amountLabel), { target: { value: '1.98' } });
    fireEvent.change(screen.getByLabelText(s.toLabel), { target: { value: ADDRESS } });
    const offer = screen.getByTestId('v2-fee-only');
    expect(offer.textContent).toContain(s.feeOnly.replace('{amount}', '1.975'));
    const top = screen.queryByTestId('v2-schedule-short');
    if (top) expect(offer.compareDocumentPosition(top) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: s.feeOnlyButton.replace('{amount}', '1.975') }));
    expect(amount()).toBe('1.975');
    await waitFor(() => expect(screen.queryByTestId('v2-fee-only')).toBeNull());
    expect(screen.queryByTestId('v2-schedule-short')).toBeNull();
  });

  it('a real shortfall (more than the fee) offers no "instead" line', () => {
    renderSend(wallet());
    fireEvent.change(screen.getByLabelText(s.amountLabel), { target: { value: '2.5' } });
    fireEvent.change(screen.getByLabelText(s.toLabel), { target: { value: ADDRESS } });
    expect(screen.queryByTestId('v2-fee-only')).toBeNull();
  });
});

describe('one person, not one people', () => {
  it('a crowd of 1 in the hold, the young-note line and the request-time warning, in EN and FR', async () => {
    renderSend(wallet({ guard: { verdict: 'hold', crowd: 1, waitSeconds: 600 } }), false);
    fireEvent.change(screen.getByLabelText(s.amountLabel), { target: { value: '0.5' } });
    fireEvent.change(screen.getByLabelText(s.toLabel), { target: { value: REQUEST } });
    await waitFor(() => expect(document.body.textContent).toContain(s.enteredOne));
    expect(document.body.textContent).not.toMatch(/\b1 people\b/);
    // privacy-2026-11 fix 6: the crowd is counted in wallets (those first funded by one address count as one)
    expect(s.enteredOne).toBe('1 wallet entered');
    expect(s.enteredMany.replace('{n}', '3')).toBe('3 wallets entered');
    expect(en.v2.links.depositedOne).toMatch(/^1 other wallet /);
    expect(fr.v2.send.enteredOne).toBe('1 wallet est entré');
    expect(fr.v2.send.enteredMany.replace('{n}', '3')).toBe('3 wallets sont entrés');
    for (const dict of [en, fr]) for (const k of ['max', 'feeOnly', 'feeOnlyButton'] as const) expect(dict.v2.send[k]).toBeTruthy();
  });
});

describe('while a scheduled send runs (found in the browser spend proof)', () => {
  it('Send plans no second, direct send once the deposit lands; the schedule alone carries the payment', async () => {
    let ready = 0n;
    const listeners = new Set<(e: { kind: string }) => void>();
    const w = wallet({ ready: 0n, guard: { verdict: 'hold', crowd: 1, waitSeconds: 25_000 } }) as unknown as Record<string, unknown>;
    Object.assign(w, {
      balance: () => ({
        totalLamports: ready, v1: { notes: [], lamports: 0n }, v2: { ready, maturing: [], lamports: ready },
        backup: { backedLamports: 0n, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false },
      }),
      planPaymentTopUp: vi.fn(() => [20_000_000n]),
      on: (l: (e: { kind: string }) => void) => (listeners.add(l), () => listeners.delete(l)),
    });
    const sw = w as unknown as StyxWalletView;
    renderSend(sw);
    fireEvent.change(screen.getByLabelText(s.amountLabel), { target: { value: '0.005' } });
    fireEvent.change(screen.getByLabelText(s.toLabel), { target: { value: REQUEST } });
    fireEvent.click(await screen.findByRole('button', { name: en.v2.schedule.button }));
    await waitFor(() => expect(sw.deposit).toHaveBeenCalled());
    ready = 19_800_000n;
    listeners.forEach((l) => l({ kind: 'depositConfirmed' }));
    await new Promise((r) => setTimeout(r, 50));
    expect(sw.prepare).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain(s.planError.replace('{reason}', en.v2.errors.generic));
  });
});

describe('point 82: a scheduled send waits only for its deposit to be usable, and says so', () => {
  it('after the deposit, while the next checkpoint does not hold it yet: the checkpoint line, never "enough traffic"', async () => {
    const w = wallet({ ready: 0n }) as unknown as Record<string, unknown>;
    Object.assign(w, {
      planPaymentTopUp: vi.fn(() => [20_000_000n]),
      planPayment: vi.fn((p: { to: PaymentPlan['to']; amountLamports: bigint }) => {
        // the core answers a deposit not yet in a checkpoint with a refused plan: insufficient (it is maturing)
        return { id: 'p', route: { route: 'refused', reason: 'insufficient' }, amount: p.amountLamports, to: p.to, fee: 650_000n, abandonLamports: 0n, guard: { verdict: 'hold', crowd: 0, threshold: 0, reasons: [], waitSeconds: null, youngNote: false } } as PaymentPlan;
      }),
    });
    const sw = w as unknown as StyxWalletView;
    renderSend(sw);
    fireEvent.change(screen.getByLabelText(s.amountLabel), { target: { value: '0.005' } });
    fireEvent.change(screen.getByLabelText(s.toLabel), { target: { value: REQUEST } });
    fireEvent.click(await screen.findByRole('button', { name: en.v2.schedule.button }));
    const line = await screen.findByTestId('v2-schedule-state');
    await waitFor(() => expect(line.textContent).toContain(en.v2.schedule.waitingDeposit));
    expect(document.body.textContent).not.toContain(en.v2.schedule.waitingUnknown);
    expect(fr.v2.schedule.waitingDeposit).toBeTruthy();
  });
});
