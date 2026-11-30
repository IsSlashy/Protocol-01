import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import FreeAmountSend from '@/components/pay/v2/FreeAmountSend';
import { PayV2Context, type PayV2Value } from '@/lib/pay-v2/wire';
import type { PaymentPlan, StyxWalletView, WalletSetupView } from '@/lib/pay-v2/core';

/**
 * Gate wp9ui r1 repair: the first-send dialog that creates or unlocks the private balance and makes its backup
 * (founder 2026-10-04 point 8), the route line about the IP (point 9), and no raw core error on screen.
 */

const ADDRESS = '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU';
const WORDS = Array.from({ length: 24 }, (_, i) => `word${i + 1}`);
const s = en.v2.send;
const u = en.v2.setup;

function fakeSetup(state: 'none' | 'locked' | 'ready') {
  let st = state;
  const order: string[] = [];
  const setup: WalletSetupView & { order: string[] } = {
    order,
    state: () => st,
    media: () => [
      { id: 'file', kind: 'local', label: 'A file on this computer' },
      { id: 'usb', kind: 'local', label: 'A USB drive' },
      { id: 'cloud', kind: 'online', label: 'Online copy' },
    ],
    create: vi.fn(async () => {
      order.push('create');
      st = 'ready';
      return { words: WORDS };
    }),
    writeBackup: vi.fn(async (id: string) => {
      order.push(`backup:${id}`);
    }),
    unlock: vi.fn(async () => {
      order.push('unlock');
      st = 'ready';
    }),
  };
  return setup;
}

function fakeWallet(opts: { prepareError?: unknown; sendError?: unknown; oblivious?: boolean } = {}) {
  const w: StyxWalletView = {
    balance: () => ({
      totalLamports: 2_000_000_000n,
      v1: { notes: [], lamports: 0n },
      v2: { ready: 2_000_000_000n, maturing: [], lamports: 2_000_000_000n },
      backup: { backedLamports: 0n, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false },
    }),
    poolParams: () => ({ F: 650_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10_000_000_000n, doors: [] }),
    planPayment: vi.fn((o) => ({
      id: 'p', route: { route: 'v2' }, amount: o.amountLamports, to: o.to, fee: 650_000n, abandonLamports: 0n,
      guard: { verdict: 'send', crowd: 41, threshold: 20, reasons: [], waitSeconds: null, youngNote: false },
    }) as PaymentPlan),
    prepare: vi.fn(async (plan: PaymentPlan) => {
      if (opts.prepareError) throw opts.prepareError;
      return { plan, proofStartedAt: 1, cancel: vi.fn() };
    }),
    send: vi.fn(async () => {
      if (opts.sendError) throw opts.sendError;
      return { planId: 'p', attempts: 1, slot: 9n };
    }),
    createRequest: vi.fn(),
    deposit: vi.fn(),
    on: () => () => {},
  };
  if (opts.oblivious !== undefined) w.route = () => ({ oblivious: opts.oblivious!, reads: opts.oblivious ? 'ohttp' : 'site' });
  return w;
}

function renderSend(value: PayV2Value) {
  return render(
    <PayV2Context.Provider value={value}>
      <FreeAmountSend />
    </PayV2Context.Provider>,
  );
}

function startSend() {
  fireEvent.change(screen.getByLabelText(s.amountLabel), { target: { value: '0.5' } });
  fireEvent.change(screen.getByLabelText(s.toLabel), { target: { value: ADDRESS } });
}

