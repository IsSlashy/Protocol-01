import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import en from '@/i18n/en';
import RequestBlock from '@/components/pay/v2/RequestBlock';
import FreeAmountTopUp from '@/components/pay/v2/FreeAmountTopUp';
import { PayV2Context, type PayV2Value } from '@/lib/pay-v2/wire';
import type { DepositSigner, StyxWalletView, WalletSetupView } from '@/lib/pay-v2/core';

/**
 * Phase 1c (founder, production 2026-10-07 12:20): a request refused because more than 1 SOL is not in a checked
 * backup said "nothing was created; try again". It now says why, and one button saves a fresh backup, checks it (the
 * saved file is picked back for the download medium) and does the action again.
 */

const r = en.v2.request;
const f = en.v2.fresh;
const SOL = 1_000_000_000n;
const backupRefusal = () => Object.assign(new Error('back up the wallet before adding new notes'), { code: 'backup' });

function wallet(o: { failFirst?: 'request' | 'deposit' } = {}) {
  let left = 1;
  const w = {
    balance: () => ({
      totalLamports: 2n * SOL, v1: { notes: [], lamports: 0n }, v2: { ready: 2n * SOL, maturing: [], lamports: 2n * SOL },
      backup: { backedLamports: 0n, unbackedLamports: 2n * SOL, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: true, blockNewNotes: true },
    }),
    poolParams: () => ({ F: 5_000_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10n * SOL, doors: [SOL, SOL / 2n] }),
    planPayment: vi.fn(),
    prepare: vi.fn(),
    send: vi.fn(),
    createRequest: vi.fn(async () => {
      if (o.failFirst === 'request' && left-- > 0) throw backupRefusal();
      return { id: 'r', text: 'REQ-TEXT' };
    }),
    deposit: vi.fn(async () => {
      if (o.failFirst === 'deposit' && left-- > 0) throw backupRefusal();
      return 'sig';
    }),
    on: () => () => {},
  };
  return w as unknown as StyxWalletView & { createRequest: ReturnType<typeof vi.fn>; deposit: ReturnType<typeof vi.fn> };
}

function setup(target: 'file' | 'download', checks: boolean[] = [true]) {
  const s: WalletSetupView & { saveFreshBackup: ReturnType<typeof vi.fn>; checkBackup: ReturnType<typeof vi.fn> } = {
    state: () => 'ready',
    media: () => [],
    create: vi.fn(),
    writeBackup: vi.fn(),
    unlock: vi.fn(),
    backupMedium: () => target,
    saveFreshBackup: vi.fn(async () => {}),
    checkBackup: vi.fn(async () => checks.shift() ?? true),
  } as never;
  return s;
}

const withCore = (value: PayV2Value, node: React.ReactNode) => render(<PayV2Context.Provider value={value}>{node}</PayV2Context.Provider>);

async function ask() {
  fireEvent.change(screen.getByLabelText(r.amountLabel), { target: { value: '0.5' } });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: r.button })));
}

describe('a request refused for an unchecked backup (phase 1c)', () => {
  it('says why, not "nothing was created"', async () => {
    withCore({ wallet: wallet({ failFirst: 'request' }), depositSigner: null, setup: setup('file') }, <RequestBlock />);
    await ask();
    expect(await screen.findByText(r.failed.replace('{reason}', en.v2.errors.backup))).toBeInTheDocument();
    expect(screen.queryByText(r.failed.replace('{reason}', en.v2.errors.requestGeneric))).toBeNull();
  });

  it('file medium: "Save a fresh backup" writes it, checks it, and makes the request', async () => {
    const w = wallet({ failFirst: 'request' });
    const s = setup('file');
    withCore({ wallet: w, depositSigner: null, setup: s }, <RequestBlock />);
    await ask();
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: f.button })));
    await waitFor(() => expect(s.saveFreshBackup).toHaveBeenCalledTimes(1));
    expect(s.checkBackup).toHaveBeenCalledWith(undefined);
    expect(await screen.findByText('REQ-TEXT')).toBeInTheDocument();
    expect(w.createRequest).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('download medium: the fresh file is saved, then picked back to check it opens; a wrong file is said plainly', async () => {
    const w = wallet({ failFirst: 'request' });
    const s = setup('download', [false, true]);
    withCore({ wallet: w, depositSigner: null, setup: s }, <RequestBlock />);
    await ask();
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: f.button })));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(s.saveFreshBackup).toHaveBeenCalledTimes(1));
    expect(dialog.textContent).toContain(f.pick);
    const input = within(dialog).getByLabelText(f.pickLabel) as HTMLInputElement;
    const file = new File([new Uint8Array([9, 9, 9])], 'styx-private-backup-2026-10-07.styx');
    await act(async () => fireEvent.change(input, { target: { files: [file] } }));
    expect(await within(dialog).findByText(f.checkFailed)).toBeInTheDocument();
    expect(w.createRequest).toHaveBeenCalledTimes(1);
    await act(async () => fireEvent.change(input, { target: { files: [file] } }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(s.checkBackup).toHaveBeenLastCalledWith(new Uint8Array([9, 9, 9]));
    expect(await screen.findByText('REQ-TEXT')).toBeInTheDocument();
  });
});

describe('a top-up blocked by an unchecked backup (phase 1c)', () => {
  it('the block says so with the fresh backup; once checked, the top-up goes', async () => {
    let blocked = true;
    const w = wallet();
    const base = w.balance;
    (w as unknown as { balance: () => unknown }).balance = () => {
      const b = base() as unknown as { backup: Record<string, unknown> };
      return { ...b, backup: { ...b.backup, blockNewNotes: blocked, unbackedLamports: blocked ? 2n * SOL : 0n } };
    };
    const s = setup('file');
    s.checkBackup.mockImplementation(async () => ((blocked = false), true));
    const signer: DepositSigner = { address: 'one-time', sendDeposit: vi.fn() };
    withCore({ wallet: w, depositSigner: signer, setup: s }, <FreeAmountTopUp />);
    fireEvent.change(screen.getByLabelText(en.v2.topup.amountLabel), { target: { value: '0.5' } });
    const top = screen.getByRole('button', { name: en.v2.topup.button });
    expect(top).toBeDisabled();
    await act(async () => fireEvent.click(within(screen.getByTestId('v2-backup-block')).getByRole('button', { name: f.button })));
    await waitFor(() => expect(top).toBeEnabled());
    await act(async () => fireEvent.click(top));
    await waitFor(() => expect(w.deposit).toHaveBeenCalledTimes(1));
  });
});
