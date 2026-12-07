/**
 * W-7 (audit 2026-12-04, founder decision 2026-12-07): on the envelope deposit screen, a balance whose 24 words are
 * not noted deposits nothing. The click opens the words step; the deposit leaves only after the words were shown and
 * ticked as written down. Closing the step deposits nothing.
 */
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import en from '@/i18n/en';
import FreeAmountTopUp from '@/envelope-runtime/components/pay/v2/FreeAmountTopUp';
import { PayV2Context, type PayV2Value } from '@/envelope-runtime/lib/pay-v2/wire';
import { ENVELOPE_FUNDING_DOORS, ENVELOPE_NOTE_CAP } from '@protocol-01/pool-core/envelope/fixed-envelope';

vi.mock('@/app/_styx/scene/useNoteState', () => ({ useNoteState: () => {} }));

const F = 650_000n;
const WORDS = Array.from({ length: 24 }, (_, i) => `word${i + 1}`);

function wallet() {
  return {
    balance: vi.fn(() => ({
      totalLamports: 0n,
      v1: { notes: [], lamports: 0n },
      v2: { ready: 0n, maturing: [], lamports: 0n },
      backup: { backedLamports: 0n, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false },
    })),
    poolParams: vi.fn(() => ({ a: 0n, claimsOn: true, F, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: ENVELOPE_NOTE_CAP, doors: [...ENVELOPE_FUNDING_DOORS], depositFeeBps: 100n })),
    planPayment: vi.fn(),
    prepare: vi.fn(),
    send: vi.fn(),
    createRequest: vi.fn(),
    deposit: vi.fn(async () => 'sig'),
    on: vi.fn(() => () => {}),
  };
}

function balance(o: { noted: boolean; signs?: boolean }) {
  let noted = o.noted;
  return {
    wordsMode: false,
    cannotOpen: false,
    backup: () => ({ wordsNoted: noted, urgent: false }),
    confirm: vi.fn(async () => o.signs ?? true),
    words: vi.fn(async () => WORDS),
    markWordsNoted: vi.fn(async () => { noted = true; }),
    restore: vi.fn(),
  };
}

function mount(pb: ReturnType<typeof balance> | null) {
  const w = wallet();
  const value = { wallet: w, depositSigner: { address: 'one-time', sendDeposit: vi.fn() }, relayReady: true, privateBalance: pb } as unknown as PayV2Value;
  render(<PayV2Context.Provider value={value}><FreeAmountTopUp /></PayV2Context.Provider>);
  // pick the first envelope and ask for the deposit
  const radios = screen.getAllByRole('radio');
  fireEvent.click(radios[0]);
  const button = screen.getByRole('button', { name: en.v2.topup.envelopeConfirm });
  return { w, button };
}

describe('the 24 words before the first deposit (W-7)', () => {
  it('words not noted: the click deposits nothing and opens the words step, with the reason on screen', async () => {
    const pb = balance({ noted: false });
    const { w, button } = mount(pb);
    await act(async () => { fireEvent.click(button); });
    expect(w.deposit).not.toHaveBeenCalled();
    const step = screen.getByTestId('v2-words-first');
    expect(step.textContent).toContain(en.v2.backup.firstTitle);
    expect(step.textContent).toContain(en.v2.backup.firstBody);
    expect(screen.queryByTestId('v2-words-first-list')).toBeNull();
  });

  it('the deposit leaves only after the words were shown and ticked; the tick alone is what enables the button', async () => {
    const pb = balance({ noted: false });
    const { w, button } = mount(pb);
    await act(async () => { fireEvent.click(button); });
    await act(async () => { fireEvent.click(screen.getByTestId('v2-words-first-show')); });
    expect(pb.confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('v2-words-first-list').textContent).toContain('word24');
    const done = screen.getByTestId('v2-words-first-done') as HTMLButtonElement;
    expect(done.disabled).toBe(true);
    await act(async () => { fireEvent.click(done); });
    expect(pb.markWordsNoted).not.toHaveBeenCalled();
    expect(w.deposit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('v2-words-first-ack'));
    await act(async () => { fireEvent.click(screen.getByTestId('v2-words-first-done')); });
    expect(pb.markWordsNoted).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(w.deposit).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('v2-words-first')).toBeNull();
  });

  it('closing the step deposits nothing and leaves the words not noted', async () => {
    const pb = balance({ noted: false });
    const { w, button } = mount(pb);
    await act(async () => { fireEvent.click(button); });
    fireEvent.click(screen.getByTestId('v2-words-first-close'));
    expect(screen.queryByTestId('v2-words-first')).toBeNull();
    expect(pb.markWordsNoted).not.toHaveBeenCalled();
    expect(w.deposit).not.toHaveBeenCalled();
  });

  it('a refused signature shows no word and deposits nothing', async () => {
    const pb = balance({ noted: false, signs: false });
    const { w, button } = mount(pb);
    await act(async () => { fireEvent.click(button); });
    await act(async () => { fireEvent.click(screen.getByTestId('v2-words-first-show')); });
    expect(pb.words).not.toHaveBeenCalled();
    expect(screen.queryByTestId('v2-words-first-list')).toBeNull();
    expect(screen.getByTestId('v2-words-first').textContent).toContain(en.v2.backup.confirmFailed);
    expect(w.deposit).not.toHaveBeenCalled();
  });

  it('words already noted: the deposit leaves at the click, with no step', async () => {
    const pb = balance({ noted: true });
    const { w, button } = mount(pb);
    await act(async () => { fireEvent.click(button); });
    await waitFor(() => expect(w.deposit).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('v2-words-first')).toBeNull();
    expect(pb.confirm).not.toHaveBeenCalled();
  });
});
