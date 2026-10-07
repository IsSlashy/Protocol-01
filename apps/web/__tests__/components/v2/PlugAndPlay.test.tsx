import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Connection, PublicKey } from '@solana/web3.js';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import AppV2 from '@/components/pay/v2/AppV2';
import { PayV2Context, type PayV2Value } from '@/lib/pay-v2/wire';
import type { PrivateBalanceView, StyxWalletView, WalletSetupView } from '@/lib/pay-v2/core';

/**
 * Plug and play (founder 2026-10-07 point 78): the private balance is made on the first connect with no step, the
 * screens work at once, a reminder asks for the 24 words (shown after one wallet signature) until they are noted,
 * and "Restore my private balance" takes the 24 words alone.
 */

vi.mock('@/lib/privacy/shieldClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/privacy/shieldClient')>();
  return {
    ...actual,
    loadEncryptedNotes: async () => [],
    knownSpentNoteKeys: async () => ({ keys: new Set<string>(), staleWorker: false, lostSession: false }),
    resolveSpentNotes: async () => ({ spent: [] }),
    scanPool: async () => ({ notes: [], shieldedBalance: 0, poolSizes: [], complete: true }),
    scanPoolLocal: async () => ({ kind: 'poolScanLocal', notes: [], skipped: 0 }),
    loadPayouts: async () => [],
  };
});
vi.mock('@/lib/pay/handoffs', () => ({
  HANDOFFS_CHANGED_EVENT: 'p01:handoffs-changed',
  handoffKeys: async () => ({ keys: new Set<string>(), staleWorker: false, lostSession: false }),
  recordHandoff: async () => undefined,
  forgetHandoff: async () => undefined,
}));
vi.mock('@/components/pay/SubscriptionsPanel', () => ({ default: () => <div data-testid="older-subs" /> }));

const connection = {
  rpcEndpoint: 'https://fake.test',
  getBalance: async () => 0,
  getAccountInfo: async () => null,
  getMultipleAccountsInfo: async (keys: unknown[]) => keys.map(() => null),
} as unknown as Connection;
const OWNER = { toBase58: () => '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU', equals: () => false } as unknown as PublicKey;
const SOL = 1_000_000_000n;
const WORDS = Array.from({ length: 24 }, (_, i) => `word${i + 1}`);
const a = en.v2.app;
const b = en.v2.backup;
const r = en.v2.restore;

