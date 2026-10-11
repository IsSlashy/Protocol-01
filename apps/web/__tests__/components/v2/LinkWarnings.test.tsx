import { describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import FreeAmountSend from '@/components/pay/v2/FreeAmountSend';
import { PayV2Context } from '@/lib/pay-v2/wire';
import type { GuardVerdict, PaymentPlan, StyxWalletView } from '@/lib/pay-v2/core';

/**
 * WP10d, founder points 54, 58 and 59: the plain warnings before an exit back to the user's own wallets, before an
 * exact exit its amount gives away, and before paying a request with money that arrived after it.
 */

const ADDRESS = '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU';
const REQ_OPEN = (() => {
  const raw = Uint8Array.from({ length: 233 }, (_, i) => (i === 0 ? 1 : 7));
  raw.fill(0, 217, 225);
  return Buffer.from(raw).toString('base64url');
})();
const SEND: GuardVerdict = { verdict: 'send', crowd: 41, threshold: 20, reasons: [], waitSeconds: null, youngNote: false };

function fakeWallet(over: Partial<PaymentPlan> = {}) {
  const cancel = vi.fn();
  const w = {
    balance: vi.fn(() => ({
      totalLamports: 2_000_000_000n,
      v1: { notes: [], lamports: 0n },
      v2: { ready: 2_000_000_000n, maturing: [], lamports: 2_000_000_000n },
      backup: { backedLamports: 0n, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false },
    })),
    poolParams: vi.fn(() => ({ F: 650_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10_000_000_000n, doors: [] })),
    planPayment: vi.fn((o: { to: unknown; amountLamports: bigint }) => ({ id: 'pay:1', route: { route: 'v2' }, amount: o.amountLamports, to: o.to, guard: SEND, fee: 650_000n, abandonLamports: 0n, ...over }) as PaymentPlan),
    prepare: vi.fn(async (plan: PaymentPlan, _o?: { confirmSelfLink?: boolean; confirmExactExit?: boolean }) => ({ plan, proofStartedAt: 1, cancel })),
    send: vi.fn(async () => ({ planId: 'pay:1', attempts: 1, slot: 123n })),
    exitDiluted: vi.fn(async (_o: { address: string; amountLamports: bigint }) => ({ pieces: [50_000_000n, 20_000_000n], kept: 3_000_000n, results: [] })),
    createRequest: vi.fn(),
    deposit: vi.fn(),
    on: vi.fn(() => () => {}),
  };
  return w as typeof w & StyxWalletView;
}

/** `own`: the address is the connected wallet, so a payment to it is the user's own withdrawal (point 82 note) */
function renderSend(wallet: StyxWalletView, own = false) {
  return render(
    <PayV2Context.Provider value={{ wallet, depositSigner: own ? { address: ADDRESS, sendDeposit: vi.fn() } : null }}>
      <FreeAmountSend />
    </PayV2Context.Provider>,
  );
}
const s = en.v2.send;
const l = en.v2.links;
const amountField = () => screen.getByLabelText(s.amountLabel);
const toField = () => screen.getByLabelText(s.toLabel);

describe('point 54: an exit back to one of the user deposit wallets or its funder', () => {
  it('shows the plain dialog, starts no proof, and cancel clears the address', async () => {
    const w = fakeWallet({ selfLink: { kind: 'funder', address: ADDRESS } });
    renderSend(w);
    fireEvent.change(toField(), { target: { value: ADDRESS } });
    fireEvent.change(amountField(), { target: { value: '0.1' } });
    const dlg = await screen.findByRole('alertdialog');
    expect(dlg.textContent).toContain(l.selfTitle);
    expect(dlg.textContent).toContain(l.selfFunder.replace('{address}', ADDRESS));
    await new Promise((r) => setTimeout(r, 50));
    expect(w.prepare).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: l.selfCancel }));
    expect((toField() as HTMLInputElement).value).toBe('');
    expect(w.prepare).not.toHaveBeenCalled();
  });

  it('fix3: funders that could not be read: says the check could not run, starts no proof, and needs the confirmation', async () => {
    const DEP = '5ZyYaB8r29K1Mjm8nuEYy7AkNQREwyAsHpb8HSHLcoS9';
    const w = fakeWallet({ selfLink: { kind: 'funders-unknown', address: ADDRESS, wallets: [DEP] } });
    renderSend(w);
    fireEvent.change(toField(), { target: { value: ADDRESS } });
    fireEvent.change(amountField(), { target: { value: '0.1' } });
    const dlg = await screen.findByRole('alertdialog');
    expect(dlg.textContent).toContain(l.selfUnknownTitle);
    expect(dlg.textContent).toContain(l.selfUnknown.replaceAll('{wallets}', DEP).replaceAll('{address}', ADDRESS));
    expect(dlg.textContent).not.toContain(l.selfTitle);
    await new Promise((r) => setTimeout(r, 50));
    expect(w.prepare).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: s.button })).toBeDisabled();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: l.selfConfirm })));
    await waitFor(() => expect(w.prepare).toHaveBeenCalledTimes(1));
    expect(w.prepare.mock.calls[0][1]).toEqual(expect.objectContaining({ confirmSelfLink: true }));
    // the French copy says the same
    expect(fr.v2.links.selfUnknown).toContain('{wallets}');
    expect(fr.v2.links.selfUnknown).toContain('{address}');
  });

  it('continues only after the user confirms, and tells the core so', async () => {
    const w = fakeWallet({ selfLink: { kind: 'own-deposit-wallet', address: ADDRESS } });
    renderSend(w);
    fireEvent.change(toField(), { target: { value: ADDRESS } });
    fireEvent.change(amountField(), { target: { value: '0.1' } });
    expect((await screen.findByRole('alertdialog')).textContent).toContain(l.selfOwn.replace('{address}', ADDRESS));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: l.selfConfirm })));
    await waitFor(() => expect(w.prepare).toHaveBeenCalledTimes(1));
    expect(w.prepare.mock.calls[0][1]).toEqual(expect.objectContaining({ confirmSelfLink: true }));
  });
});