describe('the first-send dialog (point 8)', () => {
  it('no wallet on the device: the 24-word statement, the fund-loss warning and the medium choice, then create, words, backup', async () => {
    const setup = fakeSetup('none');
    const { rerender } = renderSend({ wallet: null, depositSigner: null, setup });
    expect(screen.queryByRole('dialog')).toBeNull();
    startSend();
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain(u.wordsBody);
    expect(dialog.textContent).toContain(u.lossWarn);
    expect(dialog.textContent).toContain('A USB drive');
    expect(dialog.textContent).not.toContain('Online copy');
    const go = screen.getByRole('button', { name: u.create });
    expect(go).toBeDisabled();
    fireEvent.click(screen.getByLabelText('A USB drive'));
    fireEvent.click(screen.getByLabelText(u.lossAck));
    expect(setup.create).not.toHaveBeenCalled();
    fireEvent.click(go);
    await waitFor(() => expect(setup.create).toHaveBeenCalledWith({ mode: 'everlasting' }));
    for (const w of WORDS) expect(screen.getByText(w)).toBeTruthy();
    const finish = screen.getByRole('button', { name: u.finish });
    expect(finish).toBeDisabled();
    expect(setup.writeBackup).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText(u.wordsAck));
    fireEvent.click(finish);
    await waitFor(() => expect(setup.order).toEqual(['create', 'backup:usb']));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // the integration then provides the unlocked wallet; the dialog never shows again
    rerender(
      <PayV2Context.Provider value={{ wallet: fakeWallet(), depositSigner: null, setup }}>
        <FreeAmountSend />
      </PayV2Context.Provider>,
    );
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a failed backup write keeps the dialog open with a plain line, never the raw error', async () => {
    const setup = fakeSetup('none');
    (setup.writeBackup as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('EACCES C:\\secret\\path'));
    renderSend({ wallet: null, depositSigner: null, setup });
    startSend();
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByLabelText(u.lossAck));
    fireEvent.click(screen.getByRole('button', { name: u.create }));
    await screen.findByText(WORDS[0]);
    fireEvent.click(screen.getByLabelText(u.wordsAck));
    fireEvent.click(screen.getByRole('button', { name: u.finish }));
    await screen.findByText(u.backupFailed);
    expect(screen.getByRole('dialog').textContent).not.toContain('EACCES');
  });

  it('a wallet already on the device: an unlock dialog; a ready wallet: no dialog', async () => {
    const setup = fakeSetup('locked');
    renderSend({ wallet: null, depositSigner: null, setup });
    startSend();
    await screen.findByRole('dialog');
    expect(screen.getByRole('dialog').textContent).toContain(u.unlockBody);
    fireEvent.click(screen.getByRole('button', { name: u.unlock }));
    await waitFor(() => expect(setup.unlock).toHaveBeenCalled());
    expect(setup.create).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('once the 24 words are shown: no Cancel, Escape does not close, only a successful backup write closes (gate r2 g02)', async () => {
    const setup = fakeSetup('none');
    (setup.writeBackup as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('disk full'));
    renderSend({ wallet: null, depositSigner: null, setup });
    startSend();
    const before = await screen.findByRole('dialog');
    // before the words, Cancel is offered
    expect(screen.getByRole('button', { name: u.cancel })).toBeTruthy();
    fireEvent.click(screen.getByLabelText(u.lossAck));
    fireEvent.click(screen.getByRole('button', { name: u.create }));
    await screen.findByText(WORDS[0]);
    // create() has set the wallet to ready, the backup is not written yet: no way out but the backup
    expect(setup.state()).toBe('ready');
    expect(screen.queryByRole('button', { name: u.cancel })).toBeNull();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBe(before);
    expect(screen.getByText(WORDS[0])).toBeTruthy();
    // a failed write keeps it open, still with no Cancel
    fireEvent.click(screen.getByLabelText(u.wordsAck));
    fireEvent.click(screen.getByRole('button', { name: u.finish }));
    await screen.findByText(u.backupFailed);
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.queryByRole('button', { name: u.cancel })).toBeNull();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeTruthy();
    // a successful write closes it
    fireEvent.click(screen.getByRole('button', { name: u.finish }));
    await waitFor(() => expect(setup.writeBackup).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('a ready wallet never sees the dialog', () => {
    renderSend({ wallet: fakeWallet(), depositSigner: null, setup: fakeSetup('ready') });
    startSend();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('the route line about the IP address (point 9)', () => {
  it('private route on (point 86, D77): our website sees the IP, not the content; the relayer sees the content, not the IP; Styx runs both; Helius sees only the relayer', async () => {
    renderSend({ wallet: fakeWallet({ oblivious: true }), depositSigner: null });
    startSend();
    expect(await screen.findByText(s.routePrivate)).toBeTruthy();
    expect(screen.queryByText(s.routePlain)).toBeNull();
    // launch (point 74): the OHTTP relay is our own website, so the line says that it sees the IP, not the payment;
    // point 86: the reads and the deposits take the same sealed route, so the line speaks of "the content", all of it;
    // D77 (founder, 2026-11-30): the line says that Styx runs both halves. Pinned whole, in both languages.
    expect(s.routePrivate).toBe('Sealed via our website: it sees your IP, not the content. Our relayer sees the content, not your IP. Styx runs both. Helius sees only our relayer.');
    expect(fr.v2.send.routePrivate).toBe('Scellé via notre site : il voit votre IP, pas le contenu. Notre relayeur voit le contenu, pas votre IP. Styx exploite les deux. Helius ne voit que le relayeur.');
    // reads through the site (reads: 'site'): the payment is sealed, the site sees the reads and the deposits
    expect(s.routePrivateSiteReads).toBe('Payment sealed: our website sees your IP, our relayer the payment. Styx runs both. Our website sees reads and deposits. Helius sees only us.');
    expect(fr.v2.send.routePrivateSiteReads).toBe('Paiement scellé : notre site voit votre IP, notre relayeur le paiement. Styx exploite les deux. Notre site voit lectures et dépôts. Helius ne voit que nous.');
  });

  it('point 86: no route line, in EN or FR, says that Helius sees the IP; none claims Tor outside Tor', () => {
    for (const d of [en.v2.send, fr.v2.send]) {
      for (const k of ['routePrivate', 'routePrivateSiteReads', 'routePlain', 'routeShortPrivate', 'routeShortPlain', 'routeTor'] as const) {
        expect(d[k], k).toBeTruthy();
        expect(d[k], k).not.toMatch(/Helius (still )?sees (your IP|it)|Helius la voit(?! pas)|Helius voit votre/);
      }
      for (const k of ['routePrivate', 'routePrivateSiteReads', 'routePlain', 'routeShortPrivate', 'routeShortPlain'] as const) expect(d[k], k).not.toMatch(/\bTor\b/);
    }
    for (const d of [en.v2.page, fr.v2.page]) expect(d.limit5Body).not.toMatch(/Helius[^.]*(still )?sees your IP address for reads|voit toujours votre adresse IP/);
  });

  it('no private route set (or unknown): the fallback line says the relayer sees the IP', async () => {
    renderSend({ wallet: fakeWallet({ oblivious: false }), depositSigner: null });
    startSend();
    expect(await screen.findByText(s.routePlain)).toBeTruthy();
    expect(screen.queryByText(s.routePrivate)).toBeNull();
  });
});

describe('core errors on screen', () => {
  it('a raw core message is never shown; a known code gets its plain line', async () => {
    renderSend({ wallet: fakeWallet({ prepareError: new Error('relay 500 <html>v1 pool 8xk...') }), depositSigner: null });
    startSend();
    await screen.findByText(s.planError.replace('{reason}', en.v2.errors.generic));
    expect(document.body.textContent).not.toContain('relay 500');
  });

  it('a PlanError code maps to its line', async () => {
    const e = Object.assign(new Error('insufficient: v2 balance 3 < 4'), { code: 'insufficient' });
    renderSend({ wallet: fakeWallet({ prepareError: e }), depositSigner: null });
    startSend();
    await screen.findByText(s.planError.replace('{reason}', en.v2.errors.insufficient));
    expect(document.body.textContent).not.toContain('v2 balance');
  });

  it('a failed send shows the plain line, not the raw one', async () => {
    renderSend({ wallet: fakeWallet({ sendError: new Error('Transaction simulation failed: custom program error 0x1771') }), depositSigner: null });
    startSend();
    const btn = screen.getByRole('button', { name: s.button });
    await waitFor(() => expect(btn).toBeEnabled());
    fireEvent.click(btn);
    await screen.findByText(s.failed.replace('{reason}', en.v2.errors.sendGeneric));
    expect(document.body.textContent).not.toContain('0x1771');
  });

  it('every error, setup and route key exists in EN and FR', () => {
    for (const k of Object.keys(en.v2.errors)) expect((fr.v2.errors as Record<string, string>)[k]).toBeTruthy();
    for (const k of Object.keys(en.v2.setup)) expect((fr.v2.setup as Record<string, string>)[k]).toBeTruthy();
    expect(fr.v2.send.routePrivate).toMatch(/Helius/);
    expect(fr.v2.send.routePlain).toBeTruthy();
    expect(fr.v2.send.routePrivateSiteReads).toBeTruthy();
  });
});
