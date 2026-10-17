/** The treasury fee on v2 deposits (founder 2026-10-04 points 30 and 34): shown before the user signs, EN and FR. */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import FreeAmountTopUp from '@/components/pay/v2/FreeAmountTopUp';
import FreeAmountSend from '@/components/pay/v2/FreeAmountSend';
import { PayV2Context } from '@/lib/pay-v2/wire';
import type { BalanceView, DepositSigner, StyxWalletView } from '@/lib/pay-v2/core';

const DOORS = [5_000_000n, 10_000_000n, 20_000_000n, 50_000_000n, 100_000_000n, 200_000_000n, 500_000_000n, 1_000_000_000n, 2_000_000_000n, 5_000_000_000n];

function wallet(backup: Partial<BalanceView['backup']> = {}, fee: { depositFeeBps?: bigint } = {}) {
  return {
    balance: vi.fn(() => ({
      totalLamports: 0n,
      v1: { notes: [], lamports: 0n },
      v2: { ready: 0n, maturing: [], lamports: 0n },
      backup: { backedLamports: 0n, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false, ...backup },
    })),
    poolParams: vi.fn(() => ({ F: 650_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10_000_000_000n, doors: DOORS, ...fee })),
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

describe('the deposit fee line', () => {
  it('shows the fee, its percentage and what the private balance gains, before the deposit is signed', () => {
    const w = wallet({}, { depositFeeBps: 100n });
    renderWith(<FreeAmountTopUp />, w);
    fireEvent.change(screen.getByLabelText(t.amountLabel), { target: { value: '1.25' } });
    const line = screen.getByTestId('v2-deposit-fee').textContent ?? '';
    expect(line).toBe(t.fee.replace('{fee}', '0.0125').replace('{pct}', '1').replace('{net}', '1.2375'));
    expect(w.deposit).not.toHaveBeenCalled();
  });
  it('shows no fee line when the pool takes no fee', () => {
    renderWith(<FreeAmountTopUp />, wallet());
    fireEvent.change(screen.getByLabelText(t.amountLabel), { target: { value: '1.25' } });
    expect(screen.queryByTestId('v2-deposit-fee')).toBeNull();
  });
  it('a send above the private balance says the fee of the door it deposits (verify8 L1: never shown in prod)', () => {
    const w = { ...wallet({}, { depositFeeBps: 100n }), planPaymentTopUp: vi.fn(() => [10_000_000n]) };
    renderWith(<FreeAmountSend initialAsLink initialAmount="0.004" />, w);
    expect(screen.getByTestId('v2-schedule-deposit-fee').textContent).toBe(t.fee.replace('{fee}', '0.0001').replace('{pct}', '1').replace('{net}', '0.0099'));
    expect(w.deposit).not.toHaveBeenCalled();
  });
  it('a send says no deposit fee when the pool takes none, or when it deposits nothing (verify8b G4, G5)', () => {
    const noFee = { ...wallet(), planPaymentTopUp: vi.fn(() => [10_000_000n]) };
    const r = renderWith(<FreeAmountSend initialAsLink initialAmount="0.004" />, noFee);
    expect(screen.getByTestId('v2-schedule-short')).toBeInTheDocument();
    expect(screen.queryByTestId('v2-schedule-deposit-fee')).toBeNull();
    r.unmount();
    // the core plans no door (what arrives covers it): no fee line, though the pool takes one
    const none = { ...wallet({}, { depositFeeBps: 100n }), planPaymentTopUp: vi.fn(() => [] as bigint[]) };
    renderWith(<FreeAmountSend initialAsLink initialAmount="0.004" />, none);
    expect(screen.getByTestId('v2-schedule-short')).toBeInTheDocument();
    expect(screen.queryByTestId('v2-schedule-deposit-fee')).toBeNull();
  });

  it('has a French line with the same placeholders', () => {
    for (const k of ['{fee}', '{pct}', '{net}']) expect(fr.v2.topup.fee).toContain(k);
    expect(fr.v2.topup.fee).not.toBe(t.fee);
  });
});
