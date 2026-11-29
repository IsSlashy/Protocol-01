import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Connection, PublicKey } from '@solana/web3.js';
import { Keypair } from '@solana/web3.js';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import { solanaPayUrl } from '@protocol-01/pool-core';
import { WORDS_STORE_PREFIX, wordsSession, type WordsSession } from '@protocol-01/pool-core/easy';
import FundingCard, { PendingDeposits } from '@/components/pay/v2/OneTimeFunding';
import BackupReminder from '@/components/pay/v2/BackupReminder';
import AppV2 from '@/components/pay/v2/AppV2';
import { PayV2Context, type PayV2Value } from '@/lib/pay-v2/wire';
import type { DepositSigner, GuardVerdict, OneTimeFundingView, PaymentPlan, PrivateBalanceView, StyxWalletView } from '@/lib/pay-v2/core';
import { fundingStore, wordsBalanceOnDevice } from '@/lib/v2/live/oneTimeFunding';
import { errorKey } from '@/lib/pay-v2/errors';
import { formatSol } from '@/lib/pay-v2/amount';
import { planPaymentTopUp, topUpChoices } from '../../../../../packages/pool-core/src/topup';

/**
 * wallet-2026-11-04: words mode (a private balance with the 24 words alone, no wallet) and option d (a deposit from a
 * one-time address, funded by a Solana Pay request from any wallet or exchange, by default; the wallet's own deposit
 * as the fallback).
 */

// the browser's own environment as torRoute reads it (torSignal stays the real one); the .onion probe answers nothing,
// as on route 1 through Tor: words mode needs no probe
const torEnv = vi.hoisted(() => ({ value: null as { hostname: string; origin: string; userAgent: string; timeZone: string } | null }));
vi.mock('@/lib/net/torRoute', async (orig) => ({ ...(await orig<object>()), browserTorEnv: () => torEnv.value, torBaseOnce: async () => null }));
const TOR_BROWSER = { hostname: 'styx.cash', origin: 'https://styx.cash', userAgent: 'Mozilla/5.0 (Windows NT 10.0; rv:128.0) Gecko/20100101 Firefox/128.0', timeZone: 'UTC' };
const ONION = { hostname: 'abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrstuvwx.onion', origin: 'http://abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrstuvwx.onion', userAgent: 'Mozilla/5.0 (Windows NT 10.0; rv:128.0) Gecko/20100101 Firefox/128.0', timeZone: 'UTC' };
vi.mock('@/lib/privacy/shieldClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/privacy/shieldClient')>()),
  loadEncryptedNotes: async () => [],
  scanPool: async () => ({ notes: [], shieldedBalance: 0, poolSizes: [], complete: true }),
  scanPoolLocal: async () => ({ kind: 'poolScanLocal', notes: [], skipped: 0 }),
  loadPayouts: async () => [],
}));

const SOL = 1_000_000_000n;
const ADDRESS = '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU';
const KEY = Keypair.fromSeed(new Uint8Array(32).fill(3)).publicKey.toBase58();
const NEED = 500_005_779n;
const f = en.v2.fund;
const wd = en.v2.words;

afterEach(() => {
  vi.unstubAllGlobals();
  torEnv.value = null;
  window.history.replaceState(null, '', '/');
});

function funding(o: Partial<OneTimeFundingView> = {}): OneTimeFundingView {
  return { address: KEY, need: NEED, door: 500_000_000n, held: 0n, state: 'waiting', ask: NEED, url: solanaPayUrl(KEY, NEED), stop: vi.fn(), ...o };
}

