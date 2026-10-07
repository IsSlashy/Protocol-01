import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import en from '@/i18n/en';
import RequestBlock from '@/components/pay/v2/RequestBlock';
import FreeAmountTopUp from '@/components/pay/v2/FreeAmountTopUp';
import { PayV2Context, type PayV2Value } from '@/lib/pay-v2/wire';
import type { DepositSigner, StyxWalletView, WalletSetupView } from '@/lib/pay-v2/core';

/**
 * Hotfix 2026-10-07 (founder report, /app Receive): "Create the request" on a device with no private balance yet, or
 * a locked one, showed "The request could not be created: nothing was created; try again", because the request went
 * straight to the core, which refuses anything before create or unlock. Like a send and a claim, the request now opens
 * the create or unlock dialog first and is created once the balance is open; the top-up does the same.
 */

const WORDS = Array.from({ length: 24 }, (_, i) => `word${i + 1}`);
const u = en.v2.setup;
const r = en.v2.request;
const SOL = 1_000_000_000n;

/** The live adapter's setup (lib/v2/live/adapter.ts): 'ready' only once the backup is written or the vault unlocked. */
function fakeCore(state: 'none' | 'locked' | 'ready') {
  let st = state;
  const order: string[] = [];
  // the core's need(vault, ...): a plain Error with no code, as packages/pool-core/src/wallet/core.ts throws it
  const need = (what: string) => {
    if (st !== 'ready') throw new Error(`${what}: unlock the wallet first`);
  };
  const setup: WalletSetupView = {
    state: () => st,
    media: () => [{ id: 'file', kind: 'local', label: 'A file on this computer' }],
    create: vi.fn(async () => {
      order.push('create');
      return { words: WORDS };
    }),
    writeBackup: vi.fn(async (id: string) => {
      order.push(`backup:${id}`);
      st = 'ready';
    }),
    unlock: vi.fn(async () => {
      order.push('unlock');
      st = 'ready';
    }),
  };
  const wallet: StyxWalletView = {
    balance: () => {
      need('balance');
      return {
        totalLamports: 0n,
        v1: { notes: [], lamports: 0n },
        v2: { ready: 0n, maturing: [], lamports: 0n },
        backup: { backedLamports: 0n, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false },
      };
    },
    poolParams: () => ({ F: 5_000_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10n * SOL, doors: [5n * SOL, 2n * SOL, SOL, SOL / 2n, SOL / 5n, SOL / 10n] }),
    planPayment: vi.fn(),
    prepare: vi.fn(),
    send: vi.fn(),
    createRequest: vi.fn(async () => {
      need('request');
      order.push('request');
      return { id: 'r1', text: 'REQ-TEXT' };
    }),
    deposit: vi.fn(async () => {
      need('deposit');
      order.push('deposit');
      return 'sig';
    }),
    on: () => () => {},
  };
  return { setup, wallet, order };
}

const withCore = (value: PayV2Value, node: React.ReactNode) => render(<PayV2Context.Provider value={value}>{node}</PayV2Context.Provider>);

const generic = r.failed.replace('{reason}', en.v2.errors.requestGeneric);

async function askFor(amount: string) {
  fireEvent.change(screen.getByLabelText(r.amountLabel), { target: { value: amount } });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: r.button })));
}

describe('the request opens the create or unlock dialog first (hotfix 2026-10-07)', () => {
  it('no private balance on the device: the create dialog, then the request is made once the backup is written', async () => {
    const { setup, wallet, order } = fakeCore('none');
    withCore({ wallet, depositSigner: null, setup }, <RequestBlock inlineNotice={false} />);
    await askFor('10');
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain(u.wordsBody);
    expect(wallet.createRequest).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText(u.lossAck));
    fireEvent.click(screen.getByRole('button', { name: u.create }));
    await screen.findByText(WORDS[0]);
    fireEvent.click(screen.getByLabelText(u.wordsAck));
    fireEvent.click(screen.getByRole('button', { name: u.finish }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText('REQ-TEXT')).toBeInTheDocument();
    expect(wallet.createRequest).toHaveBeenCalledTimes(1);
    expect(wallet.createRequest).toHaveBeenCalledWith({ amountLamports: 10n * SOL });
    expect(order).toEqual(['create', 'backup:file', 'request']);
    expect(screen.queryByText(generic)).toBeNull();
  });

  it('a locked private balance: the unlock dialog, then the request', async () => {
    const { setup, wallet, order } = fakeCore('locked');
    withCore({ wallet, depositSigner: null, setup }, <RequestBlock />);
    await askFor('0.25');
    await screen.findByRole('dialog');
    expect(screen.getByRole('dialog').textContent).toContain(u.unlockTitle);
    fireEvent.click(screen.getByRole('button', { name: u.unlock }));
    expect(await screen.findByText('REQ-TEXT')).toBeInTheDocument();
    expect(order).toEqual(['unlock', 'request']);
    expect(screen.queryByText(generic)).toBeNull();
  });

  it('"Not now" closes the dialog: nothing is asked and no error is shown', async () => {
    const { setup, wallet } = fakeCore('none');
    withCore({ wallet, depositSigner: null, setup }, <RequestBlock />);
    await askFor('10');
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: u.cancel }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(wallet.createRequest).not.toHaveBeenCalled();
    expect(screen.queryByText(generic)).toBeNull();
    // asking again opens the dialog again
    await act(async () => fireEvent.click(screen.getByRole('button', { name: r.button })));
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('an open private balance: no dialog, the request is made at once', async () => {
    const { setup, wallet } = fakeCore('ready');
    withCore({ wallet, depositSigner: null, setup }, <RequestBlock />);
    await askFor('10');
    expect(await screen.findByText('REQ-TEXT')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('the top-up opens the create or unlock dialog first (hotfix 2026-10-07)', () => {
  const signer: DepositSigner = { address: 'one-time', sendDeposit: vi.fn() };

  it('no private balance on the device: the dialog, and nothing is deposited before it is open', async () => {
    const { setup, wallet } = fakeCore('none');
    withCore({ wallet, depositSigner: signer, setup }, <FreeAmountTopUp />);
    fireEvent.change(screen.getByLabelText(en.v2.topup.amountLabel), { target: { value: '0.5' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: en.v2.topup.button })));
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(wallet.deposit).not.toHaveBeenCalled();
    expect(screen.queryByText(en.v2.topup.failed.replace('{reason}', en.v2.errors.depositGeneric))).toBeNull();
  });
});
