import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import FreeAmountSend from '@/components/pay/v2/FreeAmountSend';
import SendForm from '@/components/pay/SendForm';
import { PayV2Context } from '@/lib/pay-v2/wire';
import type { GuardVerdict, PaymentPlan, PreparedPayment, StyxWalletView } from '@/lib/pay-v2/core';
import { formatSol } from '@/lib/pay-v2/amount';
import { ENVELOPE_FUNDING_DOORS, ENVELOPE_NOTE_CAP } from '@protocol-01/pool-core/fixed-envelope';
import { encodeStatic } from '@protocol-01/pool-core';
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js';
import { createNoteEncryptionAddress } from '@/lib/privacy/pool/noteCrypto';
import { openRecipientClaim, sealRecipientClaim } from '@/lib/pay-v2/recipientClaim';
import UnclaimedLinks from '@/components/pay/v2/UnclaimedLinks';
import type { Asset, ChainStealthAdapter } from '@/lib/privacy/chains/types';

/**
 * The classic send with v2 on: one free amount field in place of the 1 SOL note,
 * every send through v2, the guard on every send, the proof started before the click.
 */

const ADDRESS = '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU';
const REQUEST = Buffer.from(Uint8Array.from({ length: 233 }, (_, i) => (i === 0 ? 1 : 7))).toString('base64url');
const REQ_OPEN = (() => {
  const raw = Uint8Array.from({ length: 233 }, (_, i) => (i === 0 ? 1 : 7));
  raw.fill(0, 217, 225);
  return Buffer.from(raw).toString('base64url');
})();

const SEND: GuardVerdict = { verdict: 'send', crowd: 41, threshold: 20, reasons: [], waitSeconds: null, youngNote: false };

function fakeWallet(over: Partial<PaymentPlan> = {}, guard: GuardVerdict = SEND) {
  const cancel = vi.fn();
  const order: string[] = [];
  const wallet: StyxWalletView & { cancel: typeof cancel; order: string[] } = {
    cancel,
    order,
    balance: vi.fn(() => ({
      totalLamports: 3_000_000_000n,
      v1: { notes: [{ id: 'a', lamports: 1_000_000_000n }], lamports: 1_000_000_000n },
      v2: { ready: 2_000_000_000n, maturing: [], lamports: 2_000_000_000n },
      backup: { backedLamports: 0n, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false },
    })),
    poolParams: vi.fn(() => ({ F: 650_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10_000_000_000n, doors: [] })),
    planPayment: vi.fn((o) => {
      order.push('plan');
      return { id: 'pay:1', route: { route: 'v2' }, amount: o.amountLamports, to: o.to, guard, fee: 650_000n, abandonLamports: 0n, ...over } as PaymentPlan;
    }),
    prepare: vi.fn(async (plan: PaymentPlan) => {
      order.push('prepare');
      return { plan, proofStartedAt: 1, cancel };
    }),
    send: vi.fn(async () => {
      order.push('send');
      return { planId: 'pay:1', attempts: 1, slot: 123n };
    }),
    createRequest: vi.fn(),
    deposit: vi.fn(),
    on: vi.fn(() => () => {}),
  };
  return wallet;
}

function renderSend(wallet: StyxWalletView | null) {
  return render(
    <PayV2Context.Provider value={{ wallet, depositSigner: null }}>
      <FreeAmountSend />
    </PayV2Context.Provider>,
  );
}

const s = en.v2.send;
const envelopeGroup = () => screen.getByRole('group', { name: s.envelopeFace });
const envelopeRadio = (number: number, face = 1) => screen.getByRole('radio', { name: s.envelopeOption.replace('{number}', String(number)).replace('{face}', String(face)) });
const amountField = () => screen.getByLabelText(s.amountLabel);
const toField = () => screen.getByLabelText(s.toLabel);
const sendButton = () => screen.getByRole('button', { name: new RegExp(`^(${s.button}|${s.buttonDiscreet})$`) });

afterEach(() => vi.unstubAllEnvs());

function envelopeWallet(guard = SEND) {
  const w = fakeWallet({}, guard);
  const params = w.poolParams();
  const balance = w.balance();
  w.poolParams = () => ({ ...params, a: 0n, claimsOn: true, C_note: ENVELOPE_NOTE_CAP, doors: ENVELOPE_FUNDING_DOORS });
  const envelopes = [1, 1, 3, 100].map((faceSol, i) => ({ id: 'local-note-' + i, faceSol, feeReserve: 650_000n }));
  const ready = envelopes.reduce((sum, n) => sum + BigInt(n.faceSol) * 1_000_000_000n + n.feeReserve, 0n);
  w.balance = () => ({ ...balance, totalLamports: balance.v1.lamports + ready, v2: { ...balance.v2, ready, lamports: ready, envelopes } });
  return w;
}

function setPrivateCredit(wallet: StyxWalletView, ready: bigint, maturing = 0n) {
  const balance = wallet.balance();
  wallet.balance = () => ({
    ...balance, totalLamports: balance.v1.lamports + ready + maturing,
    v2: { ready, lamports: ready + maturing, envelopes: ready >= 1_000_000_000n ? [{ id: 'received-note', faceSol: 1, feeReserve: 0n }] : [], maturing: maturing > 0n ? [{ id: 'pending', v: maturing, secondsLeft: 60, crowd: 25 }] : [] },
  });
}

const recipientSeed = new Uint8Array(32).fill(41);
const envelopeAddress = createNoteEncryptionAddress(recipientSeed);
function nativeClaim(amount: bigint) {
  const bytes = new Uint8Array(273).fill(7);
  bytes[0] = 2;
  new DataView(bytes.buffer).setBigUint64(1, amount, true);
  return 'styx-claim:' + Buffer.from(bytes).toString('base64url');
}