describe('the funding store between the one-time signer and the screens', () => {
  it('shows the whole request at once, follows every read, ends empty; stop settles the signer\'s wait', async () => {
    const st = fundingStore();
    const seen: (OneTimeFundingView | null)[] = [];
    const off = st.subscribe(() => seen.push(st.current()));
    const view = st.show({ address: KEY, need: NEED, door: 500_000_000n, index: 2n });
    expect(st.current()).toMatchObject({ address: KEY, held: 0n, state: 'waiting', ask: NEED, url: `solana:${KEY}?amount=0.500005779` });
    view.update({ held: 200_000_000n, state: { kind: 'short', missing: NEED - 200_000_000n }, ask: NEED - 200_000_000n, url: solanaPayUrl(KEY, NEED - 200_000_000n) });
    expect(st.current()).toMatchObject({ state: 'short', ask: 300_005_779n, url: `solana:${KEY}?amount=0.300005779` });
    let stopped = false;
    void view.stopped.then(() => (stopped = true));
    st.current()!.stop();
    await Promise.resolve();
    expect(stopped).toBe(true);
    view.close();
    expect(st.current()).toBeNull();
    // a read answered after the close changes nothing
    view.update({ held: NEED, state: { kind: 'exact' }, ask: 0n, url: null });
    expect(st.current()).toBeNull();
    // the screens were told three times: shown, updated, closed (a stop is the signer's to act on)
    expect(seen.map((v) => v?.state ?? null)).toEqual(['waiting', 'short', null]);
    off();
    st.show({ address: KEY, need: NEED, door: 500_000_000n, index: 3n });
    expect(seen).toHaveLength(3);
  });

  it('knows whether this browser keeps a words-mode balance, and says no when it cannot tell', async () => {
    expect(await wordsBalanceOnDevice(WORDS_STORE_PREFIX, { databases: async () => [{ name: 'styx-v2-pb-00', version: 1 }] })).toBe(false);
    expect(await wordsBalanceOnDevice(WORDS_STORE_PREFIX, { databases: async () => [{ name: `${WORDS_STORE_PREFIX}0011223344556677`, version: 1 }] })).toBe(true);
    expect(await wordsBalanceOnDevice(WORDS_STORE_PREFIX, { databases: async () => { throw new Error('denied'); } })).toBe(false);
    expect(await wordsBalanceOnDevice(WORDS_STORE_PREFIX, undefined)).toBe(false);
  });
});

describe('the funding card', () => {
  it('the exact amount, the plain request as a QR, the address and copies; the transfer is said to stay public', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    render(<FundingCard funding={funding()} />);
    expect(screen.getByTestId('v2-funding-title').textContent).toBe(f.title.replace('{amount}', '0.500005779'));
    expect(screen.getByTestId('v2-funding-qr').getAttribute('data-url')).toBe(`solana:${KEY}?amount=0.500005779`);
    expect(screen.getByTestId('v2-funding-address').textContent).toBe(KEY);
    expect(screen.getByText(f.public)).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: f.copyAddress })));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: f.copyAmount.replace('{amount}', '0.500005779') })));
    expect(writeText.mock.calls).toEqual([[KEY], ['0.500005779']]);
  });

  it('part arrived: the rest to the same address; funded: no request left; stop and the wallet fallback', () => {
    const stop = vi.fn();
    const useWallet = vi.fn();
    const r = render(<FundingCard funding={funding({ held: 200_000_000n, state: 'short', ask: 300_005_779n, url: solanaPayUrl(KEY, 300_005_779n), stop })} onUseWallet={useWallet} />);
    expect(screen.getByTestId('v2-funding-title').textContent).toBe(f.rest.replace('{amount}', '0.300005779'));
    expect(screen.getByTestId('v2-funding-qr').getAttribute('data-url')).toBe(`solana:${KEY}?amount=0.300005779`);
    // part of the funding is on the address: the wallet fallback would leave it there, so it is not offered
    expect(screen.queryByTestId('v2-funding-use-wallet')).toBeNull();
    fireEvent.click(screen.getByTestId('v2-funding-stop'));
    expect(stop).toHaveBeenCalledTimes(1);
    r.rerender(<FundingCard funding={funding({ held: NEED + 5n, state: 'over', ask: 0n, url: null })} onUseWallet={useWallet} />);
    expect(screen.getByTestId('v2-funding-title').textContent).toBe(f.received);
    expect(screen.queryByTestId('v2-funding-qr')).toBeNull();
    expect(screen.getByTestId('v2-funding-over').textContent).toBe(f.over);
    expect(screen.queryByTestId('v2-funding-stop')).toBeNull();
    r.rerender(<FundingCard funding={funding()} onUseWallet={useWallet} />);
    fireEvent.click(screen.getByTestId('v2-funding-use-wallet'));
    expect(useWallet).toHaveBeenCalledTimes(1);
  });
});

