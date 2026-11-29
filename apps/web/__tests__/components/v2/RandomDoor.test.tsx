import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import FreeAmountSend from '@/components/pay/v2/FreeAmountSend';
import { PayV2Context } from '@/lib/pay-v2/wire';
import type { DepositSigner, PaymentPlan, StyxWalletView } from '@/lib/pay-v2/core';
import { doorBudget } from '@/lib/pay-v2/scheduled';

/**
 * privacy-2026-11 fix 2: the core draws the door of a scheduled send among the quiet ones, up to twice the smallest. A
 * drawn door the deposit wallet cannot pay, while a smaller one fits, is drawn again within what the wallet holds,
 * shown with one line, and deposited only at the next press: never a door other than the one on the screen.
 */

const SOL = 1_000_000_000n;
const REQUEST = 'A'.repeat(311);
const s = en.v2.send;

/** a core whose draw gave 1 SOL; within a cap below 1 SOL it offers 0.5 SOL, and below 0.5 SOL every door (none fits) */
function wallet() {
  const w = {
    balance: () => ({
      totalLamports: 0n, v1: { notes: [], lamports: 0n }, v2: { ready: 0n, maturing: [], lamports: 0n },
      backup: { backedLamports: 0n, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false },
    }),
    poolParams: () => ({ F: 650_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10n * SOL, doors: [SOL / 2n, SOL] }),
    planPayment: vi.fn((p: { to: PaymentPlan['to']; amountLamports: bigint }) => ({
      id: 'p', route: { route: 'refused', reason: 'insufficient' }, amount: p.amountLamports, to: p.to, fee: 650_000n, abandonLamports: 0n,
      guard: { verdict: 'hold', crowd: 0, threshold: 20, reasons: [], waitSeconds: null, youngNote: false },
    }) as PaymentPlan),
    prepare: vi.fn(async (plan: PaymentPlan) => ({ plan, proofStartedAt: 1, cancel: vi.fn() })),
    send: vi.fn(),
    createRequest: vi.fn(),
    deposit: vi.fn(),
    planPaymentTopUp: vi.fn((o: { amountLamports: bigint; maxDoorSum?: bigint }) =>
      o.maxDoorSum === undefined || o.maxDoorSum >= SOL || o.maxDoorSum < SOL / 2n ? [SOL] : [SOL / 2n]),
    on: () => () => {},
  };
  return w as unknown as StyxWalletView & { deposit: ReturnType<typeof vi.fn>; planPaymentTopUp: ReturnType<typeof vi.fn> };
}

function renderSend(w: StyxWalletView, signer: DepositSigner) {
  return render(
    <PayV2Context.Provider value={{ wallet: w, depositSigner: signer }}>
      <FreeAmountSend />
    </PayV2Context.Provider>,
  );
}

async function fill() {
  fireEvent.change(screen.getByLabelText(s.amountLabel), { target: { value: '0.35' } });
  fireEvent.change(screen.getByLabelText(s.toLabel), { target: { value: REQUEST } });
  return screen.findByRole('button', { name: en.v2.schedule.button });
}

// the shortfall line's deposit part ("the send deposits {deposit} SOL from your wallet")
const shortLine = (deposit: string) => en.v2.schedule.short.split(': ')[1].split(' (')[0].replace('{deposit}', deposit);