describe('fixed-denomination payment links', () => {
  it.each(['recharge', 'receive', 'maturing'] as const)('shows the next step before the empty wallet form: %s', async state => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const w = envelopeWallet();
    setPrivateCredit(w, 0n, state === 'maturing' ? 2_000_000_000n : 0n);
    const onTopUp = state === 'receive' ? undefined : vi.fn();
    const signer = onTopUp ? { address: ADDRESS, sendDeposit: vi.fn() } : null;
    const context = { wallet: w, depositSigner: signer };
    const view = render(<PayV2Context.Provider value={context}><FreeAmountSend onTopUp={onTopUp} initialTo={envelopeAddress} initialAsLink /></PayV2Context.Provider>);
    const message = state === 'recharge' ? s.fundFirst : state === 'maturing' ? s.waitForBalance : s.receiveFirst;
    expect(screen.getByRole('status')).toHaveTextContent(message);
    expect(screen.queryByRole('group', { name: s.envelopeFace })).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: en.v2.schedule.button })).toBeNull();
    if (onTopUp) {
      fireEvent.click(screen.getByRole('button', { name: en.v2.app.tabTopUp }));
      expect(onTopUp).toHaveBeenCalledOnce();
      expect(signer!.sendDeposit).not.toHaveBeenCalled();
    } else expect(screen.queryByRole('button', { name: en.v2.app.tabTopUp })).toBeNull();
    expect(w.deposit).not.toHaveBeenCalled();
    expect(w.planPayment).not.toHaveBeenCalled();
    const funded = envelopeWallet();
    view.rerender(<PayV2Context.Provider value={{ ...context, wallet: funded }}><FreeAmountSend onTopUp={onTopUp} initialTo={envelopeAddress} initialAsLink /></PayV2Context.Provider>);
    expect(screen.getByLabelText(s.envelopeRecipient)).toHaveValue(envelopeAddress);
  });

  it.each(['direct', 'claim', 'withdrawal'] as const)('requires ready private credit for %s even with Phantom connected', async kind => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const w = envelopeWallet();
    setPrivateCredit(w, 125_000_000n);
    w.planPaymentTopUp = vi.fn();
    const signer = { address: ADDRESS, sendDeposit: vi.fn(), lamports: vi.fn() };
    render(<PayV2Context.Provider value={{ wallet: w, depositSigner: signer }}><FreeAmountSend /></PayV2Context.Provider>);
    if (kind === 'withdrawal') {
      fireEvent.click(screen.getByRole('button', { name: s.envelopeWithdraw }));
      fireEvent.change(amountField(), { target: { value: '1' } });
      fireEvent.change(toField(), { target: { value: ADDRESS } });
    } else {
      const recipient = kind === 'claim' ? envelopeAddress : encodeStatic({ d: 1, o: new Uint8Array(32).fill(2), pk: ml_kem768_x25519.keygen().publicKey });
      expect(screen.queryByRole('radio')).toBeNull();
      fireEvent.change(screen.getByLabelText(s.envelopeRecipient), { target: { value: recipient } });
    }
    if (kind === 'withdrawal') expect(screen.getByRole('alert')).toHaveTextContent(s.privateCreditNeeded.replace('{needed}', '1.00065').replace('{ready}', '0.125'));
    else {
      expect(envelopeGroup()).toBeDisabled();
      expect(screen.getByText(s.noEnvelope)).toBeVisible();
    }
    expect(screen.queryByRole('button', { name: en.v2.schedule.button })).toBeNull();
    expect(sendButton()).toBeDisabled();
    expect(w.planPaymentTopUp).not.toHaveBeenCalled();
    expect(w.planPayment).not.toHaveBeenCalled();
    expect(w.prepare).not.toHaveBeenCalled();
    expect(w.deposit).not.toHaveBeenCalled();
    expect(signer.lamports).not.toHaveBeenCalled();
    expect(signer.sendDeposit).not.toHaveBeenCalled();
  });

  it('waits for private credit to mature without scheduling, then lets the user send the existing draft', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const w = envelopeWallet();
    setPrivateCredit(w, 125_000_000n, 1_000_000_000n);
    const signer = { address: ADDRESS, sendDeposit: vi.fn() };
    render(<PayV2Context.Provider value={{ wallet: w, depositSigner: signer }}><FreeAmountSend /></PayV2Context.Provider>);
    expect(screen.queryByRole('radio')).toBeNull();
    fireEvent.change(screen.getByLabelText(s.envelopeRecipient), { target: { value: envelopeAddress } });
    expect(screen.getByText(s.waitForBalance)).toBeVisible();
    expect(screen.queryByRole('button', { name: en.v2.schedule.button })).toBeNull();
    expect(w.planPayment).not.toHaveBeenCalled();
    setPrivateCredit(w, 1_125_000_000n);
    act(() => { for (const [listener] of vi.mocked(w.on).mock.calls) listener({ kind: 'noteReady' }); });
    expect(w.prepare).not.toHaveBeenCalled();
    fireEvent.click(envelopeRadio(1));
    await waitFor(() => expect(sendButton()).toBeEnabled());
    expect(w.prepare).toHaveBeenCalledOnce();
    expect(w.send).not.toHaveBeenCalled();
    expect(signer.sendDeposit).not.toHaveBeenCalled();
  });

  it('pays the face value to a Styx address and shares a generic inbox link', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const w = envelopeWallet();
    const address = encodeStatic({ d: 1, o: new Uint8Array(32).fill(2), pk: ml_kem768_x25519.keygen().publicKey });
    renderSend(w);
    fireEvent.click(envelopeRadio(3, 3));
    fireEvent.change(screen.getByLabelText(s.envelopeRecipient), { target: { value: 'https://example.test/pay#address=' + address } });
    await waitFor(() => expect(w.prepare).toHaveBeenCalled());
    expect(w.planPayment).toHaveBeenCalledWith({ to: { kind: 'static', text: address }, amountLamports: 3_000_000_000n, source: 'v2-balance', envelopeNoteId: 'local-note-2' });
    const sendButton = screen.getByRole('button', { name: s.button });
    await waitFor(() => expect(sendButton).toBeEnabled());
    fireEvent.click(sendButton);
    expect(await screen.findByText(s.directReceived)).toBeVisible();
    expect(screen.getByText(window.location.origin + '/app#received')).toBeVisible();
    expect(screen.queryByTestId('v2-claim-link')).toBeNull();
  });

  it('pins the selected duplicate through refresh and clears it when only the other note remains', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const w = envelopeWallet();
    const balance = w.balance();
    let inventory = [...balance.v2.envelopes!];
    w.balance = () => ({ ...balance, v2: { ...balance.v2, envelopes: inventory } });
    renderSend(w);
    fireEvent.click(envelopeRadio(2));
    fireEvent.change(screen.getByLabelText(s.envelopeRecipient), { target: { value: envelopeAddress } });
    await waitFor(() => expect(sendButton()).toBeEnabled());
    expect(w.planPayment).toHaveBeenLastCalledWith(expect.objectContaining({ envelopeNoteId: 'local-note-1' }));
    const refresh = () => act(() => { for (const [listener] of vi.mocked(w.on).mock.calls) listener({ kind: 'noteReady' }); });
    inventory = [inventory[1], inventory[0]];
    refresh();
    expect(envelopeRadio(2)).toBeChecked();
    expect(w.planPayment).toHaveBeenCalledTimes(1);
    inventory = inventory.slice(1);
    refresh();
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(sendButton()).toBeDisabled();
    expect(w.cancel).toHaveBeenCalled();
    expect(w.planPayment).toHaveBeenCalledTimes(1);
    expect(w.send).not.toHaveBeenCalled();
  });

  it('lets the keyboard choose either duplicate without starting a payment', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const w = envelopeWallet();
    renderSend(w);
    const user = userEvent.setup();
    await user.tab();
    expect(envelopeRadio(1)).toHaveFocus();
    await user.keyboard(' ');
    expect(envelopeRadio(1)).toBeChecked();
    await user.keyboard('{ArrowRight}');
    expect(envelopeRadio(2)).toBeChecked();
    expect(envelopeRadio(2)).toHaveFocus();
    await user.tab();
    expect(screen.getByLabelText(s.envelopeRecipient)).toHaveFocus();
    expect(w.planPayment).not.toHaveBeenCalled();
  });

  it('filters a large inventory by exact face and clears a choice hidden by the filter', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const w = envelopeWallet();
    const balance = w.balance();
    const notes = Array.from({ length: 24 }, (_, i) => ({ id: 'sensitive-note-' + i, faceSol: i < 12 ? 1 : 10, feeReserve: 650_000n }));
    w.balance = () => ({ ...balance, v2: { ...balance.v2, envelopes: notes } });
    renderSend(w);
    const user = userEvent.setup();
    const filter = screen.getByRole('textbox', { name: s.envelopeFilter });
    await user.type(filter, '1');
    expect(screen.getAllByRole('radio')).toHaveLength(12);
    await user.click(envelopeRadio(2));
    await user.type(filter, '0');
    expect(screen.getAllByRole('radio')).toHaveLength(12);
    expect(envelopeRadio(13, 10)).toBeVisible();
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    await user.type(filter, '0');
    expect(screen.getByRole('status')).toHaveTextContent(s.envelopeFilterEmpty);
    await user.keyboard('{Escape}');
    expect(screen.getAllByRole('radio')).toHaveLength(24);
    await user.type(filter, '1');
    await user.click(screen.getByRole('button', { name: s.envelopeFilterClear }));
    expect(filter).toHaveFocus();
    expect(screen.getAllByRole('radio')).toHaveLength(24);
    expect(document.body.innerHTML).not.toContain('sensitive-note-');
    expect(w.planPayment).not.toHaveBeenCalled();
  });

  it('retains the face of a received note and rechecks its separate fee when private credit arrives', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const w = envelopeWallet();
    setPrivateCredit(w, 1_000_000_000n);
    vi.mocked(w.planPayment).mockImplementationOnce(() => { throw Object.assign(new Error(), { code: 'envelope-fee' }); });
    renderSend(w);
    const address = encodeStatic({ d: 1, o: new Uint8Array(32).fill(2), pk: ml_kem768_x25519.keygen().publicKey });
    fireEvent.click(envelopeRadio(1));
    fireEvent.change(screen.getByLabelText(s.envelopeRecipient), { target: { value: address } });
    expect(screen.getByText(s.envelopeReserves.replace('{prepaid}', '0').replace('{separate}', '0.00065'))).toBeVisible();
    expect(screen.getByText(s.planError.replace('{reason}', s.separateFeesNeeded))).toBeVisible();
    expect(w.prepare).not.toHaveBeenCalled();
    setPrivateCredit(w, 1_010_000_000n);
    act(() => { for (const [listener] of vi.mocked(w.on).mock.calls) listener({ kind: 'noteReady' }); });
    await waitFor(() => expect(sendButton()).toBeEnabled());
    expect(w.planPayment).toHaveBeenLastCalledWith(expect.objectContaining({ envelopeNoteId: 'received-note', amountLamports: 1_000_000_000n }));
  });
  it('lists each available note individually and sends the selected 100 SOL envelope through the link route', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const w = envelopeWallet();
    const gross = 100_000_650_000n;
    const native = nativeClaim(gross);
    w.send = vi.fn(async () => ({ planId: 'pay:1', slot: 123n, attempts: 1, claimLink: native }));
    w.shortLink = vi.fn(async () => null);
    w.saveEnvelopeShare = vi.fn(async () => {});
    renderSend(w);
    expect(screen.getAllByRole('radio').map(o => o.getAttribute('aria-label'))).toEqual([
      'Envelope 1 · 1 SOL', 'Envelope 2 · 1 SOL', 'Envelope 3 · 3 SOL', 'Envelope 4 · 100 SOL',
    ]);
    expect(document.body.innerHTML).not.toContain('local-note-');
    expect(screen.queryByLabelText(s.amountLabel)).toBeNull();
    expect(w.planPayment).not.toHaveBeenCalled();
    fireEvent.click(envelopeRadio(4, 100));
    const recipient = screen.getByLabelText(s.envelopeRecipient);
    fireEvent.change(recipient, { target: { value: ADDRESS } });
    expect(w.planPayment).not.toHaveBeenCalled();
    expect(w.prepare).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(s.envelopeAddressInvalid);
    fireEvent.change(recipient, { target: { value: envelopeAddress } });
    expect(w.planPayment).toHaveBeenCalledWith({ to: { kind: 'claim' }, amountLamports: gross, source: 'v2-balance', envelopeNoteId: 'local-note-3' });
    expect(screen.getByText(s.envelopeNet.replace('{face}', '100').replace('{gross}', '100.00065').replace('{fee}', '0.00065'))).toBeVisible();
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await act(async () => fireEvent.click(sendButton()));
    expect(w.send).toHaveBeenCalledWith(expect.objectContaining({ plan: expect.objectContaining({ amount: gross, to: { kind: 'claim' } }) }), { mode: 'immediate' });
    const url = (await screen.findByTestId('v2-claim-url')).textContent!;
    const sealed = url.split('#')[1];
    expect(openRecipientClaim(sealed, recipientSeed)).toBe(native);
    expect(document.body.innerHTML).not.toContain(native);
    expect(screen.queryByTestId('v2-claim-raw')).toBeNull();
    expect(w.shortLink).not.toHaveBeenCalled();
    expect(w.saveEnvelopeShare).toHaveBeenCalledWith(native, sealed);
    expect(screen.getByTestId('qr-code')).toHaveAttribute('data-value', url);
    const copy = vi.fn(async () => {});
    const share = vi.fn(async () => {});
    vi.stubGlobal('navigator', Object.create(navigator, { share: { value: share }, clipboard: { value: { writeText: copy } } }));
    try {
      await act(async () => fireEvent.click(screen.getByRole('button', { name: en.v2.app.copy })));
      await act(async () => fireEvent.click(screen.getByRole('button', { name: s.share })));
      expect(copy).toHaveBeenCalledWith(url);
      expect(share).toHaveBeenCalledWith({ text: expect.stringContaining(url) });
    } finally { vi.unstubAllGlobals(); }
  });

  it('keeps a private payment on hold and restores a free address draft when leaving link mode', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const w = envelopeWallet({ ...SEND, verdict: 'hold', waitSeconds: 60 });
    renderSend(w);
    fireEvent.click(screen.getByRole('button', { name: s.envelopeWithdraw }));
    fireEvent.change(amountField(), { target: { value: '0.4' } });
    fireEvent.click(screen.getByRole('button', { name: s.envelopeInstead }));
    fireEvent.click(envelopeRadio(1));
    fireEvent.change(screen.getByLabelText(s.envelopeRecipient), { target: { value: envelopeAddress } });
    await screen.findByTestId('v2-guard-hold');
    expect(sendButton()).toBeDisabled();
    expect(w.prepare).not.toHaveBeenCalled();
    expect(w.send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: s.envelopeWithdraw }));
    expect(amountField()).toHaveValue('0.4');
    expect(screen.queryByRole('group', { name: s.envelopeFace })).toBeNull();
    w.planPayment = vi.fn(w.planPayment);
    const privateAddress = encodeStatic({ d: 1, o: new Uint8Array(32).fill(2), pk: ml_kem768_x25519.keygen().publicKey });
    fireEvent.change(toField(), { target: { value: privateAddress } });
    expect(screen.getByRole('alert')).toHaveTextContent(s.envelopeWithdrawalAddress);
    expect(w.planPayment).not.toHaveBeenCalled();
    fireEvent.change(toField(), { target: { value: REQ_OPEN } });
    expect(screen.getByRole('alert')).toHaveTextContent(s.envelopeWithdrawalAddress);
    expect(w.planPayment).not.toHaveBeenCalled();
    fireEvent.change(toField(), { target: { value: ADDRESS } });
    expect(w.planPayment).toHaveBeenCalledWith({ to: { kind: 'address', address: ADDRESS }, amountLamports: 400_000_000n, source: 'v2-balance' });
  });

  it('does not plan or prove when the pool profile is absent, mismatched or enabled without a local opt-in', () => {
    const locked = fakeWallet();
    locked.poolParams = () => { throw new Error('unavailable'); };
    for (const [flag, w] of [['1', locked], ['1', fakeWallet()], ['0', envelopeWallet()]] as const) {
      vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', flag);
      const view = renderSend(w);
      expect(envelopeGroup()).toBeDisabled();
      expect(screen.queryByLabelText(s.amountLabel)).toBeNull();
      expect(screen.getByRole('alert')).toHaveTextContent(s.envelopeUnavailable);
      for (const note of screen.queryAllByRole('radio')) expect(note).toBeDisabled();
      expect(sendButton()).toBeDisabled();
      expect(w.planPayment).not.toHaveBeenCalled();
      expect(w.prepare).not.toHaveBeenCalled();
      view.unmount();
    }
  });

  it('keeps every saved envelope paused, including one with valid delivery details', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const gross = 2_000_650_000n;
    const native = nativeClaim(gross);
    for (const envelope of [undefined, { recipient: envelopeAddress, faceSol: 1 }, { recipient: envelopeAddress, faceSol: 2 }]) {
      const w = envelopeWallet();
      w.scheduleStore = { load: vi.fn(async () => ({ to: { kind: 'claim' as const }, amountLamports: String(gross), envelope })), save: vi.fn(async () => {}), clear: vi.fn(async () => {}) };
      w.send = vi.fn(async () => ({ planId: 'scheduled', slot: 23n, attempts: 1, claimLink: native }));
      w.shortLink = vi.fn();
      const signer = { address: ADDRESS, sendDeposit: vi.fn() };
      const view = render(<PayV2Context.Provider value={{ wallet: w, depositSigner: signer }}><FreeAmountSend /></PayV2Context.Provider>);
      await screen.findByText(s.envelopeSchedule);
      expect(w.planPayment).not.toHaveBeenCalled();
      expect(w.prepare).not.toHaveBeenCalled();
      expect(w.send).not.toHaveBeenCalled();
      expect(w.shortLink).not.toHaveBeenCalled();
      expect(w.scheduleStore.save).not.toHaveBeenCalled();
      expect(w.deposit).not.toHaveBeenCalled();
      expect(signer.sendDeposit).not.toHaveBeenCalled();
      expect(document.body.innerHTML).not.toContain(native);
      view.unmount();
    }
  });

  it('lets the sender submit an available private envelope after a low-traffic notice', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const w = envelopeWallet({ ...SEND, crowd: 1, notice: true, reasons: [{ code: 'crowd', blocking: false, detail: '' }] });
    renderSend(w);
    fireEvent.click(envelopeRadio(1));
    const recipient = encodeStatic({ d: 1, o: new Uint8Array(32).fill(2), pk: ml_kem768_x25519.keygen().publicKey });
    fireEvent.change(screen.getByLabelText(s.envelopeRecipient), { target: { value: recipient } });
    expect(await screen.findByText(s.envelopeLowTraffic)).toBeVisible();
    expect(screen.queryByTestId('v2-guard-hold')).toBeNull();
    await waitFor(() => expect(sendButton()).toBeEnabled());
    expect(w.send).not.toHaveBeenCalled();
    fireEvent.click(sendButton());
    await waitFor(() => expect(w.send).toHaveBeenCalledOnce());
  });

  it.each(['private', 'withdrawal'] as const)('requires a current decision and a separate send click for a strict %s', async kind => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const guard: GuardVerdict = { ...SEND, verdict: 'discreet', waitSeconds: 150, reasons: [] };
    const w = envelopeWallet(guard);
    w.withdraw = vi.fn();
    w.resync = vi.fn();
    renderSend(w);
    if (kind === 'withdrawal') {
      fireEvent.click(screen.getByRole('button', { name: s.envelopeWithdraw }));
      fireEvent.change(amountField(), { target: { value: '0.4' } });
      fireEvent.change(toField(), { target: { value: ADDRESS } });
    } else {
      fireEvent.click(envelopeRadio(1));
      fireEvent.change(screen.getByLabelText(s.envelopeRecipient), { target: { value: envelopeAddress } });
    }
    expect(await screen.findByText(en.v2.guardReasons.projected)).toBeVisible();
    if (kind === 'withdrawal') expect(screen.getByText(s.strictAvailability)).toBeVisible();
    else expect(screen.queryByText(s.strictAvailability)).toBeNull();
    expect(sendButton()).toBeDisabled();
    expect(screen.queryByTestId('v2-own-withdraw')).toBeNull();
    expect(screen.queryByTestId('v2-own-cap')).toBeNull();
    expect(screen.queryByText(s.discreetLine)).toBeNull();
    expect(screen.queryByText(s.discreetToggle)).toBeNull();
    expect(w.prepare).not.toHaveBeenCalled();
    guard.verdict = 'hold';
    guard.reasons = [{ code: 'timing', blocking: true, detail: '' }, { code: 'crowd', blocking: true, detail: '' }];
    fireEvent.click(screen.getByRole('button', { name: s.strictRecheck }));
    expect(await screen.findByText(en.v2.guardReasons.timing)).toBeVisible();
    expect(screen.getByText(en.v2.guardReasons.crowd)).toBeVisible();
    expect(w.prepare).not.toHaveBeenCalled();
    guard.verdict = 'send';
    guard.reasons = [];
    fireEvent.click(screen.getByRole('button', { name: s.strictRecheck }));
    await waitFor(() => expect(sendButton()).toBeEnabled());
    expect(w.prepare).toHaveBeenCalledOnce();
    expect(w.send).not.toHaveBeenCalled();
    expect(w.withdraw).not.toHaveBeenCalled();
  });

  it('offers no self-link, exact-amount or split-withdrawal override in the envelope profile', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const w = envelopeWallet();
    const plan = w.planPayment;
    w.planPayment = o => ({ ...plan(o), selfLink: { kind: 'funder', address: ADDRESS }, exactExit: 'equals-received',
      dilution: { pieces: [10n], total: 10n, topUp: 0n, kept: 0n, noOtherBalance: true } });
    w.withdraw = vi.fn();
    w.exitDiluted = vi.fn();
    renderSend(w);
    fireEvent.click(screen.getByRole('button', { name: s.envelopeWithdraw }));
    fireEvent.change(amountField(), { target: { value: '0.4' } });
    fireEvent.change(toField(), { target: { value: ADDRESS } });
    expect(await screen.findByText(en.v2.guardReasons.linkedAddress)).toBeVisible();
    expect(screen.getByText(en.v2.guardReasons.distinctAmount)).toBeVisible();
    expect(screen.queryByText(en.v2.links.exactForce)).toBeNull();
    expect(screen.queryByText(en.v2.links.selfConfirm)).toBeNull();
    expect(screen.queryByText(en.v2.links.exactParts)).toBeNull();
    expect(sendButton()).toBeDisabled();
    expect(w.prepare).not.toHaveBeenCalled();
    expect(w.withdraw).not.toHaveBeenCalled();
  });

  it('shows the fresh blocking reason if the guard refuses at the send click', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const w = envelopeWallet();
    w.send = vi.fn().mockRejectedValue(Object.assign(new Error('private diagnostic'), { name: 'GuardHoldError',
      verdict: { ...SEND, verdict: 'hold', reasons: [{ code: 'payee-edge', blocking: true, detail: 'private diagnostic' }] } }));
    renderSend(w);
    fireEvent.click(envelopeRadio(1));
    fireEvent.change(screen.getByLabelText(s.envelopeRecipient), { target: { value: envelopeAddress } });
    await waitFor(() => expect(sendButton()).toBeEnabled());
    fireEvent.click(sendButton());
    expect(await screen.findByText(en.v2.guardReasons.linkedAddress)).toBeVisible();
    expect(sendButton()).toBeDisabled();
    expect(screen.queryByText('private diagnostic')).toBeNull();
    expect(w.send).toHaveBeenCalledOnce();
  });

  it('does not share a malformed claim returned after confirmation', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const w = envelopeWallet();
    const invalid = 'styx-claim:sensitive-test';
    w.send = vi.fn(async () => ({ planId: 'pay:1', slot: 32n, attempts: 1, claimLink: invalid }));
    w.shortLink = vi.fn();
    renderSend(w);
    fireEvent.click(envelopeRadio(1));
    fireEvent.change(screen.getByLabelText(s.envelopeRecipient), { target: { value: envelopeAddress } });
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await act(async () => fireEvent.click(sendButton()));
    expect(await screen.findByRole('alert')).toHaveTextContent(s.envelopeDeliveryFailed);
    expect(screen.queryByTestId('v2-claim-qr')).toBeNull();
    expect(screen.queryByRole('button', { name: s.share })).toBeNull();
    expect(document.body.innerHTML).not.toContain(invalid);
    expect(w.shortLink).not.toHaveBeenCalled();
  });

  it('only copies a previously sealed link from history and keeps the refund available', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const w = envelopeWallet();
    const native = nativeClaim(1_000_650_000n);
    const sealed = sealRecipientClaim(native, envelopeAddress);
    w.claimRefunds = () => [{ id: 'refund-1', lamports: 1_000_650_000n, tExp: 40n, link: native, claimed: false }];
    w.refundClaim = vi.fn();
    w.shortLink = vi.fn();
    const copy = vi.fn(async () => {});
    vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: { writeText: copy } } }));
    try {
      for (const returned of [null, native, sealed]) {
        w.loadEnvelopeShare = vi.fn(async () => returned);
        const view = render(<PayV2Context.Provider value={{ wallet: w, depositSigner: null }}><UnclaimedLinks slot={50n} neverLocked /></PayV2Context.Provider>);
        await act(async () => {});
        if (returned === sealed) {
          await act(async () => fireEvent.click(screen.getByRole('button', { name: en.v2.takeBack.copy })));
          expect(copy).toHaveBeenCalledWith(window.location.origin + '/claim#' + sealed);
        } else expect(screen.queryByRole('button', { name: en.v2.takeBack.copy })).toBeNull();
        expect(screen.getByRole('button', { name: en.v2.takeBack.button })).toBeEnabled();
        expect(w.shortLink).not.toHaveBeenCalled();
        expect(document.body.innerHTML).not.toContain(native);
        view.unmount();
      }
    } finally { vi.unstubAllGlobals(); }
  });
});