const connection = { rpcEndpoint: 'https://fake.test', getBalance: async () => 0, getAccountInfo: async () => null, getMultipleAccountsInfo: async (k: unknown[]) => k.map(() => null) } as unknown as Connection;
const OWNER = { toBase58: () => ADDRESS, equals: () => false } as unknown as PublicKey;
const SEND: GuardVerdict = { verdict: 'send', crowd: 31, threshold: 20, reasons: [], waitSeconds: null, youngNote: false };

function fakeWallet(o: { ready?: bigint; pending?: { id: string; door: bigint; address: string; sentAt: number }[] } = {}) {
  // privacy fix 2 (merge-2026-11-08 repair, review): the core keeps its draw for one payment until the wallet's next
  // deposit (core.ts topUpDraws), so the door on the screen is the door deposited; the fake keeps it the same way
  const draws = new Map<string, bigint[] | null>();
  const wallet = {
    balance: vi.fn(() => ({
      totalLamports: o.ready ?? 0n,
      v1: { notes: [], lamports: 0n },
      v2: { ready: o.ready ?? 0n, maturing: [], lamports: o.ready ?? 0n },
      backup: { backedLamports: 0n, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false },
    })),
    poolParams: vi.fn(() => ({ F: 5_000_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10n * SOL, doors: [5n * SOL, 2n * SOL, SOL, 500_000_000n, 200_000_000n, 100_000_000n, 50_000_000n, 20_000_000n, 10_000_000n, 5_000_000n] })),
    planPayment: vi.fn((p: { to: PaymentPlan['to']; amountLamports: bigint }) => ({ id: 'pay:1', route: { route: 'v2' }, amount: p.amountLamports, to: p.to, guard: SEND, fee: 5_000_000n, abandonLamports: 0n }) as PaymentPlan),
    prepare: vi.fn(async (plan: PaymentPlan) => ({ plan, proofStartedAt: 1, cancel: vi.fn() })),
    send: vi.fn(async () => ({ planId: 'pay:1', attempts: 1, slot: 777n })),
    createRequest: vi.fn(async () => ({ id: 'r', text: 'x'.repeat(311) })),
    deposit: vi.fn(async () => { draws.clear(); return 'sig'; }),
    planPaymentTopUp: vi.fn((x: { amountLamports: bigint; oneDoor?: boolean; maxDoorSum?: bigint }) => {
      const k = `${x.amountLamports}:${x.oneDoor ? 1 : 0}:${x.maxDoorSum ?? ''}`;
      if (!draws.has(k)) draws.set(k, planPaymentTopUp({ amountLamports: x.amountLamports, oneDoor: x.oneDoor, maxDoorSum: x.maxDoorSum, params: wallet.poolParams() as never, notes: o.ready ? [o.ready] : [] }));
      return draws.get(k)!;
    }),
    pendingOneTime: vi.fn(() => o.pending ?? []),
    on: vi.fn(() => () => {}),
  };
  return wallet as unknown as StyxWalletView & { deposit: ReturnType<typeof vi.fn> };
}

const walletSigner: DepositSigner = { address: ADDRESS, sendDeposit: vi.fn(async () => 'sig') };
const source: DepositSigner = { address: '', sendDeposit: vi.fn(async () => { throw new Error('a source never signs'); }) };