describe('point 58: an exact exit that its amount gives away', () => {
  it('offers the shifted amount first (WP10e item 4); choosing it withdraws through exitDiluted, never the exact exit', async () => {
    const w = fakeWallet({ exactExit: 'equals-received', dilution: { pieces: [51_300_000n], kept: 21_700_000n, total: 51_300_000n, topUp: 0n, noOtherBalance: true } });
    renderSend(w, true);
    fireEvent.change(toField(), { target: { value: ADDRESS } });
    fireEvent.change(amountField(), { target: { value: '0.073' } });
    const dlg = await screen.findByRole('alertdialog');
    expect(dlg.textContent).toContain(l.exactTitle);
    expect(dlg.textContent).toContain(l.exactReceived.replace('{amount}', '0.073'));
    expect(dlg.textContent).toContain(l.exactShiftedDown.replace('{total}', '0.0513').replace('{spread}', '120 min').replace('{kept}', '0.0217'));
    // the residual, said plainly: no other private balance to mix with
    expect(dlg.textContent).toContain(l.exactAloneWarning);
    await new Promise((r) => setTimeout(r, 50));
    expect(w.prepare).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: l.exactParts })));
    await waitFor(() => expect(w.exitDiluted).toHaveBeenCalledTimes(1));
    expect(w.exitDiluted.mock.calls[0][0]).toEqual(expect.objectContaining({ address: ADDRESS, amountLamports: 73_000_000n }));
    expect(w.prepare).not.toHaveBeenCalled();
    expect(w.send).not.toHaveBeenCalled();
  });

  it('an upward shift says the extra comes from the rest of the private balance', async () => {
    const w = fakeWallet({ exactExit: 'equals-received', dilution: { pieces: [91_200_000n], kept: 0n, total: 91_200_000n, topUp: 18_200_000n, noOtherBalance: false } });
    renderSend(w, true);
    fireEvent.change(toField(), { target: { value: ADDRESS } });
    fireEvent.change(amountField(), { target: { value: '0.073' } });
    const dlg = await screen.findByRole('alertdialog');
    expect(dlg.textContent).toContain(l.exactShiftedUp.replace('{total}', '0.0912').replace('{spread}', '120 min').replace('{topUp}', '0.0182'));
    expect(dlg.textContent).not.toContain(l.exactAloneWarning);
    expect(screen.getByRole('button', { name: l.exactParts })).toBeTruthy();
  });

  it('the exact exit is built only after the clear warning is accepted', async () => {
    const w = fakeWallet({ exactExit: 'not-standard', dilution: { pieces: [50_000_000n], kept: 23_000_000n, total: 50_000_000n, topUp: 0n, noOtherBalance: false } });
    renderSend(w, true);
    fireEvent.change(toField(), { target: { value: ADDRESS } });
    fireEvent.change(amountField(), { target: { value: '0.073' } });
    expect((await screen.findByRole('alertdialog')).textContent).toContain(l.exactNotStandard.replace('{amount}', '0.073'));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: l.exactForce })));
    await waitFor(() => expect(w.prepare).toHaveBeenCalledTimes(1));
    expect(w.prepare.mock.calls[0][1]).toEqual(expect.objectContaining({ confirmExactExit: true }));
    expect(w.exitDiluted).not.toHaveBeenCalled();
  });

  it('point 82 note: paying SOMEONE ELSE\'s Solana address is a send: the core flags no exact amount, so no warning, the proof starts at once', async () => {
    // pool-core point 82: exactExit and the dilution are set for the user's own withdrawal only
    const w = fakeWallet({ guard: { verdict: 'send', notice: true, crowd: 3, threshold: 20, reasons: [], waitSeconds: 0, youngNote: false } });
    renderSend(w);
    fireEvent.change(toField(), { target: { value: ADDRESS } });
    fireEvent.change(amountField(), { target: { value: '0.073' } });
    await waitFor(() => expect(w.prepare).toHaveBeenCalled());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByRole('button', { name: l.exactParts })).toBeNull();
    expect(screen.getByTestId('v2-guard-notice')).toBeInTheDocument();
  });

  it('a standard exit with no risk: no dialog, the proof starts at once', async () => {
    const w = fakeWallet();
    renderSend(w);
    fireEvent.change(toField(), { target: { value: ADDRESS } });
    fireEvent.change(amountField(), { target: { value: '0.05' } });
    await waitFor(() => expect(w.prepare).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});

describe('point 59: a request paid with money that arrived after it (warn only)', () => {
  it('warns in plain words and offers to wait; paying stays possible (no forced delay)', async () => {
    const w = fakeWallet({ requestTime: { ownDepositsAfter: 1, othersSince: 2, threshold: 20 } });
    renderSend(w);
    fireEvent.change(amountField(), { target: { value: '1' } });
    fireEvent.change(toField(), { target: { value: REQ_OPEN } });
    const warn = await screen.findByTestId('v2-request-time');
    expect(warn.textContent).toContain(l.requestTime.replace('{deposited}', l.depositedMany.replace('{n}', '2')));
    await waitFor(() => expect(w.prepare).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('button', { name: l.requestWait })).toBeInTheDocument();
  });
});

describe('the French copy exists for every warning', () => {
  it('same keys, no dash characters', () => {
    expect(Object.keys(fr.v2.links).sort()).toEqual(Object.keys(en.v2.links).sort());
    for (const v of [...Object.values(en.v2.links), ...Object.values(fr.v2.links)]) expect(v).not.toMatch(/[–—]/);
  });
});