function wallet(o: { ready?: bigint } = {}) {
  const listeners = new Set<(e: { kind: string }) => void>();
  const w = {
    balance: () => ({
      totalLamports: o.ready ?? 0n,
      v1: { notes: [], lamports: 0n },
      v2: { ready: o.ready ?? 0n, maturing: [], lamports: o.ready ?? 0n },
      backup: { backedLamports: 0n, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false },
    }),
    poolParams: () => ({ F: 5_000_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10n * SOL, doors: [] }),
    planPayment: vi.fn(),
    prepare: vi.fn(),
    send: vi.fn(),
    createRequest: vi.fn(async () => ({ id: 'r', text: 'REQ-TEXT' })),
    deposit: vi.fn(),
    syncState: () => ({ phase: 'synced' as const, done: 10, total: 10, startedAt: Date.now(), everSynced: true, error: null }),
    resync: vi.fn(),
    on: (l: (e: { kind: string }) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    emit: (kind: string) => listeners.forEach((l) => l({ kind })),
  };
  return w as unknown as StyxWalletView & { emit(kind: string): void; createRequest: ReturnType<typeof vi.fn> };
}

const ready: WalletSetupView = { state: () => 'ready', media: () => [], create: vi.fn(), writeBackup: vi.fn(), unlock: vi.fn() };

function plug(o: Partial<PrivateBalanceView> & { noted?: boolean; urgent?: boolean } = {}) {
  let noted = o.noted ?? false;
  const pb: PrivateBalanceView & { confirm: ReturnType<typeof vi.fn>; restore: ReturnType<typeof vi.fn>; markWordsNoted: ReturnType<typeof vi.fn> } = {
    backup: () => ({ wordsNoted: noted, urgent: !noted && !!o.urgent }),
    confirm: vi.fn(async () => true),
    words: vi.fn(async () => WORDS),
    markWordsNoted: vi.fn(async () => {
      noted = true;
    }),
    canRestore: () => true,
    restore: vi.fn(async () => {}),
    cannotOpen: false,
    ...o,
  } as never;
  return pb;
}

function renderApp(value: PayV2Value) {
  return render(
    <PayV2Context.Provider value={value}>
      <AppV2 meta="meta-1" owner={OWNER} connection={connection} signOne={null} token="SOL" walletButton={<button>wallet</button>} />
    </PayV2Context.Provider>,
  );
}

afterEach(() => vi.clearAllMocks());

describe('plug and play: no step before using the private balance', () => {
  it('a request right after connect: no dialog, the request at once', async () => {
    const w = wallet();
    renderApp({ wallet: w, depositSigner: null, setup: ready, privateBalance: plug() });
    fireEvent.click(screen.getByRole('button', { name: a.tabReceive }));
    fireEvent.change(screen.getByLabelText(en.v2.request.amountLabel), { target: { value: '10' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: en.v2.request.button })));
    expect(await screen.findByText('REQ-TEXT')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('plug and play: the 24 words reminder', () => {
  it('stays until the words are noted; the words show only after a wallet signature; noting them hides it', async () => {
    const pb = plug();
    renderApp({ wallet: wallet(), depositSigner: null, setup: ready, privateBalance: pb });
    const card = screen.getByTestId('v2-backup-reminder');
    expect(card.textContent).toContain(b.title);
    expect(card.textContent).toContain(b.body);
    expect(screen.queryByText(WORDS[0])).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: b.show }));
    await waitFor(() => expect(pb.confirm).toHaveBeenCalledTimes(1));
    const dialog = await screen.findByRole('dialog');
    for (const word of WORDS) expect(within(dialog).getByText(word)).toBeTruthy();
    expect(dialog.textContent).toContain(b.restoreHint);
    const done = within(dialog).getByRole('button', { name: b.done });
    expect(done).toBeDisabled();
    fireEvent.click(within(dialog).getByLabelText(en.v2.setup.wordsAck));
    await act(async () => fireEvent.click(done));
    expect(pb.markWordsNoted).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByTestId('v2-backup-reminder')).toBeNull();
  });

  it('no signature given: the words stay hidden, with a plain line', async () => {
    const pb = plug({ confirm: vi.fn(async () => false) as never });
    renderApp({ wallet: wallet(), depositSigner: null, setup: ready, privateBalance: pb });
    fireEvent.click(screen.getByRole('button', { name: b.show }));
    expect(await screen.findByText(b.confirmFailed)).toBeInTheDocument();
    expect(screen.queryByText(WORDS[0])).toBeNull();
    expect(pb.words).not.toHaveBeenCalled();
  });

  it('louder once the balance holds funds; gone once noted', () => {
    const first = renderApp({ wallet: wallet({ ready: SOL }), depositSigner: null, setup: ready, privateBalance: plug({ urgent: true }) });
    expect(screen.getByTestId('v2-backup-reminder').textContent).toContain(b.urgent);
    first.unmount();
    renderApp({ wallet: wallet(), depositSigner: null, setup: ready, privateBalance: plug({ noted: true }) });
    expect(screen.queryByTestId('v2-backup-reminder')).toBeNull();
  });

  it('a balance made the earlier way (no private balance view) shows no reminder and no restore link', () => {
    renderApp({ wallet: wallet(), depositSigner: null, setup: ready });
    expect(screen.queryByTestId('v2-backup-reminder')).toBeNull();
    expect(screen.queryByRole('button', { name: r.link })).toBeNull();
  });
});

describe('plug and play: restore from the 24 words', () => {
  async function openRestore(pb: PrivateBalanceView) {
    renderApp({ wallet: wallet(), depositSigner: null, setup: ready, privateBalance: pb });
    fireEvent.click(within(screen.getByTestId('v2-balance')).getByRole('button', { name: r.link }));
    return screen.findByRole('dialog');
  }

  it('from the balance card: the 24 words typed or pasted, in any spacing and case, then restored', async () => {
    const pb = plug();
    const dialog = await openRestore(pb);
    expect(dialog.textContent).toContain(r.body);
    fireEvent.change(within(dialog).getByLabelText(r.label), { target: { value: `  ${WORDS.join('  \n').toUpperCase()} ` } });
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: r.button })));
    expect(pb.restore).toHaveBeenCalledWith(WORDS);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText(r.done)).toBeInTheDocument();
  });

  it('each refusal in plain words, never a generic line, and the words are kept out of every message', async () => {
    for (const [code, line] of [['invalid-words', r.invalid], ['not-empty', r.notEmpty], ['mismatch', r.mismatch], [undefined, r.failed]] as const) {
      const pb = plug({ restore: vi.fn(async () => { throw Object.assign(new Error(`boom ${WORDS[3]}`), code ? { code } : {}); }) as never });
      const view = await openRestore(pb);
      fireEvent.change(within(view).getByLabelText(r.label), { target: { value: WORDS.join(' ') } });
      await act(async () => fireEvent.click(within(view).getByRole('button', { name: r.button })));
      expect(await within(view).findByText(line)).toBeInTheDocument();
      expect(view.textContent).not.toContain('boom');
      cleanup();
    }
  });

  it('not 24 words: refused before anything is asked', async () => {
    const pb = plug();
    const dialog = await openRestore(pb);
    fireEvent.change(within(dialog).getByLabelText(r.label), { target: { value: WORDS.slice(0, 12).join(' ') } });
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: r.button })));
    expect(await within(dialog).findByText(r.invalid)).toBeInTheDocument();
    expect(pb.restore).not.toHaveBeenCalled();
  });

  it('a balance this signature cannot open: the card says so and offers the restore', async () => {
    const pb = plug({ cannotOpen: true });
    renderApp({ wallet: null, depositSigner: null, setup: null, privateBalance: pb });
    const card = screen.getByTestId('v2-balance');
    expect(card.textContent).toContain(a.cannotOpen);
    expect(card.textContent).not.toContain(a.balanceOff);
    fireEvent.click(within(card).getByRole('button', { name: r.link }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('every new line exists in EN and FR, with no dashes', () => {
    const dash = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`);
    for (const dict of [en, fr]) {
      for (const block of [dict.v2.backup, dict.v2.restore]) for (const s of Object.values(block)) {
        expect(s).toBeTruthy();
        expect(s).not.toMatch(dash);
      }
      expect(dict.v2.app.cannotOpen).toBeTruthy();
    }
    expect(Object.keys(fr.v2.backup)).toEqual(Object.keys(en.v2.backup));
    expect(Object.keys(fr.v2.restore)).toEqual(Object.keys(en.v2.restore));
  });
});

describe('plug and play: the private balance opens with its own signature (decision 80)', () => {
  it('until that signature is given the card asks for it, never "Set it up" and never a setup dialog', async () => {
    const signToOpen = vi.fn(async () => {});
    renderApp({ wallet: null, depositSigner: null, setup: null, privateBalance: plug({ signToOpen, signing: false }) });
    const card = screen.getByTestId('v2-balance');
    expect(card.textContent).toContain(a.signToOpen);
    expect(card.textContent).not.toContain(a.balanceNone);
    expect(card.textContent).not.toContain(a.balanceOff);
    await act(async () => fireEvent.click(within(card).getByRole('button', { name: a.signToOpenButton })));
    expect(signToOpen).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('while the wallet asks: one plain line, no button', () => {
    renderApp({ wallet: null, depositSigner: null, setup: null, privateBalance: plug({ signToOpen: vi.fn(), signing: true }) });
    const card = screen.getByTestId('v2-balance');
    expect(card.textContent).toContain(a.signingNow);
    expect(within(card).queryByRole('button', { name: a.signToOpenButton })).toBeNull();
  });

  it('the lines exist in EN and FR and say it moves no funds', () => {
    for (const dict of [en, fr]) for (const k of ['signToOpen', 'signToOpenButton', 'signingNow'] as const) expect(dict.v2.app[k]).toBeTruthy();
    expect(en.v2.app.signToOpen).toMatch(/moves no funds/);
  });
});