function renderApp(value: PayV2Value, owner: PublicKey | null = OWNER) {
  return render(
    <PayV2Context.Provider value={value}>
      <AppV2 meta="meta-1" owner={owner} connection={connection} signOne={null} token="SOL" walletButton={<button>wallet</button>} />
    </PayV2Context.Provider>,
  );
}
async function typePayment(amount: string) {
  fireEvent.change(screen.getByLabelText(en.v2.send.amountLabel), { target: { value: amount } });
  fireEvent.change(screen.getByLabelText(en.v2.send.toLabel), { target: { value: ADDRESS } });
}
/** the door the screen says the send deposits ("the send deposits {deposit} SOL") */
const shownDoor = () => screen.getByTestId('v2-schedule-short').textContent!.match(/deposits ([0-9.]+) SOL/)![1];

describe('option d in the send: a one-time address by default, the wallet as the fallback', () => {
  it('the missing door is deposited from a one-time address, not by the connected wallet', async () => {
    const wallet = fakeWallet({ ready: 0n });
    renderApp({ wallet, depositSigner: walletSigner, oneTimeDeposit: { source, funding: null, resume: vi.fn() } });
    await typePayment('0.2');
    // not vacuous: the core draws this payment's door among two (0.5 SOL and 1 SOL)
    expect(topUpChoices({ amountLamports: 200_000_000n, params: wallet.poolParams() as never, notes: [] })).toHaveLength(2);
    const shown = shownDoor();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: en.v2.schedule.button })));
    await waitFor(() => expect(wallet.deposit).toHaveBeenCalled());
    expect(wallet.deposit.mock.calls[0][1]).toBe(source);
    // the door on the screen is the door the one-time key is funded for (its request asks for that door: oneTimeSigner)
    expect(formatSol(wallet.deposit.mock.calls[0][0])).toBe(shown);
  });

  it('the user can pick the connected wallet instead, and back', async () => {
    const wallet = fakeWallet({ ready: 0n });
    renderApp({ wallet, depositSigner: walletSigner, oneTimeDeposit: { source, funding: null, resume: vi.fn() } });
    await typePayment('0.2');
    expect(screen.getByTestId('v2-deposit-route').textContent).toBe(f.useWallet);
    fireEvent.click(screen.getByTestId('v2-deposit-route'));
    expect(screen.getByTestId('v2-deposit-route').textContent).toBe(f.useAddress);
    const shown = shownDoor();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: en.v2.schedule.button })));
    await waitFor(() => expect(wallet.deposit).toHaveBeenCalled());
    expect(wallet.deposit.mock.calls[0][1]).toBe(walletSigner);
    expect(formatSol(wallet.deposit.mock.calls[0][0])).toBe(shown);
  });

  it('words mode (no wallet): a send above the balance still deposits, through the one-time address only', async () => {
    const wallet = fakeWallet({ ready: 0n });
    renderApp({ wallet, depositSigner: null, oneTimeDeposit: { source, funding: null, resume: vi.fn() } }, null);
    await typePayment('0.2');
    expect(screen.queryByTestId('v2-deposit-route')).toBeNull();
    const shown = shownDoor();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: en.v2.schedule.button })));
    await waitFor(() => expect(wallet.deposit).toHaveBeenCalled());
    expect(wallet.deposit.mock.calls[0][1]).toBe(source);
    expect(formatSol(wallet.deposit.mock.calls[0][0])).toBe(shown);
    // no older pools' tools without a wallet
    fireEvent.click(screen.getByText(en.v2.app.advanced));
    expect(screen.queryByTestId('older-subs')).toBeNull();
  });

  it('the funding shows while the deposit waits for it', async () => {
    const wallet = fakeWallet({ ready: 0n });
    let release: (v: string) => void = () => {};
    wallet.deposit.mockImplementation(() => new Promise<string>((ok) => (release = ok)));
    const value: PayV2Value = { wallet, depositSigner: walletSigner, oneTimeDeposit: { source, funding: null, resume: vi.fn() } };
    const r = renderApp(value);
    await typePayment('0.2');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: en.v2.schedule.button })));
    await waitFor(() => expect(wallet.deposit).toHaveBeenCalled());
    expect(screen.queryByTestId('v2-funding')).toBeNull();
    r.rerender(
      <PayV2Context.Provider value={{ ...value, oneTimeDeposit: { source, funding: funding(), resume: vi.fn() } }}>
        <AppV2 meta="meta-1" owner={OWNER} connection={connection} signOne={null} token="SOL" walletButton={<button>wallet</button>} />
      </PayV2Context.Provider>,
    );
    expect(screen.getByTestId('v2-funding-qr').getAttribute('data-url')).toBe(`solana:${KEY}?amount=0.500005779`);
    await act(async () => release('sig'));
  });
});

