/**
 * Founder decision 2026-12-07: on the envelope screen, with a wallet connected, a note the user deposited themselves
 * shows a real button, "Withdraw to my wallet". It sets the destination to the connected wallet with nothing to type,
 * shows the plain warning (the withdrawal returns publicly to the deposit wallet) and a confirm step, and only then
 * plans the withdrawal through the core's own-deposit path (planPayment's confirmOwnDepositExit).
 *
 * A note received from someone else shows no such button and keeps today's screen and texts. The screen never lifts a
 * block by itself: it follows the core, which must mark both the plan and the verdict as taken on that path.
 */
import { describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import FreeAmountSend from '@/envelope-runtime/components/pay/v2/FreeAmountSend';
import { PayV2Context, type PayV2Value } from '@/envelope-runtime/lib/pay-v2/wire';
import type { GuardVerdict, PaymentPlan, StyxWalletView } from '@/envelope-runtime/lib/pay-v2/core';
import { ENVELOPE_FUNDING_DOORS, PREPAID_ENVELOPE_NOTE_CAP } from '@protocol-01/pool-core/envelope/fixed-envelope';

vi.mock('@/app/_styx/scene/useNoteState', () => ({ useNoteState: () => {} }));

const F = 650_000n;
const SOL = 1_000_000_000n;
const ADDRESS = '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU';
/** the whole note of 1 SOL + 3F, less the fee the withdrawal spends */
const AMOUNT = SOL + 2n * F;
const OWN = { id: 'note:own', faceSol: 1, feeReserve: 3n * F, ownDepositExit: true as const };
const RECEIVED = { id: 'note:received', faceSol: 1, feeReserve: 2n * F };
const s = en.v2.send;

/** what the core answers on the path: the self-link and the crowd are there, as notices */
const ON_PATH: GuardVerdict = {
  verdict: 'send', crowd: 1, threshold: 20, waitSeconds: 0, youngNote: false, ownDepositExit: true,
  reasons: [
    { code: 'crowd', blocking: false, crowd: 1, detail: '1 wallet group' },
    { code: 'self-link', blocking: false, detail: 'The destination is a deposit address of this wallet or funded one.' },
    { code: 'exact-exit', blocking: false, detail: 'not a standard size' },
  ],
};

function wallet(guard: GuardVerdict, marks: { plan: boolean } = { plan: true }) {
  return {
    balance: vi.fn(() => ({
      totalLamports: 2n * SOL + 5n * F,
      v1: { notes: [], lamports: 0n },
      v2: { ready: 2n * SOL + 5n * F, envelopes: [OWN, RECEIVED], maturing: [], lamports: 2n * SOL + 5n * F },
      backup: { backedLamports: 0n, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false },
    })),
    poolParams: vi.fn(() => ({ a: 0n, claimsOn: true, F, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: PREPAID_ENVELOPE_NOTE_CAP, doors: [...ENVELOPE_FUNDING_DOORS], depositFeeBps: 0n })),
    planPayment: vi.fn((o: Parameters<StyxWalletView['planPayment']>[0]) => ({
      id: 'pay:1', route: { route: 'v2' }, amount: o.amountLamports, to: o.to, guard, fee: F, abandonLamports: 0n,
      selfLink: { kind: 'own-deposit-wallet', address: ADDRESS }, exactExit: 'not-standard',
      ...(marks.plan ? { ownDepositExit: true } : {}),
    }) as PaymentPlan),
    prepare: vi.fn(async (plan: PaymentPlan) => ({ plan, proofStartedAt: 1, cancel: vi.fn() })),
    send: vi.fn(async () => ({ planId: 'pay:1', attempts: 1, slot: 77n })),
    createRequest: vi.fn(),
    deposit: vi.fn(),
    on: vi.fn(() => () => {}),
  };
}

function mount(w: ReturnType<typeof wallet>, o: { connected?: boolean } = {}) {
  const value = {
    wallet: w, relayReady: true,
    depositSigner: o.connected === false ? null : { address: ADDRESS, sendDeposit: vi.fn() },
  } as unknown as PayV2Value;
  render(<PayV2Context.Provider value={value}><FreeAmountSend /></PayV2Context.Provider>);
  const [own, received] = screen.getAllByRole('radio');
  return { pick: (which: 'own' | 'received') => fireEvent.click(which === 'own' ? own : received) };
}

const ownPlans = (w: ReturnType<typeof wallet>) => w.planPayment.mock.calls.filter(([o]) => o.confirmOwnDepositExit !== undefined || o.to.kind === 'address');

describe('the envelope screen: withdraw an own-deposited note to the connected wallet', () => {
  it('a real button, the warning, a confirm step, then the withdrawal through the core\'s own-deposit path', async () => {
    const w = wallet(ON_PATH);
    const { pick } = mount(w);
    expect(screen.queryByTestId('v2-own-deposit-exit')).toBeNull(); // no note picked yet
    pick('own');
    const offer = screen.getByTestId('v2-own-deposit-exit');
    expect(offer.tagName).toBe('BUTTON');
    expect(offer.className).toContain('btn-secondary');
    expect(offer.textContent).toBe('Withdraw to my wallet');

    // the click plans nothing: it shows the warning, the amount and the connected wallet, with nothing to type
    await act(async () => fireEvent.click(offer));
    const warning = screen.getByTestId('v2-own-deposit-warning');
    expect(warning.getAttribute('role')).toBe('alertdialog');
    expect(warning.textContent).toContain('This withdrawal returns publicly to the wallet of your deposit: everyone can see that this money is yours. Nobody else is linked.');
    expect(screen.getByTestId('v2-own-deposit-detail').textContent).toBe(s.ownDepositExitDetail.replace('{amount}', '1.0013').replace('{address}', ADDRESS).replace('{fee}', '0.00065'));
    expect(screen.queryByTestId('v2-own-deposit-exit')).toBeNull();
    expect(screen.queryByTestId('v2-own-deposit-send')).toBeNull();
    expect(ownPlans(w)).toHaveLength(0);
    expect(w.prepare).not.toHaveBeenCalled();

    // the confirmation is what plans it, with the flag, for that note, whole, to the connected wallet
    await act(async () => fireEvent.click(screen.getByTestId('v2-own-deposit-confirm')));
    await waitFor(() => expect(w.prepare).toHaveBeenCalledTimes(1));
    expect(ownPlans(w)).toHaveLength(1);
    expect(ownPlans(w)[0][0]).toEqual({ to: { kind: 'address', address: ADDRESS }, amountLamports: AMOUNT, source: 'v2-balance', envelopeNoteId: OWN.id, confirmOwnDepositExit: true });
    expect(w.prepare.mock.calls[0]).toHaveLength(1); // no override passed to the core: it decides alone
    expect(screen.queryByTestId('v2-guard-hold')).toBeNull();
    expect(screen.queryByTestId('v2-own-deposit-confirm')).toBeNull();
    expect(screen.getByTestId('v2-own-deposit-warning').textContent).toContain(s.ownDepositExitWarning); // still on screen

    const send = await screen.findByTestId('v2-own-deposit-send');
    expect(send.textContent).toBe('Withdraw to my wallet');
    await waitFor(() => expect(send).toBeEnabled());
    await act(async () => fireEvent.click(send));
    expect(w.send).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(s.sentBody.replace('{slot}', '77'))).toBeInTheDocument();
  });

  it('Cancel leaves the warning: nothing was planned or sent, and the envelope form is back', async () => {
    const w = wallet(ON_PATH);
    const { pick } = mount(w);
    pick('own');
    await act(async () => fireEvent.click(screen.getByTestId('v2-own-deposit-exit')));
    expect(screen.getByLabelText(s.envelopeRecipient)).toBeDisabled();
    await act(async () => fireEvent.click(screen.getByTestId('v2-own-deposit-cancel')));
    expect(screen.queryByTestId('v2-own-deposit-warning')).toBeNull();
    expect(screen.getByTestId('v2-own-deposit-exit')).toBeEnabled();
    expect(screen.getByLabelText(s.envelopeRecipient)).toBeEnabled();
    expect(ownPlans(w)).toHaveLength(0);
    expect(w.send).not.toHaveBeenCalled();
  });

  it('picking another note after the confirmation drops it: the received note is never planned on the path', async () => {
    const w = wallet(ON_PATH);
    const { pick } = mount(w);
    pick('own');
    await act(async () => fireEvent.click(screen.getByTestId('v2-own-deposit-exit')));
    await act(async () => fireEvent.click(screen.getByTestId('v2-own-deposit-confirm')));
    await waitFor(() => expect(ownPlans(w)).toHaveLength(1));
    await act(async () => pick('received'));
    expect(screen.queryByTestId('v2-own-deposit-warning')).toBeNull();
    expect(screen.queryByTestId('v2-own-deposit-send')).toBeNull();
    await act(async () => pick('own'));
    expect(screen.getByTestId('v2-own-deposit-exit')).toBeInTheDocument(); // asked again, from the start
    expect(ownPlans(w)).toHaveLength(1);
    expect(w.send).not.toHaveBeenCalled();
  });

  it('a received note keeps today\'s screen: no button, the same texts, and the address-entry link still works', async () => {
    const w = wallet(ON_PATH);
    const { pick } = mount(w);
    pick('received');
    expect(screen.queryByTestId('v2-own-deposit-exit')).toBeNull();
    expect(screen.queryByTestId('v2-own-deposit-warning')).toBeNull();
    expect(screen.getByLabelText(s.envelopeRecipient)).toBeEnabled();
    expect(screen.getByTestId('v2-link-before').textContent).toBe(s.envelopeBefore);
    const link = screen.getByTestId('v2-by-link');
    expect(link.textContent).toBe(s.envelopeWithdraw);
    await act(async () => fireEvent.click(link));
    expect(screen.getByLabelText(s.toLabel)).toBeEnabled();
    expect(screen.getByLabelText(s.amountLabel)).toBeEnabled();
    expect(screen.getByTestId('v2-by-link').textContent).toBe(s.envelopeInstead);
    expect(ownPlans(w)).toHaveLength(0);
  });

  it('no connected wallet: no button, even for an own note', () => {
    const w = wallet(ON_PATH);
    const { pick } = mount(w, { connected: false });
    pick('own');
    expect(screen.queryByTestId('v2-own-deposit-exit')).toBeNull();
  });

  it('what the core still blocks on the path stays blocked: the hold is shown, no proof, no send', async () => {
    const held: GuardVerdict = {
      ...ON_PATH, verdict: 'hold', waitSeconds: null,
      reasons: [...ON_PATH.reasons, { code: 'exit-crowd', blocking: true, crowd: 1, detail: '0 withdrawals to other wallets landed since your latest received payment' }],
    };
    const w = wallet(held);
    const { pick } = mount(w);
    pick('own');
    await act(async () => fireEvent.click(screen.getByTestId('v2-own-deposit-exit')));
    await act(async () => fireEvent.click(screen.getByTestId('v2-own-deposit-confirm')));
    const hold = await screen.findByTestId('v2-guard-hold');
    expect(hold.textContent).toContain(s.strictHold);
    expect(hold.textContent).toContain(en.v2.guardReasons.exits);
    expect(hold.textContent).not.toContain(en.v2.guardReasons.linkedAddress); // a notice on this path, not a block
    expect(screen.getByTestId('v2-withdrawal-waits').textContent).toBe(s.withdrawalWaits);
    expect(screen.getByTestId('v2-own-deposit-send')).toBeDisabled();
    expect(w.prepare).not.toHaveBeenCalled();
    expect(w.send).not.toHaveBeenCalled();
  });

  it('the screen lifts nothing by itself: a plan or a verdict the core did not mark as taken on the path stays blocked', async () => {
    for (const w of [wallet(ON_PATH, { plan: false }), wallet({ ...ON_PATH, ownDepositExit: undefined })]) {
      const { pick } = mount(w);
      pick('own');
      await act(async () => fireEvent.click(screen.getByTestId('v2-own-deposit-exit')));
      await act(async () => fireEvent.click(screen.getByTestId('v2-own-deposit-confirm')));
      const hold = await screen.findByTestId('v2-guard-hold');
      expect(hold.textContent).toContain(en.v2.guardReasons.linkedAddress);
      expect(screen.getByTestId('v2-own-deposit-send')).toBeDisabled();
      expect(w.prepare).not.toHaveBeenCalled();
      expect(w.send).not.toHaveBeenCalled();
      cleanup();
    }
  });

  it('the French button and warning are the founder\'s words', () => {
    expect(fr.v2.send.ownDepositExitButton).toBe('Retirer vers mon wallet');
    expect(fr.v2.send.ownDepositExitWarning).toBe('Ce retrait revient publiquement vers le wallet de votre dépôt : tout le monde peut voir que cet argent est le vôtre. Personne d’autre n’est relié.');
    expect(s.ownDepositExitButton).toBe('Withdraw to my wallet');
    for (const k of ['ownDepositExitDetail', 'ownDepositExitConfirm', 'ownDepositExitCancel', 'ownDepositExitRefused'] as const) {
      expect(fr.v2.send[k]).toBeTruthy();
      expect(fr.v2.send[k]).not.toBe(s[k]);
    }
    expect(fr.v2.send.ownDepositExitDetail).toContain('{amount}');
    expect(fr.v2.send.ownDepositExitDetail).toContain('{address}');
    expect(`${JSON.stringify(Object.entries(fr.v2.send).filter(([k]) => k.startsWith('ownDepositExit')))}${JSON.stringify(Object.entries(s).filter(([k]) => k.startsWith('ownDepositExit')))}`).not.toMatch(new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`));
  });
});