describe('the free amount send', () => {
  it('a wallet view replaced while a send runs never cancels the payment the send holds (sdkv2-2026-10-17)', async () => {
    const wallet = fakeWallet();
    let finish: (v: unknown) => void = () => {};
    wallet.send = vi.fn(() => new Promise((r) => { finish = r; })) as never;
    const view = (w: StyxWalletView) => (
      <PayV2Context.Provider value={{ wallet: w, depositSigner: null }}>
        <FreeAmountSend />
      </PayV2Context.Provider>
    );
    const r = render(view(wallet));
    fireEvent.change(amountField(), { target: { value: '0.5' } });
    fireEvent.change(toField(), { target: { value: ADDRESS } });
    await waitFor(() => expect(sendButton()).not.toBeDisabled());
    fireEvent.click(sendButton());
    await waitFor(() => expect(wallet.send).toHaveBeenCalledTimes(1));
    // PayV2Live hands the screens a new view object on a walletReady event, a read-route change or a stale-link hint
    r.rerender(view({ ...wallet }));
    await act(async () => {});
    expect(wallet.cancel).not.toHaveBeenCalled();
    await act(async () => finish({ planId: 'pay:1', attempts: 1, slot: 123n }));
    expect(wallet.cancel).not.toHaveBeenCalled();
  });

  it('refuses above 10 SOL and above the private balance with an inline line, before any plan or proof', () => {
    const w = fakeWallet();
    renderSend(w);
    fireEvent.change(toField(), { target: { value: REQUEST } });
    fireEvent.change(amountField(), { target: { value: '12' } });
    expect(screen.getByRole('alert').textContent).toBe(s.overCap);
    fireEvent.change(amountField(), { target: { value: '3' } });
    expect(screen.getByRole('alert').textContent).toBe(s.overBalance);
    expect(w.planPayment).not.toHaveBeenCalled();
    expect(w.prepare).not.toHaveBeenCalled();
    expect(sendButton()).toBeDisabled();
  });

  it('starts the proof once amount and address are valid, so the click only submits; exactly 1 SOL goes the same way', async () => {
    const w = fakeWallet();
    renderSend(w);
    fireEvent.change(amountField(), { target: { value: '1' } });
    expect(w.planPayment).not.toHaveBeenCalled();
    fireEvent.change(toField(), { target: { value: REQ_OPEN } });
    await waitFor(() => expect(w.prepare).toHaveBeenCalledTimes(1));
    expect(w.planPayment).toHaveBeenCalledWith({ to: { kind: 'request', text: REQ_OPEN }, amountLamports: 1_000_000_000n, source: 'auto' });
    await waitFor(() => expect(sendButton()).toBeEnabled());
    expect(w.send).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(sendButton()));
    expect(w.order).toEqual(['plan', 'prepare', 'send']);
    expect(w.send).toHaveBeenCalledWith(expect.objectContaining({ proofStartedAt: 1 }), { mode: 'immediate' });
    await screen.findByText(s.sentBody.replace('{slot}', '123'));
  });

  it('names the route the payment takes: plain, private, or Tor (founder 2026-10-04 point 27), and where the reads go (point 86)', () => {
    // a shorter page (founder 2026-10-07): the short line shows, the full line is folded under it (Tor is short already)
    for (const [route, line, short] of [
      [{ oblivious: false, reads: 'site' }, s.routePlain, s.routeShortPlain],
      [{ oblivious: true, notice: 'Private route (OHTTP)', reads: 'ohttp' }, s.routePrivate, s.routeShortPrivate],
      // the reads fell back to the site's plain proxy (no OHTTP read route at the worker): the line says the site sees them
      [{ oblivious: true, notice: 'Private route (OHTTP)', reads: 'site' }, s.routePrivateSiteReads, s.routeShortPrivate],
      // a route that does not say where the reads go gets the line of the plain proxy, never the sealed one
      [{ oblivious: true, notice: 'Private route (OHTTP)' }, s.routePrivateSiteReads, s.routeShortPrivate],
      [{ oblivious: true, notice: 'Through Tor: our relayer and the RPC do not see your IP.' }, s.routeTor, null],
    ] as const) {
      const w = { ...fakeWallet(), route: () => route } as StyxWalletView;
      const { unmount } = renderSend(w);
      const el = screen.getByTestId('v2-route');
      if (short) {
        expect(el.querySelector('summary')!.textContent).toBe(short);
        expect(el.textContent).toBe(short + line);
      } else expect(el.textContent).toBe(line);
      unmount();
    }
  });

  it('pays a public address on the 0.0001 SOL grid only', async () => {
    const w = fakeWallet();
    renderSend(w);
    fireEvent.change(toField(), { target: { value: ADDRESS } });
    fireEvent.change(amountField(), { target: { value: '0.12345' } });
    expect(screen.getByRole('alert').textContent).toBe(s.grid);
    expect(w.planPayment).not.toHaveBeenCalled();
    fireEvent.change(amountField(), { target: { value: '0.1234' } });
    await waitFor(() => expect(w.planPayment).toHaveBeenCalledWith({ to: { kind: 'address', address: ADDRESS }, amountLamports: 123_400_000n, source: 'auto' }));
  });

  it('point 82: a payment inside the pool leaves at once; a small crowd is one short notice, never a wait', async () => {
    // the core decides (pool-core point 82): a send with a small crowd is 'send' with the notice
    const w = fakeWallet({}, { verdict: 'send', notice: true, crowd: 3, threshold: 20, reasons: [], waitSeconds: 0, youngNote: false });
    renderSend(w);
    fireEvent.change(amountField(), { target: { value: '0.5' } });
    fireEvent.change(toField(), { target: { value: REQ_OPEN } });
    const notice = await screen.findByTestId('v2-guard-notice');
    expect(notice.textContent).toBe(s.smallCrowd.replace('{entered}', s.enteredMany.replace('{n}', '3')));
    expect(screen.queryByTestId('v2-guard-hold')).toBeNull();
    expect(notice.textContent).not.toContain('10 min');
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await act(async () => fireEvent.click(sendButton()));
    expect(w.send).toHaveBeenCalledWith(expect.anything(), { mode: 'immediate' });
  });

  it('point 82 note: a payment to someone else\'s Solana address leaves at once too, with the same notice', async () => {
    const w = fakeWallet({}, { verdict: 'send', notice: true, crowd: 3, threshold: 20, reasons: [], waitSeconds: 0, youngNote: false });
    renderSend(w);
    fireEvent.change(amountField(), { target: { value: '0.5' } });
    fireEvent.change(toField(), { target: { value: ADDRESS } });
    expect(await screen.findByTestId('v2-guard-notice')).toBeInTheDocument();
    expect(screen.queryByTestId('v2-guard-hold')).toBeNull();
    await waitFor(() => expect(sendButton()).toBeEnabled());
  });

  it('the user\'s OWN withdrawal (to the connected wallet) keeps its guard: on hold it shows crowd, threshold and wait, and starts no proof', async () => {
    const w = fakeWallet({}, { verdict: 'hold', crowd: 3, threshold: 20, reasons: [], waitSeconds: 600, youngNote: false });
    render(
      <PayV2Context.Provider value={{ wallet: w, depositSigner: { address: ADDRESS, sendDeposit: vi.fn() } }}>
        <FreeAmountSend />
      </PayV2Context.Provider>,
    );
    fireEvent.change(amountField(), { target: { value: '0.5' } });
    fireEvent.change(toField(), { target: { value: ADDRESS } });
    const hold = await screen.findByTestId('v2-guard-hold');
    expect(hold.textContent).toContain('3');
    expect(hold.textContent).toContain('20');
    expect(hold.textContent).toContain('10 min');
    expect(sendButton()).toBeDisabled();
    fireEvent.click(sendButton());
    expect(w.prepare).not.toHaveBeenCalled();
    expect(w.send).not.toHaveBeenCalled();
  });

  it('never submits an own withdrawal whose verdict turned to hold after its proof started', async () => {
    const w = fakeWallet({}, { ...SEND });
    render(
      <PayV2Context.Provider value={{ wallet: w, depositSigner: { address: ADDRESS, sendDeposit: vi.fn() } }}>
        <FreeAmountSend />
      </PayV2Context.Provider>,
    );
    fireEvent.change(amountField(), { target: { value: '0.5' } });
    fireEvent.change(toField(), { target: { value: ADDRESS } });
    await waitFor(() => expect(sendButton()).toBeEnabled());
    (vi.mocked(w.planPayment).mock.results[0].value as PaymentPlan).guard.verdict = 'hold';
    fireEvent.click(screen.getByLabelText(s.discreetToggle));
    expect(sendButton()).toBeDisabled();
    await act(async () => fireEvent.click(sendButton()));
    expect(w.send).not.toHaveBeenCalled();
  });

  it('a discreet verdict sends only in discreet mode, with its line on screen', async () => {
    const w = fakeWallet({}, { ...SEND, verdict: 'discreet', crowd: 12 });
    renderSend(w);
    fireEvent.change(amountField(), { target: { value: '0.5' } });
    fireEvent.change(toField(), { target: { value: REQ_OPEN } });
    await waitFor(() => expect(sendButton()).toBeEnabled());
    expect(sendButton().textContent).toBe(s.buttonDiscreet);
    expect(screen.getByText(s.discreetLine)).toBeInTheDocument();
    await act(async () => fireEvent.click(sendButton()));
    expect(w.send).toHaveBeenCalledWith(expect.anything(), { mode: 'discreet' });
  });

  it('shows the young-note crowd, the abandoned change and the residual of an older note before the proof, and never the words v1 or v2', async () => {
    const w = fakeWallet(
      { abandonLamports: 1_000_000n, route: { route: 'v2', migration: { v1NoteId: 'a', residual: 'Moving this v1 note' } } },
      { ...SEND, youngNote: true, crowd: 7 },
    );
    const { container } = renderSend(w);
    fireEvent.change(amountField(), { target: { value: '0.5' } });
    fireEvent.change(toField(), { target: { value: REQ_OPEN } });
    await waitFor(() => expect(w.prepare).toHaveBeenCalled());
    expect(screen.getByTestId('v2-young').textContent).toContain('7');
    expect(screen.getByTestId('v2-abandon').textContent).toContain('0.001');
    expect(screen.getByTestId('v2-migration').textContent).toBe(s.migration);
    expect(container.textContent).not.toMatch(/\bv[12]\b/i);
  });

  it('cancels the proof on the device when the amount changes after it started', async () => {
    const w = fakeWallet();
    renderSend(w);
    fireEvent.change(amountField(), { target: { value: '0.5' } });
    fireEvent.change(toField(), { target: { value: REQ_OPEN } });
    await waitFor(() => expect(w.prepare).toHaveBeenCalledTimes(1));
    fireEvent.change(amountField(), { target: { value: '0.6' } });
    await waitFor(() => expect(w.cancel).toHaveBeenCalled());
    await waitFor(() => expect(w.prepare).toHaveBeenCalledTimes(2));
  });

  it('never proves or sends a plan the core did not route through the pool with the amount hidden', async () => {
    for (const route of ['v1', 'refused'] as const) {
      const w = fakeWallet({ route: { route } });
      const { unmount } = renderSend(w);
      fireEvent.change(amountField(), { target: { value: '1' } });
      fireEvent.change(toField(), { target: { value: REQ_OPEN } });
      await waitFor(() => expect(w.planPayment).toHaveBeenCalled());
      expect(screen.getByText(s.refused)).toBeInTheDocument();
      fireEvent.click(sendButton());
      expect(sendButton()).toBeDisabled();
      expect(w.prepare).not.toHaveBeenCalled();
      expect(w.send).not.toHaveBeenCalled();
      unmount();
    }
  });

  it('holds to the amount a request names', () => {
    const raw = Uint8Array.from({ length: 233 }, (_, i) => (i === 0 ? 1 : 7));
    raw.fill(0, 217, 225);
    new DataView(raw.buffer).setBigUint64(217, 500_000_000n, true);
    const asking = Buffer.from(raw).toString('base64url');
    const w = fakeWallet();
    renderSend(w);
    fireEvent.change(toField(), { target: { value: asking } });
    fireEvent.change(amountField(), { target: { value: '0.4' } });
    expect(screen.getByRole('alert').textContent).toBe(s.requestMismatch.replace('{amount}', '0.5'));
    expect(w.planPayment).not.toHaveBeenCalled();
    expect(sendButton()).toBeDisabled();
  });

  it('m09: notes still maturing are not spendable: above ready plus older notes is refused inline, before any plan or proof', () => {
    const w = fakeWallet();
    vi.mocked(w.balance).mockReturnValue({
      totalLamports: 3_500_000_000n,
      v1: { notes: [{ id: 'a', lamports: 1_000_000_000n }], lamports: 1_000_000_000n },
      v2: { ready: 500_000_000n, maturing: [{ id: 'm', v: 2_000_000_000n, secondsLeft: 120, crowd: 5 }], lamports: 2_500_000_000n },
      backup: { backedLamports: 0n, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false },
    });
    renderSend(w);
    fireEvent.change(toField(), { target: { value: REQ_OPEN } });
    // ready 0.5 + older 1 = 1.5 SOL spendable; 2 SOL plus the fee is above it, below lamports + older notes (3.5).
    fireEvent.change(amountField(), { target: { value: '2' } });
    expect(screen.getByRole('alert').textContent).toBe(s.overBalance);
    expect(w.planPayment).not.toHaveBeenCalled();
    expect(w.prepare).not.toHaveBeenCalled();
    expect(sendButton()).toBeDisabled();
  });

  it('m10: an amount covered only by an older note plus ready funds is accepted, planned with source auto, residual shown', async () => {
    const w = fakeWallet({ route: { route: 'v2', migration: { v1NoteId: 'a', residual: 'Moving this v1 note' } } });
    vi.mocked(w.balance).mockReturnValue({
      totalLamports: 1_200_000_000n,
      v1: { notes: [{ id: 'a', lamports: 1_000_000_000n }], lamports: 1_000_000_000n },
      v2: { ready: 200_000_000n, maturing: [], lamports: 200_000_000n },
      backup: { backedLamports: 0n, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false },
    });
    renderSend(w);
    fireEvent.change(toField(), { target: { value: REQ_OPEN } });
    fireEvent.change(amountField(), { target: { value: '1.1' } });
    expect(screen.queryByRole('alert')).toBeNull();
    await waitFor(() => expect(w.prepare).toHaveBeenCalledTimes(1));
    expect(w.planPayment).toHaveBeenCalledWith({ to: { kind: 'request', text: REQ_OPEN }, amountLamports: 1_100_000_000n, source: 'auto' });
    expect(screen.getByTestId('v2-migration').textContent).toBe(s.migration);
  });

  it('m12: a payout to a public address may go down to V_exit; a request keeps V_min', async () => {
    const w = fakeWallet();
    renderSend(w);
    // V_exit 0.0016 < 0.002 < V_min 0.00225, on the 0.0001 grid.
    fireEvent.change(toField(), { target: { value: ADDRESS } });
    fireEvent.change(amountField(), { target: { value: '0.0015' } });
    expect(screen.getByRole('alert').textContent).toBe(s.belowMin.replace('{min}', formatSol(1_600_000n)));
    expect(w.planPayment).not.toHaveBeenCalled();
    fireEvent.change(amountField(), { target: { value: '0.002' } });
    expect(screen.queryByRole('alert')).toBeNull();
    await waitFor(() => expect(w.planPayment).toHaveBeenCalledWith({ to: { kind: 'address', address: ADDRESS }, amountLamports: 2_000_000n, source: 'auto' }));
    fireEvent.change(toField(), { target: { value: REQ_OPEN } });
    expect(screen.getByRole('alert').textContent).toBe(s.belowMin.replace('{min}', formatSol(2_250_000n)));
    expect(w.planPayment).toHaveBeenCalledTimes(1);
  });

  it('privacy-2026-11 fix 10: a payment link keeps the link minimum (V_min + F, 0.0029 SOL); a request keeps V_min', async () => {
    const w = fakeWallet();
    renderSend(w);
    fireEvent.click(screen.getByRole('button', { name: s.linkInstead }));
    fireEvent.change(amountField(), { target: { value: '0.0025' } });
    expect(screen.getByRole('alert').textContent).toBe(s.linkBelowMin.replace('{min}', '0.0029'));
    expect(w.planPayment).not.toHaveBeenCalled();
    fireEvent.change(amountField(), { target: { value: '0.0029' } });
    expect(screen.queryByRole('alert')).toBeNull();
    await waitFor(() => expect(w.planPayment).toHaveBeenCalledWith(expect.objectContaining({ to: { kind: 'claim' }, amountLamports: 2_900_000n })));
    // back to a recipient: a request of 0.0025 SOL is above V_min, no alert
    fireEvent.click(screen.getByRole('button', { name: s.linkBack }));
    fireEvent.change(toField(), { target: { value: REQ_OPEN } });
    fireEvent.change(amountField(), { target: { value: '0.0025' } });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(fr.v2.send.linkBelowMin).toContain('{min}');
  });

  it('m13: a proof that resolves after the amount changed is cancelled on the device', async () => {
    const w = fakeWallet();
    const lateCancel = vi.fn();
    let release: () => void = () => {};
    vi.mocked(w.prepare).mockImplementationOnce(
      (plan: PaymentPlan) => new Promise<PreparedPayment>((res) => { release = () => res({ plan, proofStartedAt: 1, cancel: lateCancel }); }),
    );
    renderSend(w);
    fireEvent.change(amountField(), { target: { value: '0.5' } });
    fireEvent.change(toField(), { target: { value: REQ_OPEN } });
    await waitFor(() => expect(w.prepare).toHaveBeenCalledTimes(1));
    fireEvent.change(amountField(), { target: { value: '0.6' } });
    await waitFor(() => expect(w.prepare).toHaveBeenCalledTimes(2));
    expect(lateCancel).not.toHaveBeenCalled();
    await act(async () => release());
    expect(lateCancel).toHaveBeenCalledTimes(1);
  });

  it('says plainly when the private balance is not connected, and offers no send', () => {
    renderSend(null);
    expect(screen.getByText(s.notConnected)).toBeInTheDocument();
    expect(sendButton()).toBeDisabled();
  });
});