describe('a deposit that waits for its funding', () => {
  it('shows and cancels stale terms, then resumes only after accepting the exact fee on the same address', async () => {
    const pending = [{ id: 'dep:changed', door: SOL, address: KEY, sentAt: 1 }];
    const quote = { address: KEY, face: SOL, previousTotal: SOL + 469n, total: 1_010_650_469n, noteValue: 1_000_650_000n, fee: 10_000_000n };
    const changed = Object.assign(new Error('changed'), { code: 'deposit-quote', quote });
    const user = userEvent.setup();
    const resume = vi.fn().mockRejectedValueOnce(changed).mockRejectedValueOnce(changed).mockResolvedValueOnce('sig');
    render(<PayV2Context.Provider value={{ wallet: fakeWallet({ pending }), depositSigner: null, oneTimeDeposit: { source, funding: null, resume } }}>
      <PendingDeposits />
    </PayV2Context.Provider>);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: f.finish })));
    expect(screen.getByRole('status').textContent).toContain('1.010650469 SOL');
    expect(screen.getByRole('status')).toHaveFocus();
    expect(screen.getByText(KEY)).toBeInTheDocument();
    await user.tab();
    expect(screen.getByRole('button', { name: f.acceptTerms })).toHaveFocus();
    await user.tab();
    await user.keyboard('{Enter}');
    expect(resume).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: f.finish })).toHaveFocus();
    await user.keyboard('{Enter}');
    await user.tab();
    await user.keyboard('{Enter}');
    expect(resume.mock.calls).toEqual([[pending[0].id], [pending[0].id], [pending[0].id, { address: KEY, expectedFee: quote.fee }]]);
  });
  it('is listed with Finish it, which goes through the same address; one already through says so', async () => {
    const pending = [{ id: 'dep:aa', door: 500_000_000n, address: KEY, sentAt: 1 }];
    const resume = vi.fn(async () => 'sig');
    const r = render(
      <PayV2Context.Provider value={{ wallet: fakeWallet({ pending }), depositSigner: null, oneTimeDeposit: { source, funding: null, resume } }}>
        <PendingDeposits />
      </PayV2Context.Provider>,
    );
    expect(screen.getByTestId('v2-pending-deposits').textContent).toContain(f.pendingBody.replace('{amount}', '0.5'));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: f.finish })));
    expect(resume).toHaveBeenCalledWith('dep:aa');
    resume.mockRejectedValueOnce(Object.assign(new Error('used'), { code: 'key-used' }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: f.finish })));
    expect(screen.getByText(f.finishUsed)).toBeInTheDocument();
    // the deposit whose funding the Send tab shows right now is running, not waiting
    r.rerender(
      <PayV2Context.Provider value={{ wallet: fakeWallet({ pending }), depositSigner: null, oneTimeDeposit: { source, funding: funding(), resume } }}>
        <PendingDeposits />
      </PayV2Context.Provider>,
    );
    expect(screen.queryByTestId('v2-pending-deposits')).toBeNull();
  });
});