describe('privacy-2026-11 fix 2: the drawn door and the wallet', () => {
  it('a door the wallet cannot pay: drawn again within it, said, and deposited only at the next press', async () => {
    const w = wallet();
    const lamports = vi.fn(async () => 700_000_000n);
    renderSend(w, { address: 'W', sendDeposit: vi.fn(), lamports });
    const button = await fill();
    expect(document.body.textContent).toContain(shortLine('1'));
    fireEvent.click(button);
    const line = await screen.findByTestId('v2-schedule-redrawn');
    expect(line.textContent).toBe('Your wallet holds 0.7 SOL: the deposit is now 0.5 SOL. Check it and press again.');
    // the screen shows the door that will be deposited, and nothing left yet
    expect(document.body.textContent).toContain(shortLine('0.5'));
    expect(w.deposit).not.toHaveBeenCalled();
    expect(w.planPaymentTopUp).toHaveBeenLastCalledWith({ amountLamports: 350_000_000n, maxDoorSum: 699_900_000n });
    fireEvent.click(screen.getByRole('button', { name: en.v2.schedule.button }));
    await waitFor(() => expect(w.deposit).toHaveBeenCalledTimes(1));
    expect(w.deposit.mock.calls[0][0]).toBe(SOL / 2n);
    // the wallet was read once, at the first press
    expect(lamports).toHaveBeenCalledTimes(1);
  });

  // merge-2026-11-08 (feat/wallet-words into the T7 tree): the send deposits from a one-time address by default (option
  // d), funded for the drawn door itself. A cap found on the wallet route must not follow the user back to that address.
  it('the cap is the wallet route\'s only: back on the one-time address, the drawn door again and no wallet line', async () => {
    const w = wallet();
    const lamports = vi.fn(async () => 700_000_000n);
    const source: DepositSigner = { address: '', sendDeposit: vi.fn() };
    render(
      <PayV2Context.Provider value={{ wallet: w, depositSigner: { address: 'W', sendDeposit: vi.fn(), lamports }, oneTimeDeposit: { source, funding: null, resume: vi.fn() } }}>
        <FreeAmountSend />
      </PayV2Context.Provider>,
    );
    await fill();
    fireEvent.click(screen.getByTestId('v2-deposit-route'));
    fireEvent.click(screen.getByRole('button', { name: en.v2.schedule.button }));
    await screen.findByTestId('v2-schedule-redrawn');
    expect(document.body.textContent).toContain(shortLine('0.5'));
    fireEvent.click(screen.getByTestId('v2-deposit-route'));
    expect(screen.queryByTestId('v2-schedule-redrawn')).toBeNull();
    expect(document.body.textContent).toContain(shortLine('1'));
    fireEvent.click(screen.getByRole('button', { name: en.v2.schedule.button }));
    await waitFor(() => expect(w.deposit).toHaveBeenCalledTimes(1));
    expect(w.deposit.mock.calls[0][0]).toBe(SOL);
    expect(w.deposit.mock.calls[0][1]).toBe(source);
    expect(lamports).toHaveBeenCalledTimes(1);
  });

  // merge-2026-11-08 repair (review): af4302eb says the cap applies again back on the wallet route, the wallet read once
  it('back on the wallet route the cap applies again: the redrawn door is deposited from the wallet, read once', async () => {
    const w = wallet();
    const lamports = vi.fn(async () => 700_000_000n);
    const signer: DepositSigner = { address: 'W', sendDeposit: vi.fn(), lamports };
    const source: DepositSigner = { address: '', sendDeposit: vi.fn() };
    render(
      <PayV2Context.Provider value={{ wallet: w, depositSigner: signer, oneTimeDeposit: { source, funding: null, resume: vi.fn() } }}>
        <FreeAmountSend />
      </PayV2Context.Provider>,
    );
    await fill();
    fireEvent.click(screen.getByTestId('v2-deposit-route'));
    fireEvent.click(screen.getByRole('button', { name: en.v2.schedule.button }));
    await screen.findByTestId('v2-schedule-redrawn');
    fireEvent.click(screen.getByTestId('v2-deposit-route'));
    expect(screen.queryByTestId('v2-schedule-redrawn')).toBeNull();
    expect(document.body.textContent).toContain(shortLine('1'));
    fireEvent.click(screen.getByTestId('v2-deposit-route'));
    expect(screen.getByTestId('v2-schedule-redrawn').textContent).toBe('Your wallet holds 0.7 SOL: the deposit is now 0.5 SOL. Check it and press again.');
    expect(document.body.textContent).toContain(shortLine('0.5'));
    fireEvent.click(screen.getByRole('button', { name: en.v2.schedule.button }));
    await waitFor(() => expect(w.deposit).toHaveBeenCalledTimes(1));
    expect(w.deposit.mock.calls[0][0]).toBe(SOL / 2n);
    expect(w.deposit.mock.calls[0][1]).toBe(signer);
    expect(lamports).toHaveBeenCalledTimes(1);
  });

  // merge-2026-11-08 repair (review): the press on the wallet route awaits the wallet's balance; a route switch made
  // during that read must not leave the deposit to the wallet while the screen shows the one-time address
  it('while the press reads the wallet, no route switch, no second press, no edit; the deposit goes the way it was pressed', async () => {
    const w = wallet();
    let read!: (v: bigint) => void;
    const lamports = vi.fn(() => new Promise<bigint>((ok) => { read = ok; }));
    const signer: DepositSigner = { address: 'W', sendDeposit: vi.fn(), lamports };
    const source: DepositSigner = { address: '', sendDeposit: vi.fn() };
    render(
      <PayV2Context.Provider value={{ wallet: w, depositSigner: signer, oneTimeDeposit: { source, funding: null, resume: vi.fn() } }}>
        <FreeAmountSend />
      </PayV2Context.Provider>,
    );
    await fill();
    fireEvent.click(screen.getByTestId('v2-deposit-route'));
    fireEvent.click(screen.getByRole('button', { name: en.v2.schedule.button }));
    await waitFor(() => expect(lamports).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('v2-deposit-route')).toBeNull();
    expect(screen.getByRole('button', { name: en.v2.schedule.button })).toBeDisabled();
    expect(screen.getByLabelText(s.amountLabel)).toBeDisabled();
    expect(screen.getByLabelText(s.toLabel)).toBeDisabled();
    read(5n * SOL);
    await waitFor(() => expect(w.deposit).toHaveBeenCalledTimes(1));
    expect(w.deposit.mock.calls[0][0]).toBe(SOL);
    expect(w.deposit.mock.calls[0][1]).toBe(signer);
  });

  it('the route changed under a pending read (the wallet went): nothing starts, the next press uses the route shown', async () => {
    const w = wallet();
    let read!: (v: bigint) => void;
    const lamports = vi.fn(() => new Promise<bigint>((ok) => { read = ok; }));
    const signer: DepositSigner = { address: 'W', sendDeposit: vi.fn(), lamports };
    const source: DepositSigner = { address: '', sendDeposit: vi.fn() };
    const view = (depositSigner: DepositSigner | null) => (
      <PayV2Context.Provider value={{ wallet: w, depositSigner, oneTimeDeposit: { source, funding: null, resume: vi.fn() } }}>
        <FreeAmountSend />
      </PayV2Context.Provider>
    );
    const { rerender } = render(view(signer));
    await fill();
    fireEvent.click(screen.getByTestId('v2-deposit-route'));
    fireEvent.click(screen.getByRole('button', { name: en.v2.schedule.button }));
    await waitFor(() => expect(lamports).toHaveBeenCalledTimes(1));
    rerender(view(null));
    read(5n * SOL);
    await waitFor(() => expect(screen.getByRole('button', { name: en.v2.schedule.button })).not.toBeDisabled());
    expect(w.deposit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: en.v2.schedule.button }));
    await waitFor(() => expect(w.deposit).toHaveBeenCalledTimes(1));
    expect(w.deposit.mock.calls[0][1]).toBe(source);
  });

  it('a wallet that holds the drawn door: no second press, the drawn door is deposited', async () => {
    const w = wallet();
    renderSend(w, { address: 'W', sendDeposit: vi.fn(), lamports: async () => 5n * SOL });
    fireEvent.click(await fill());
    await waitFor(() => expect(w.deposit).toHaveBeenCalledTimes(1));
    expect(w.deposit.mock.calls[0][0]).toBe(SOL);
    expect(screen.queryByTestId('v2-schedule-redrawn')).toBeNull();
  });

  it('no door fits, or the wallet cannot be read: the drawn door goes as before (the deposit then says why it failed)', async () => {
    for (const lamports of [async () => 300_000_000n, async () => { throw new Error('rpc'); }, undefined]) {
      const w = wallet();
      const { unmount } = renderSend(w, { address: 'W', sendDeposit: vi.fn(), ...(lamports ? { lamports } : {}) });
      fireEvent.click(await fill());
      await waitFor(() => expect(w.deposit).toHaveBeenCalledTimes(1));
      expect(w.deposit.mock.calls[0][0]).toBe(SOL);
      expect(screen.queryByTestId('v2-schedule-redrawn')).toBeNull();
      unmount();
    }
  });

  it('the budget: the SOL less one network fee margin per door; null when unread', () => {
    expect(doorBudget(700_000_000n, 1)).toBe(699_900_000n);
    expect(doorBudget(700_000_000n, 2)).toBe(699_800_000n);
    expect(doorBudget(50_000n, 1)).toBe(0n);
    expect(doorBudget(null, 1)).toBeNull();
  });

  it('the line in English and French: short, no dash', () => {
    for (const x of [en.v2.schedule.redrawn, fr.v2.schedule.redrawn]) {
      expect(x).toContain('{has}');
      expect(x).toContain('{deposit}');
      expect(x).not.toMatch(/[–—]/);
    }
  });
});