describe('the scheduled send across a reload (founder point 22)', () => {
  it('a send saved before the reload resumes once the wallet is open: no new deposit, the guard decides, then it leaves and the saved entry is cleared', async () => {
    const w = fakeWallet();
    const saved = { to: { kind: 'request' as const, text: REQUEST }, amountLamports: '400000000' };
    const store = { load: vi.fn(async () => saved), save: vi.fn(async () => {}), clear: vi.fn(async () => {}) };
    const signer = { address: ADDRESS, sendDeposit: vi.fn(async () => 'sig') };
    render(
      <PayV2Context.Provider value={{ wallet: { ...w, scheduleStore: store }, depositSigner: signer }}>
        <FreeAmountSend />
      </PayV2Context.Provider>,
    );
    await waitFor(() => expect(w.send).toHaveBeenCalledTimes(1));
    expect(store.load).toHaveBeenCalledTimes(1);
    expect(signer.sendDeposit).not.toHaveBeenCalled();
    expect(w.planPayment).toHaveBeenCalledWith(expect.objectContaining({ amountLamports: 400_000_000n, to: saved.to }));
    await waitFor(() => expect(store.clear).toHaveBeenCalled());
  });

  it('nothing saved: nothing is planned or sent at mount', async () => {
    const w = fakeWallet();
    const store = { load: vi.fn(async () => null), save: vi.fn(async () => {}), clear: vi.fn(async () => {}) };
    render(
      <PayV2Context.Provider value={{ wallet: { ...w, scheduleStore: store }, depositSigner: { address: ADDRESS, sendDeposit: vi.fn() } }}>
        <FreeAmountSend />
      </PayV2Context.Provider>,
    );
    await waitFor(() => expect(store.load).toHaveBeenCalledTimes(1));
    expect(w.planPayment).not.toHaveBeenCalled();
    expect(w.send).not.toHaveBeenCalled();
  });
});