function pbView(o: Partial<PrivateBalanceView> & { noted?: boolean; urgent?: boolean } = {}): PrivateBalanceView {
  return {
    backup: () => ({ wordsNoted: !!o.noted, urgent: !!o.urgent }),
    confirm: vi.fn(async () => true),
    words: vi.fn(async () => Array.from({ length: 24 }, (_, i) => `w${i}`)),
    markWordsNoted: vi.fn(async () => {}),
    canRestore: () => true,
    restore: vi.fn(async () => {}),
    cannotOpen: false,
    ...o,
  };
}

describe('words mode: the backup reminder', () => {
  it('urgent from the first second, its own lines, and leaving asks first while the words are not noted', () => {
    const r = render(
      <PayV2Context.Provider value={{ wallet: fakeWallet(), depositSigner: null, privateBalance: pbView({ wordsMode: true }) }}>
        <BackupReminder />
      </PayV2Context.Provider>,
    );
    expect(screen.getByTestId('v2-backup-reminder').getAttribute('data-urgent')).toBe('true');
    expect(screen.getByText(wd.urgent)).toBeInTheDocument();
    expect(screen.getByText(wd.backupNote)).toBeInTheDocument();
    expect(screen.queryByText(en.v2.backup.confirmNote)).toBeNull();
    const leave = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leave);
    expect(leave.defaultPrevented).toBe(true);
    // noted: no reminder, and leaving no longer asks
    r.rerender(
      <PayV2Context.Provider value={{ wallet: fakeWallet(), depositSigner: null, privateBalance: pbView({ wordsMode: true, noted: true }) }}>
        <BackupReminder />
      </PayV2Context.Provider>,
    );
    expect(screen.queryByTestId('v2-backup-reminder')).toBeNull();
    const again = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(again);
    expect(again.defaultPrevented).toBe(false);
  });

  it('with a wallet nothing changes: not urgent without funds, leaving never asks', () => {
    render(
      <PayV2Context.Provider value={{ wallet: fakeWallet(), depositSigner: null, privateBalance: pbView() }}>
        <BackupReminder />
      </PayV2Context.Provider>,
    );
    expect(screen.getByTestId('v2-backup-reminder').getAttribute('data-urgent')).toBeNull();
    expect(screen.getByText(en.v2.backup.confirmNote)).toBeInTheDocument();
    const leave = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leave);
    expect(leave.defaultPrevented).toBe(false);
  });
});