describe('SendForm and the switch', () => {
  const props = { adapter: { quoteFees: () => ({ networkFee: 0.000005, protocolFee: 0, minSend: 0.002, estTime: '~10s', approvals: 1 }) } as unknown as ChainStealthAdapter, asset: { symbol: 'SOL', chain: 'solana' } as unknown as Asset, meta: null, owner: null };

  it('opens the fixed-envelope amount picker from the ordinary Send form only in link mode', () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    render(<PayV2Context.Provider value={{ wallet: envelopeWallet(), depositSigner: null }}><SendForm {...props} /></PayV2Context.Provider>);
    expect(envelopeRadio(1)).toBeEnabled();
    expect(screen.queryByLabelText(s.amountLabel)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: s.envelopeWithdraw }));
    expect(amountField()).toBeVisible();
  });

  it('ON: the free amount field replaces the note picker', () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    render(<SendForm {...props} />);
    expect(screen.getByLabelText(s.amountLabel)).toBeInTheDocument();
    expect(screen.queryByText(en.pay.send.gate)).toBeNull();
  });

  it('OFF: today\'s classic send, no free amount field', () => {
    render(<SendForm {...props} />);
    expect(screen.queryByLabelText(s.amountLabel)).toBeNull();
    expect(screen.getByText(en.pay.send.gate)).toBeInTheDocument();
  });
});