describe('words mode: the gate', () => {
  async function gate(o: { kept?: boolean } = {}) {
    if (o.kept) vi.stubGlobal('indexedDB', { databases: async () => [{ name: `${WORDS_STORE_PREFIX}0011223344556677`, version: 1 }] });
    const { WordsGate } = await import('@/components/pay/v2/WordsMode');
    const onOpen = vi.fn<(s: WordsSession) => void>();
    render(<WordsGate onOpen={onOpen} />);
    await waitFor(() => expect(screen.getByTestId('v2-words-gate')).toBeInTheDocument());
    return onOpen;
  }

  it('nothing kept: "Use without a wallet" makes a new balance at once, with 24 new words', async () => {
    const onOpen = await gate();
    expect(screen.queryByTestId('v2-words-kept')).toBeNull();
    fireEvent.click(screen.getByTestId('v2-words-new'));
    expect(onOpen).toHaveBeenCalledTimes(1);
    const s = onOpen.mock.calls[0][0];
    expect(s.typed).toBe(false);
    expect(s.words).toHaveLength(24);
    expect(s.storeName.startsWith(WORDS_STORE_PREFIX)).toBe(true);
  });

  it('typed words: refused when not valid, else the session of those words (the same store as before)', async () => {
    const onOpen = await gate();
    fireEvent.click(screen.getByRole('button', { name: wd.open }));
    fireEvent.change(screen.getByLabelText(wd.label), { target: { value: Array.from({ length: 24 }, () => 'abandon').join(' ') } });
    fireEvent.click(screen.getByRole('button', { name: wd.openButton }));
    expect(screen.getByRole('alert').textContent).toBe(wd.invalid);
    expect(onOpen).not.toHaveBeenCalled();
    const mine = wordsSession();
    fireEvent.change(screen.getByLabelText(wd.label), { target: { value: `  ${mine.words.join('\n').toUpperCase()} ` } });
    fireEvent.click(screen.getByRole('button', { name: wd.openButton }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen.mock.calls[0][0]).toMatchObject({ typed: true, storeName: mine.storeName, words: mine.words });
  });

  it('a kept balance is never replaced silently: the words first, a new balance one click away', async () => {
    const onOpen = await gate({ kept: true });
    expect(screen.getByTestId('v2-words-kept').textContent).toBe(wd.keptHint);
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('v2-words-new'));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen.mock.calls[0][0].typed).toBe(false);
  });

  it('under Tor with nothing kept: the balance opens at once (silent creation), with the warning; on the .onion page and in Tor Browser whose .onion did not answer alike', async () => {
    for (const env of [ONION, TOR_BROWSER]) {
      torEnv.value = env;
      const onOpen = await gate();
      await waitFor(() => expect(onOpen).toHaveBeenCalledTimes(1));
      expect(onOpen.mock.calls[0][0].typed).toBe(false);
      expect(screen.getByText(wd.torWarning)).toBeInTheDocument();
      cleanup();
    }
  });

  it('outside Tor (the same browser in another time zone): no warning, nothing opens by itself', async () => {
    torEnv.value = { ...TOR_BROWSER, timeZone: 'Europe/Paris' };
    const onOpen = await gate();
    await new Promise((r) => setTimeout(r, 50));
    expect(onOpen).not.toHaveBeenCalled();
    expect(screen.queryByText(wd.torWarning)).toBeNull();
  });

  it('under Tor with a balance kept (a reload in the same session): no new balance, the words are asked', async () => {
    torEnv.value = TOR_BROWSER;
    const onOpen = await gate({ kept: true });
    await waitFor(() => expect(screen.getByTestId('v2-words-kept')).toBeInTheDocument());
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('opened from a payment link: it says no wallet is needed to claim', async () => {
    window.history.replaceState(null, '', '/app#claim=styx-claim:abc');
    await gate();
    expect(screen.getByTestId('v2-words-claim').textContent).toBe(wd.claimHint);
  });
});

describe('the new lines', () => {
  it('exist in EN and FR with the same keys, one line each, short, no dashes, no promise words', () => {
    for (const block of ['fund', 'words'] as const) {
      expect(Object.keys(fr.v2[block]).sort()).toEqual(Object.keys(en.v2[block]).sort());
      for (const dict of [en, fr]) {
        for (const [k, s] of Object.entries(dict.v2[block])) {
          expect(s, k).toBeTruthy();
          expect(s, k).not.toMatch(new RegExp(`[${String.fromCharCode(0x2013, 0x2014, 10)}]`));
          expect(s.length, k).toBeLessThanOrEqual(160);
          expect(s, k).not.toMatch(/\bv[12]\b|unlinkab|untraceab|impossible|anonym|lamport|keypair|seed|signer|private key/i);
        }
      }
    }
  });

  it('every one-time deposit refusal has its own line', () => {
    for (const code of ['deposit-key', 'funding-stopped', 'funding-stopped-partly', 'key-used', 'over-funded', 'over-funded-dust']) {
      const key = errorKey(Object.assign(new Error('x'), { code }), 'depositGeneric');
      expect(key, code).not.toBe('v2.errors.depositGeneric');
      for (const dict of [en, fr]) expect((dict.v2.errors as Record<string, string>)[key.replace('v2.errors.', '')], code).toBeTruthy();
    }
  });
});