describe('small UX batch', () => {
  it('To my wallet fills the receiving address with the connected wallet, and the plan is an own withdrawal', async () => {
    const w = fakeWallet({}, { verdict: 'hold', crowd: 3, threshold: 20, reasons: [], waitSeconds: 600, youngNote: false });
    w.withdraw = vi.fn();
    render(
      <PayV2Context.Provider value={{ wallet: w, depositSigner: { address: ADDRESS, sendDeposit: vi.fn() } }}>
        <FreeAmountSend />
      </PayV2Context.Provider>,
    );
    fireEvent.change(amountField(), { target: { value: '0.5' } });
    fireEvent.click(screen.getByTestId('v2-to-my-wallet'));
    expect((toField() as HTMLInputElement).value).toBe(ADDRESS);
    await waitFor(() => expect(w.planPayment).toHaveBeenCalledWith({ to: { kind: 'address', address: ADDRESS }, amountLamports: 500_000_000n, source: 'auto' }));
    expect(await screen.findByTestId('v2-own-withdraw')).toBeInTheDocument();
  });

  it('To my wallet is absent without a connected wallet', () => {
    renderSend(fakeWallet());
    expect(screen.queryByTestId('v2-to-my-wallet')).toBeNull();
  });

  const crowdGuard = (n: number): GuardVerdict => ({
    verdict: 'send',
    notice: n < 20,
    crowd: n,
    threshold: 20,
    reasons: [{ code: 'crowd', blocking: n < 20, crowd: n, detail: `${n} funders` }],
    waitSeconds: 0,
    youngNote: false,
  });

  it('point 87: a small crowd that could cover the amount adds the amount line', async () => {
    renderSend(fakeWallet({}, crowdGuard(4)));
    fireEvent.change(amountField(), { target: { value: '0.5' } });
    fireEvent.change(toField(), { target: { value: ADDRESS } });
    const line = await screen.findByTestId('v2-guard-amount-notice');
    expect(line.textContent).toBe(s.smallAmountCrowd.replace('{n}', '4'));
    expect(screen.queryByTestId('v2-guard-hold')).toBeNull();
  });

  it('point 87: a large crowd shows neither line', async () => {
    const w = fakeWallet({}, crowdGuard(41));
    renderSend(w);
    fireEvent.change(amountField(), { target: { value: '0.5' } });
    fireEvent.change(toField(), { target: { value: ADDRESS } });
    await waitFor(() => expect(w.planPayment).toHaveBeenCalled());
    expect(screen.queryByTestId('v2-guard-notice')).toBeNull();
    expect(screen.queryByTestId('v2-guard-amount-notice')).toBeNull();
  });

  it('copy: the claim line is a deadline, in EN and FR', () => {
    expect(en.v2.claim.expires).toBe('You have about {wait} to claim it. Claiming takes a few seconds.');
    expect(fr.v2.claim.expires).toBe('Vous avez environ {wait} pour l’encaisser. L’encaissement prend quelques secondes.');
  });

  // fix-2026-10-11 D1: a hand-over the relayer did not answer (a timeout or a 5xx) is still processing, never an error
  it('a slow relayer answer shows "still processing" while the send goes on, and no failure line', async () => {
    const w = fakeWallet();
    const listeners: ((e: { kind: string }) => void)[] = [];
    w.on = vi.fn((l: (e: { kind: string }) => void) => { listeners.push(l); return () => {}; });
    let finish!: () => void;
    w.send = vi.fn(() => new Promise<never>((ok) => { finish = () => ok({ planId: 'pay:1', attempts: 1, slot: 9n } as never); }));
    renderSend(w);
    fireEvent.change(amountField(), { target: { value: '1' } });
    fireEvent.change(toField(), { target: { value: REQ_OPEN } });
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await act(async () => fireEvent.click(sendButton()));
    expect(screen.queryByTestId('v2-still-processing')).toBeNull();
    await act(async () => { for (const l of listeners) l({ kind: 'stillProcessing' }); });
    expect(screen.getByTestId('v2-still-processing').textContent).toBe(s.stillProcessing);
    expect(screen.queryByText(new RegExp(s.failed.replace('{reason}', '').trim()))).toBeNull();
    await act(async () => finish());
    expect(screen.queryByTestId('v2-still-processing')).toBeNull();
    expect(fr.v2.send.stillProcessing).toMatch(/^Toujours en cours/);
  });

  // w1fix-2026-10-17: a relayer catching up with the pool kept nothing; the core sends the same payment again by itself
  it('a relayer catching up shows a plain waiting line, no failure; the line goes when the send ends', async () => {
    const w = fakeWallet();
    const listeners: ((e: { kind: string }) => void)[] = [];
    w.on = vi.fn((l: (e: { kind: string }) => void) => { listeners.push(l); return () => {}; });
    let finish!: () => void;
    w.send = vi.fn(() => new Promise<never>((ok) => { finish = () => ok({ planId: 'pay:1', attempts: 1, slot: 9n } as never); }));
    renderSend(w);
    fireEvent.change(amountField(), { target: { value: '1' } });
    fireEvent.change(toField(), { target: { value: REQ_OPEN } });
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await act(async () => fireEvent.click(sendButton()));
    expect(screen.queryByTestId('v2-catching-up')).toBeNull();
    await act(async () => { for (const l of listeners) l({ kind: 'relayerCatchingUp' }); });
    expect(screen.getByTestId('v2-catching-up').textContent).toBe(s.catchingUp);
    expect(screen.queryByTestId('v2-still-processing')).toBeNull();
    expect(screen.queryByText(new RegExp(s.failed.replace('{reason}', '').trim()))).toBeNull();
    await act(async () => finish());
    expect(screen.queryByTestId('v2-catching-up')).toBeNull();
    expect(fr.v2.send.catchingUp).toMatch(/^En attente du relayeur/);
  });

  it('the core giving up on a relayer still catching up is said in plain words', async () => {
    const w = fakeWallet();
    w.send = vi.fn(async () => { throw Object.assign(new Error('the relayer is still catching up with the pool: nothing was sent'), { code: 'catching-up' }); });
    renderSend(w);
    fireEvent.change(amountField(), { target: { value: '1' } });
    fireEvent.change(toField(), { target: { value: REQ_OPEN } });
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await act(async () => fireEvent.click(sendButton()));
    expect(screen.getByText(s.failed.replace('{reason}', en.v2.errors.catchingUp))).toBeInTheDocument();
  });
});

