import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { encodeStatic } from '@protocol-01/pool-core';
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js';
import * as shortLinkRead from '@/lib/net/shortLinkRead';
import type { Connection, PublicKey } from '@solana/web3.js';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import AppV2 from '@/components/pay/v2/AppV2';
import { SubscriptionsV2Context } from '@/components/pay/v2/SubscriptionsV2Pane';
import { PayV2Context, type PayV2Value } from '@/lib/pay-v2/wire';
import type { DepositSigner, GuardVerdict, PaymentPlan, StyxWalletView, SyncView } from '@/lib/pay-v2/core';
import { missingFor } from '@/lib/pay-v2/scheduled';
import { planPaymentTopUp } from '../../../../../packages/pool-core/src/topup';
import { ENVELOPE_FUNDING_DOORS, ENVELOPE_NOTE_CAP } from '@protocol-01/pool-core/fixed-envelope';

/** privacy-2026-11 fix 2: the zero rng draws the first top-up the core offers, the smallest door (the plan of before) */
const first = { fill: (o: Uint8Array) => void o.fill(0) };

/**
 * /app with the v2 switch on (founder 2026-10-04 point 21): the private balance and three tabs, no Shield tab, the
 * scheduled send when a deposit is needed, the old-note tools under one collapsed Advanced section.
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
    recoverStuckFunds: (...a: unknown[]) => recoverStuckFunds(...a),
  };
});
const recoverStuckFunds = vi.fn(async (...args: unknown[]) => {
  void args;
  return { keys: 0, lamports: 0, repaidToFunder: 0, closedBuffers: 0, refused: [], skippedNotes: 0 };
});
vi.mock('@/lib/pay/handoffs', () => ({
  HANDOFFS_CHANGED_EVENT: 'p01:handoffs-changed',
  handoffKeys: async () => ({ keys: new Set<string>(), staleWorker: false, lostSession: false }),
  recordHandoff: async () => undefined,
  forgetHandoff: async () => undefined,
}));
vi.mock('@/components/pay/SubscriptionsPanel', () => ({
  default: (props: { compact?: boolean }) => (
    <div data-testid="older-subs" data-compact={String(!!props.compact)}>
      older subscriptions
    </div>
  ),
}));

const connection = {
  rpcEndpoint: 'https://fake.test',
  getBalance: async () => 0,
  getAccountInfo: async () => null,
  getMultipleAccountsInfo: async (keys: unknown[]) => keys.map(() => null),
} as unknown as Connection;
const OWNER = { toBase58: () => '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU', equals: () => false } as unknown as PublicKey;
const ADDRESS = '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU';
const SOL = 1_000_000_000n;
const HOLD: GuardVerdict = { verdict: 'hold', crowd: 4, threshold: 20, reasons: [], waitSeconds: 600, youngNote: false };
const SEND: GuardVerdict = { verdict: 'send', crowd: 31, threshold: 20, reasons: [], waitSeconds: null, youngNote: false };

function fakeWallet(o: { ready?: bigint; maturing?: { v: bigint; secondsLeft: number }[]; guards?: GuardVerdict[]; address?: string } = {}) {
  const listeners = new Set<(e: { kind: string }) => void>();
  const guards = [...(o.guards ?? [SEND])];
  const wallet = {
    balance: vi.fn(() => ({
      totalLamports: o.ready ?? 0n,
      v1: { notes: [], lamports: 0n },
      v2: { ready: o.ready ?? 0n, maturing: (o.maturing ?? []).map((m, i) => ({ id: `m${i}`, crowd: 3, ...m })), lamports: o.ready ?? 0n },
      backup: { backedLamports: 0n, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false },
    })),
    poolParams: vi.fn(() => ({ F: 5_000_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10n * SOL, doors: [5n * SOL, 2n * SOL, SOL, 500_000_000n, 200_000_000n, 100_000_000n, 50_000_000n, 20_000_000n, 10_000_000n, 5_000_000n] })),
    planPayment: vi.fn((p: { to: PaymentPlan['to']; amountLamports: bigint }) => {
      const guard = guards.length > 1 ? guards.shift()! : guards[0];
      return { id: 'pay:1', route: { route: 'v2' }, amount: p.amountLamports, to: p.to, guard, fee: 5_000_000n, abandonLamports: 0n } as PaymentPlan;
    }),
    prepare: vi.fn(async (plan: PaymentPlan) => ({ plan, proofStartedAt: 1, cancel: vi.fn() })),
    send: vi.fn(async () => ({ planId: 'pay:1', attempts: 1, slot: 777n })),
    createRequest: vi.fn(async () => ({ id: 'r', text: 'x'.repeat(311) })),
    deposit: vi.fn(async () => 'sig'),
    // the core's planner over this balance (one ready note): at most two doors, one VJS
    planPaymentTopUp: vi.fn((x: { amountLamports: bigint }) => planPaymentTopUp({ amountLamports: x.amountLamports, params: wallet.poolParams() as never, notes: o.ready ? [o.ready] : [], rng: first })),
    on: vi.fn((l: (e: { kind: string }) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    }),
    address: o.address ? () => o.address! : undefined,
    emit(kind = 'noteReady') {
      for (const l of [...listeners]) l({ kind });
    },
  };
  return wallet as unknown as StyxWalletView & { emit(kind?: string): void; deposit: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn> };
}

const signer: DepositSigner = { address: ADDRESS, sendDeposit: vi.fn(async () => 'sig') };

function renderApp(value: PayV2Value, owner: PublicKey | null = OWNER) {
  return render(
    <PayV2Context.Provider value={value}>
      <AppV2 meta="meta-1" owner={owner} connection={connection} signOne={null} token="SOL" walletButton={<button>wallet</button>} />
    </PayV2Context.Provider>,
  );
}

afterEach(() => vi.clearAllMocks());

const a = en.v2.app;

describe('fixed envelopes: top up, send and receive', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('can paste a recipient link when planning synchronously notifies the private balance', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const wallet = fakeWallet({ ready: SOL + 650_000n, guards: [HOLD] });
    const params = wallet.poolParams();
    vi.mocked(wallet.poolParams).mockReturnValue({ ...params, a: 0n, claimsOn: true, F: 650_000n, C_note: ENVELOPE_NOTE_CAP, doors: ENVELOPE_FUNDING_DOORS });
    const balance = wallet.balance();
    vi.mocked(wallet.balance).mockReturnValue({ ...balance, v2: { ...balance.v2, envelopes: [{ id: 'local-one', faceSol: 1, feeReserve: 650_000n }] } });
    const planner = vi.mocked(wallet.planPayment);
    const original = planner.getMockImplementation()!;
    planner.mockImplementation(input => { wallet.emit('guardDecision'); return original(input); });
    const address = encodeStatic({ d: 1, o: new Uint8Array(32).fill(2), pk: ml_kem768_x25519.keygen().publicKey });
    const resolver = vi.spyOn(shortLinkRead, 'openShortLinkHere').mockResolvedValue({ payload: 'address=' + address });
    const errors = vi.spyOn(console, 'error');
    try {
      const user = userEvent.setup();
      const { container } = renderApp({ wallet, depositSigner: signer });
      const tabs = within(container.querySelector('.styx-app-tabs') as HTMLElement);
      await user.click(tabs.getByRole('button', { name: a.tabSend }));
      await user.click(within(screen.getByRole('group', { name: en.v2.send.envelopeFace })).getByRole('radio'));
      await user.click(screen.getByLabelText(en.v2.send.envelopeRecipient));
      await user.paste('http://localhost:4391/r#' + 'A'.repeat(43));
      await waitFor(() => expect(planner).toHaveBeenCalledTimes(1));
      expect(screen.getByLabelText(en.v2.send.envelopeRecipient)).toHaveValue(address);
      expect(planner).toHaveBeenCalledWith({ to: { kind: 'static', text: address }, amountLamports: SOL, source: 'v2-balance', envelopeNoteId: 'local-one' });
      expect(errors.mock.calls.map(args => args.join(' ')).filter(line => line.includes('while rendering a different component'))).toEqual([]);
      expect(wallet.prepare).not.toHaveBeenCalled();
      expect(wallet.send).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
      resolver.mockRestore();
    }
  });

  it('opens a connected wallet on top-up without asking for a recipient; an empty Send links back to it', () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const wallet = fakeWallet();
    const params = wallet.poolParams();
    vi.mocked(wallet.poolParams).mockReturnValue({
      ...params, a: 0n, claimsOn: true, F: 650_000n, C_note: ENVELOPE_NOTE_CAP, doors: ENVELOPE_FUNDING_DOORS,
    });
    const { container } = renderApp({ wallet, depositSigner: signer });
    const tabs = within(container.querySelector('.styx-app-tabs') as HTMLElement);
    expect(tabs.getAllByRole('button').map(b => b.textContent)).toEqual([a.tabTopUp, a.tabSend, a.tabReceive]);
    expect(tabs.getByRole('button', { name: a.tabTopUp })).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('group', { name: en.v2.topup.netFaceLabel })).toBeVisible();
    expect(screen.queryByRole('textbox', { name: en.v2.send.envelopeRecipient })).toBeNull();
    fireEvent.click(tabs.getByRole('button', { name: a.tabSend }));
    expect(screen.getByText(en.v2.send.fundFirst)).toBeVisible();
    expect(screen.queryByRole('textbox', { name: en.v2.send.envelopeRecipient })).toBeNull();
    fireEvent.click(within(container.querySelector('.styx-app-pane:not(.hidden)') as HTMLElement).getByRole('button', { name: a.tabTopUp }));
    expect(screen.getByRole('group', { name: en.v2.topup.netFaceLabel })).toBeVisible();
    expect(wallet.deposit).not.toHaveBeenCalled();
    expect(wallet.send).not.toHaveBeenCalled();
  });

  it('opens the receiving wallet without Phantom directly on Receive', () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    renderApp({ wallet: fakeWallet(), depositSigner: null }, null);
    expect(screen.getByRole('button', { name: a.tabReceive })).toHaveAttribute('aria-current', 'true');
    expect(screen.queryByRole('button', { name: a.tabTopUp })).toBeNull();
    expect(screen.getByText(en.v2.request.title)).toBeVisible();
  });

  it('shows only ready notes in this pool as the envelope balance', () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const wallet = fakeWallet({ ready: SOL });
    const balance = wallet.balance();
    vi.mocked(wallet.balance).mockReturnValue({ ...balance, v1: { ...balance.v1, lamports: 3n * SOL } });
    renderApp({ wallet, depositSigner: signer });
    const card = within(screen.getByTestId('v2-balance'));
    expect(card.getByText('1 SOL')).toBeVisible();
    expect(card.getByText(a.olderBalance.replace('{amount}', '3'))).toBeVisible();
  });

  it('preserves the inbox destination when opened with Phantom connected', () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    window.history.replaceState(null, '', '/app#received');
    renderApp({ wallet: fakeWallet(), depositSigner: signer });
    expect(screen.getByRole('button', { name: a.tabReceive })).toHaveAttribute('aria-current', 'true');
    expect(window.location.hash).toBe('');
  });

  it('separates a prepaid transfer fee from the face without rounding an older note', () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
    const wallet = fakeWallet({ ready: 1_990_650_000n });
    const balance = wallet.balance();
    vi.mocked(wallet.balance).mockReturnValue({ ...balance, v2: { ...balance.v2, readyFeeReserve: 650_000n } });
    renderApp({ wallet, depositSigner: signer });
    const card = within(screen.getByTestId('v2-balance'));
    expect(card.getByText('1.99 SOL')).toBeVisible();
    expect(card.getByText(a.firstSendReserve.replace('{reserve}', '0.00065'))).toBeVisible();
  });
});

describe('/app v2: the private balance and three tabs', () => {
  it('shows the private balance and Send and Receive, subscriptions parked (point 95), with no Shield or Top up tab', () => {
    const { container } = renderApp({ wallet: fakeWallet({ ready: 2n * SOL, maturing: [{ v: SOL / 2n, secondsLeft: 240 }] }), depositSigner: signer });
    expect(screen.getByTestId('v2-balance').textContent).toContain('2 SOL');
    expect(screen.getByTestId('v2-balance').textContent).toContain(a.balanceMaturing.replace('{amount}', '0.5').replace('{wait}', '4 min'));
    const tabs = [...container.querySelectorAll('.styx-app-tab')].map((b) => b.textContent);
    expect(tabs).toEqual([a.tabSend, a.tabReceive]);
    expect(screen.getByTestId('v2-subs-parked').textContent).toBe(a.subsParked);
    for (const gone of [en.pay.tabs.pool, en.v2.topup.amountLabel, en.v2.topup.button]) expect(container.textContent).not.toContain(gone);
    expect(container.textContent).not.toMatch(/\bv[12]\b/i);
  });

  it('fix/maturity-display: a maturing wait the wallet is not sure of is shown as a range of minutes', () => {
    renderApp({ wallet: fakeWallet({ ready: SOL, maturing: [{ v: SOL / 2n, secondsLeft: 240, secondsLeftMin: 100 } as { v: bigint; secondsLeft: number }] }), depositSigner: signer });
    expect(screen.getByTestId('v2-balance').textContent).toContain(a.balanceMaturing.replace('{amount}', '0.5').replace('{wait}', '2-4 min'));
  });

  it('with no core wired, says the balance is not connected in one line', () => {
    renderApp({ wallet: null, depositSigner: null });
    expect(screen.getByTestId('v2-balance').textContent).toContain(a.balanceOff);
  });

  it('Receive: the payment request, and the Styx address when the core has one', () => {
    renderApp({ wallet: fakeWallet({ address: 'styx1abc' }), depositSigner: null });
    fireEvent.click(screen.getByRole('button', { name: a.tabReceive }));
    expect(screen.getByText(en.v2.request.title)).toBeInTheDocument();
    expect(screen.getByText('styx1abc')).toBeInTheDocument();
  });

  // Point 95: subscriptions are parked, so there is no Subscriptions tab to click; kept for the day they come back.
  it.skip('Subscriptions: the subscriptions already held until v2 subscriptions are wired, then their flow', () => {
    const first = renderApp({ wallet: fakeWallet(), depositSigner: null });
    fireEvent.click(screen.getByRole('button', { name: a.tabSubs }));
    expect(screen.getByTestId('older-subs')).toBeInTheDocument();
    first.unmount();
    const Entry = ({ view }: { view: string }) => <div data-testid="subs-entry">{view}</div>;
    render(
      <SubscriptionsV2Context.Provider value={Entry}>
        <PayV2Context.Provider value={{ wallet: fakeWallet(), depositSigner: null }}>
          <AppV2 meta="m" owner={OWNER} connection={connection} signOne={null} token="SOL" walletButton={null} />
        </PayV2Context.Provider>
      </SubscriptionsV2Context.Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: a.tabSubs }));
    expect(screen.getByTestId('subs-entry').textContent).toBe('subscribe');
  });
});

describe('/app v2: Advanced in two buttons (founder 2026-10-04)', () => {
  async function openAdvanced() {
    const advanced = screen.getByTestId('v2-advanced') as HTMLDetailsElement;
    expect(advanced.open).toBe(false);
    expect(advanced.querySelector('[data-tools]')).toBeNull();
    advanced.open = true;
    fireEvent(advanced, new Event('toggle'));
    return { advanced, tools: await waitFor(() => advanced.querySelector('[data-tools]') as HTMLElement) };
  }

  it('is closed and mounts nothing until opened; then two rows, Find my funds and Restore with a code, one button each', async () => {
    renderApp({ wallet: fakeWallet(), depositSigner: null });
    const { advanced, tools } = await openAdvanced();
    const v = en.v2.advanced;
    const rows = [...tools.querySelectorAll('.styx-tool-row')];
    expect(rows.map((r) => r.querySelector('.styx-tool-title')!.textContent)).toEqual([v.findTitle, v.restoreTitle]);
    for (const row of rows) expect(row.querySelectorAll('button')).toHaveLength(1);
    expect(tools.textContent).toContain(v.findNote);
    expect(screen.getByLabelText(v.restoreTitle)).toBeInTheDocument();
    const p = en.pay.pool;
    for (const long of [p.payoutLede, p.payoutScope, p.payoutEmpty, p.howMuch, p.recoverEveryNote, p.checkPayoutsEveryNote]) expect(tools.textContent).not.toContain(long);
    // No unclaimed links (and none wired by this fake core): the row is not there at all.
    expect(advanced.querySelector('[data-testid="v2-unclaimed"]')).toBeNull();
    expect(advanced.querySelectorAll('button')).toHaveLength(2);
  });

  it("Look for my old v1 funds (founder 2026-10-15): the v1 scan runs on the user's click only, and the row says what it found", async () => {
    const find = vi.fn(async () => ({ count: 2, lamports: 1_100_000_000n }));
    renderApp({ wallet: fakeWallet(), depositSigner: null, v1Funds: { find } });
    const { advanced } = await openAdvanced();
    const v = en.v2.advanced;
    const row = within(advanced).getByTestId('v2-old-v1');
    expect(row.querySelector('.styx-tool-title')!.textContent).toBe(v.oldV1Title);
    expect(find).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(within(row).getByRole('button', { name: v.oldV1Find })));
    await waitFor(() => expect(screen.getByTestId('v2-old-v1-result').textContent).toBe(v.oldV1Found.replace('{count}', '2').replace('{amount}', '1.1')));
    expect(find).toHaveBeenCalledTimes(1);
    expect(v.oldV1Find).toBe('Look for my old v1 funds');
    expect(fr.v2.advanced.oldV1Find).toBe('Chercher mes anciens fonds v1');
    // founder pick 2026-10-15 (verify2 F3): the row says our site can see that this device searched, not what it found
    expect(row.querySelector('.styx-tool-note')!.textContent).toBe(v.oldV1Note);
    expect(v.oldV1Note).toContain('our site can see that this device searched, not what it found');
    expect(fr.v2.advanced.oldV1Note).toContain('notre site voit donc que cet appareil a cherché');
  });

  it('Look for my old v1 funds: nothing found, and a search that stops, are said plainly', async () => {
    const v = en.v2.advanced;
    const none = renderApp({ wallet: fakeWallet(), depositSigner: null, v1Funds: { find: async () => ({ count: 0, lamports: 0n }) } });
    let { advanced } = await openAdvanced();
    await act(async () => fireEvent.click(within(advanced).getByRole('button', { name: v.oldV1Find })));
    await waitFor(() => expect(screen.getByTestId('v2-old-v1-result').textContent).toBe(v.oldV1None));
    none.unmount();
    renderApp({ wallet: fakeWallet(), depositSigner: null, v1Funds: { find: async () => { throw new Error('worker gone'); } } });
    ({ advanced } = await openAdvanced());
    await act(async () => fireEvent.click(within(advanced).getByRole('button', { name: v.oldV1Find })));
    await waitFor(() => expect(within(advanced).getByText(v.oldV1Failed)).toBeInTheDocument());
    expect(within(advanced).getByRole('button', { name: v.oldV1Find })).not.toBeDisabled();
  });

  it('Find my funds runs the every-note recover and the every-note payout check, then one summary', async () => {
    recoverStuckFunds.mockClear();
    renderApp({ wallet: fakeWallet(), depositSigner: null });
    const { tools } = await openAdvanced();
    await act(async () => fireEvent.click(within(tools).getByRole('button', { name: en.v2.advanced.find })));
    await waitFor(() => expect(screen.getByTestId('v2-find-summary')).toBeInTheDocument());
    // Every pool searched, every note's key read: the default check is inside it.
    expect(recoverStuckFunds).toHaveBeenCalled();
    for (const call of recoverStuckFunds.mock.calls) expect(call[5]).toEqual({ everyNote: true });
    expect(screen.getByTestId('v2-find-summary').textContent).toContain(en.pay.pool.recoverNothing);
    // The payout check ran too: this test wallet cannot sign a message, so it says so below and the summary does not
    // claim that nothing is waiting.
    expect(tools.textContent).toContain(en.pay.pool.errCannotSignMsgPayout);
    expect(screen.getByTestId('v2-find-summary').textContent).not.toContain(en.v2.advanced.noPayouts);
  });
});

describe('privacy-2026-11 fix 11 (plan review P7): the older pools ask their own signature', () => {
  const v = en.v2.advanced;
  function renderNoIdentity(value: PayV2Value, v1Identity: () => Promise<string | null>, meta: string | null = null) {
    return render(
      <PayV2Context.Provider value={value}>
        <AppV2 meta={meta} v1Identity={v1Identity} owner={OWNER} connection={connection} signOne={null} token="SOL" walletButton={null} />
      </PayV2Context.Provider>,
    );
  }
  function open() {
    const advanced = screen.getByTestId('v2-advanced') as HTMLDetailsElement;
    advanced.open = true;
    fireEvent(advanced, new Event('toggle'));
    return advanced;
  }

  it('no v1 identity: one row asks it for the older pools; their tools mount only once it is given', async () => {
    const v1Identity = vi.fn(async () => 'meta-1');
    const r = renderNoIdentity({ wallet: fakeWallet(), depositSigner: null }, v1Identity);
    const advanced = open();
    const row = await waitFor(() => within(advanced).getByTestId('v2-older-pools-sign'));
    expect(row.querySelector('.styx-tool-title')!.textContent).toBe(v.oldToolsTitle);
    expect(row.textContent).toContain(v.oldToolsNote);
    expect(advanced.querySelector('[data-tools]')).toBeNull();
    expect(v1Identity).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(within(row).getByRole('button', { name: v.oldToolsSign })));
    expect(v1Identity).toHaveBeenCalledTimes(1);
    // PayApp hands the identity back as `meta`: the tools of the older pools mount
    r.rerender(
      <PayV2Context.Provider value={{ wallet: fakeWallet(), depositSigner: null }}>
        <AppV2 meta="meta-1" v1Identity={v1Identity} owner={OWNER} connection={connection} signOne={null} token="SOL" walletButton={null} />
      </PayV2Context.Provider>,
    );
    await waitFor(() => expect(advanced.querySelector('[data-tools]')).not.toBeNull());
    expect(within(advanced).queryByTestId('v2-older-pools-sign')).toBeNull();
  });

  it('the signature refused: the row says nothing was read, and can ask again', async () => {
    const v1Identity = vi.fn(async () => null);
    renderNoIdentity({ wallet: fakeWallet(), depositSigner: null }, v1Identity);
    const advanced = open();
    const row = await waitFor(() => within(advanced).getByTestId('v2-older-pools-sign'));
    await act(async () => fireEvent.click(within(row).getByRole('button', { name: v.oldToolsSign })));
    await waitFor(() => expect(within(row).getByText(v.oldToolsRefused)).toBeInTheDocument());
    expect(within(row).getByRole('button', { name: v.oldToolsSign })).not.toBeDisabled();
  });

  it('"Look for my old v1 funds" says first that it asks a signature; refused, it says nothing was searched', async () => {
    const find = vi.fn(async () => {
      throw Object.assign(new Error('not given'), { code: 'v1-identity' });
    });
    renderNoIdentity({ wallet: fakeWallet(), depositSigner: null, v1Funds: { find } }, async () => null);
    const advanced = open();
    const row = await waitFor(() => within(advanced).getByTestId('v2-old-v1'));
    expect(within(row).getByTestId('v2-old-v1-sign').textContent).toBe(v.oldV1Sign);
    await act(async () => fireEvent.click(within(row).getByRole('button', { name: v.oldV1Find })));
    await waitFor(() => expect(within(row).getByTestId('v2-old-v1-refused').textContent).toBe(v.oldV1Refused));
    expect(within(row).queryByText(v.oldV1Failed)).toBeNull();
  });

  it('with the v1 identity already given, no signature line', async () => {
    renderNoIdentity({ wallet: fakeWallet(), depositSigner: null, v1Funds: { find: async () => ({ count: 0, lamports: 0n }) } }, async () => 'm', 'meta-1');
    const advanced = open();
    const row = await waitFor(() => within(advanced).getByTestId('v2-old-v1'));
    expect(within(row).queryByTestId('v2-old-v1-sign')).toBeNull();
  });

  it('the new lines say the signature moves no funds and to sign only on this site, in both locales, no dashes', () => {
    for (const k of ['oldV1Sign', 'oldToolsNote'] as const) {
      expect(en.v2.advanced[k]).toContain('It moves no funds.');
      expect(en.v2.advanced[k]).toContain('Sign only on this site');
      expect(fr.v2.advanced[k]).toContain('Aucun fonds ne bouge.');
      expect(fr.v2.advanced[k]).toContain('Signez seulement sur ce site');
    }
    for (const d of [en, fr])
      for (const k of ['oldV1Sign', 'oldV1Refused', 'oldToolsTitle', 'oldToolsNote', 'oldToolsSign', 'oldToolsRefused'] as const) expect(d.v2.advanced[k], k).not.toMatch(/[—–]/);
  });
});

describe('/app v2: the scheduled send', () => {
  async function typePayment(amount: string) {
    fireEvent.change(screen.getByLabelText(en.v2.send.amountLabel), { target: { value: amount } });
    fireEvent.change(screen.getByLabelText(en.v2.send.toLabel), { target: { value: ADDRESS } });
  }

  it('above the private balance: says what is missing, deposits it, waits for the guard with the expected wait, then sends', async () => {
    const wallet = fakeWallet({ ready: SOL / 2n, guards: [HOLD, SEND] });
    renderApp({ wallet, depositSigner: signer });
    await typePayment('1');
    // 1 SOL + 0.005 fee - 0.5 ready = 0.505 SOL short; one VJS spends at most two notes, so the core plans ONE 1 SOL
    // door next to the 0.5 SOL note (0.5 + 0.005 would make three notes no VJS can spend), and the screen says so.
    expect(screen.getByTestId('v2-schedule-short').textContent).toBe(en.v2.schedule.short.replace('{missing}', '0.505').replace('{deposit}', '1'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(wallet.planPayment).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: en.v2.schedule.button })));
    await waitFor(() => expect(screen.getByTestId('v2-schedule-state').textContent).toContain(en.v2.schedule.waiting.replace('{wait}', '10 min')));
    expect(wallet.deposit.mock.calls.map((c) => c[0])).toEqual([SOL]);
    expect(wallet.send).not.toHaveBeenCalled();
    expect(screen.getByTestId('v2-schedule-cancel')).toBeInTheDocument();
    expect(screen.getByText(en.v2.schedule.keepOpen)).toBeInTheDocument();
    await act(async () => wallet.emit());
    await waitFor(() => expect(screen.getByText(en.v2.send.sentBody.replace('{slot}', '777'))).toBeInTheDocument());
    expect(wallet.send).toHaveBeenCalledTimes(1);
    expect(wallet.send.mock.calls[0][1]).toEqual({ mode: 'immediate' });
  });

  it('short but what is maturing covers it: the send is scheduled to wait, with no deposit and no error (2026-10-16)', async () => {
    // 1 SOL + 0.005 fee against 0.5 SOL ready and 1 SOL maturing: nothing is missing, so nothing is deposited; the send
    // waits for the maturing note instead of failing with a deposit error (topUp is null when nothing is missing)
    const wallet = fakeWallet({ ready: SOL / 2n, maturing: [{ v: SOL, secondsLeft: 240 }], guards: [HOLD, SEND] });
    renderApp({ wallet, depositSigner: signer });
    await typePayment('1');
    expect(screen.getByTestId('v2-schedule-short').textContent).toBe(en.v2.schedule.maturing);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: en.v2.schedule.button })));
    await waitFor(() => expect(screen.getByTestId('v2-schedule-state')).toBeInTheDocument());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(wallet.deposit).not.toHaveBeenCalled();
    expect(wallet.send).not.toHaveBeenCalled();
    await act(async () => wallet.emit());
    await waitFor(() => expect(wallet.send).toHaveBeenCalledTimes(1));
    expect(wallet.deposit).not.toHaveBeenCalled();
  });

  it('a discreet verdict: the scheduled send goes out in discreet mode, never immediate (verify:integrate r1, mutant S2)', async () => {
    const DISCREET: GuardVerdict = { verdict: 'discreet', crowd: 22, threshold: 20, reasons: [], waitSeconds: 120, youngNote: false };
    const wallet = fakeWallet({ ready: 0n, guards: [HOLD, DISCREET] });
    renderApp({ wallet, depositSigner: signer });
    await typePayment('0.2');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: en.v2.schedule.button })));
    await waitFor(() => expect(screen.getByTestId('v2-schedule-state')).toBeInTheDocument());
    expect(wallet.send).not.toHaveBeenCalled();
    await act(async () => wallet.emit());
    await waitFor(() => expect(wallet.send).toHaveBeenCalledTimes(1));
    expect(wallet.send.mock.calls[0][1]).toEqual({ mode: 'discreet' });
  });

  it('cancel while it waits: nothing is sent and the deposit stays in the private balance', async () => {
    const wallet = fakeWallet({ ready: 0n, guards: [HOLD] });
    renderApp({ wallet, depositSigner: signer });
    await typePayment('0.2');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: en.v2.schedule.button })));
    await waitFor(() => expect(screen.getByTestId('v2-schedule-cancel')).toBeInTheDocument());
    await act(async () => fireEvent.click(screen.getByTestId('v2-schedule-cancel')));
    await waitFor(() => expect(screen.getByTestId('v2-schedule-cancelled').textContent).toBe(en.v2.schedule.cancelled));
    expect(wallet.send).not.toHaveBeenCalled();
    expect(wallet.prepare).not.toHaveBeenCalled();
  });

  it('with no deposit signer, the classic refusal stays: nothing is scheduled', async () => {
    renderApp({ wallet: fakeWallet({ ready: 0n }), depositSigner: null });
    await typePayment('1');
    expect(screen.getByRole('alert').textContent).toBe(en.v2.send.overBalance);
    expect(screen.queryByRole('button', { name: en.v2.schedule.button })).toBeNull();
  });

  it('rounds what is missing up to the smallest door and counts what is still maturing', () => {
    expect(missingFor({ amount: SOL, fee: 5_000_000n, ready: 0n, maturing: 0n })).toBe(1_005_000_000n);
    expect(missingFor({ amount: 1_000_000_001n, fee: 0n, ready: 0n, maturing: 0n })).toBe(1_005_000_000n);
    expect(missingFor({ amount: SOL, fee: 5_000_000n, ready: SOL / 2n, maturing: SOL })).toBe(0n);
  });
});

describe('/app v2: the words', () => {
  it('one short line per element, in both locales, never v1 or v2', () => {
    for (const dict of [en, fr]) {
      for (const block of [dict.v2.app, dict.v2.schedule, dict.v2.advanced, dict.v2.send]) {
        for (const [k, s] of Object.entries(block)) {
          expect(s, k).not.toMatch(/\n/);
          expect(s.length, k).toBeLessThanOrEqual(160);
          // founder pick 2026-10-15: the one button that runs the v1 pool scan is named "Look for my old v1 funds"
          if (k !== 'oldV1Find') expect(s, k).not.toMatch(/\bv[12]\b/i);
          expect(s, k).not.toMatch(/unlinkab|untraceab|impossible|anonym/i);
        }
      }
    }
    expect(within(document.body).queryByText(/v2/)).toBeNull();
  });
});

describe('/app v2: send by link, copy the Styx address (founder 2026-10-04)', () => {
  const s = en.v2.send;
  function mockClipboard() {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    return writeText;
  }
  /** A Solana address is a direct payment until "Send a payment link instead" is pressed (then no recipient: a bearer link). */
  async function typeByLink(amount: string, to: string) {
    fireEvent.change(screen.getByLabelText(s.amountLabel), { target: { value: amount } });
    fireEvent.change(screen.getByLabelText(s.toLabel), { target: { value: to } });
    fireEvent.click(screen.getByRole('button', { name: s.linkInstead }));
  }

  it('pays by a bearer link (WP10e point 63: no payee key), with the warning before the send, then shows the link with Copy and one warning line', async () => {
    const writeText = mockClipboard();
    const wallet = fakeWallet({ ready: 2n * SOL });
    wallet.send.mockResolvedValueOnce({ planId: 'pay:1', attempts: 1, slot: 9n, claimLink: 'styx-claim:AbC' });
    const { container } = renderApp({ wallet, depositSigner: signer });
    await typeByLink('0.3', ADDRESS);
    expect(screen.getByTestId('v2-detected').textContent).toBe(s.detectLink);
    expect(screen.getByTestId('v2-link-before').textContent).toBe(s.linkBefore);
    await waitFor(() => expect(wallet.planPayment).toHaveBeenCalled());
    expect((wallet.planPayment as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0].to).toEqual({ kind: 'claim' });
    expect(screen.queryByText(s.toAddress)).toBeNull();
    const button = screen.getAllByRole('button', { name: s.button }).find((b) => b.className.includes('btn-primary'))!;
    await waitFor(() => expect(button).not.toBeDisabled());
    await act(async () => fireEvent.click(button));
    const card = await screen.findByTestId('v2-claim-link');
    // The card shows the /claim URL (the payment after the #); the raw link stays reachable behind its fold.
    const url = `${window.location.origin}/claim#styx-claim:AbC`;
    expect(screen.getByTestId('v2-claim-url').textContent).toBe(url);
    expect(screen.getByTestId('v2-claim-raw').textContent).toBe('styx-claim:AbC');
    expect(card.textContent).toContain(s.linkWarn);
    await act(async () => fireEvent.click(within(card).getByRole('button', { name: a.copy })));
    expect(writeText).toHaveBeenCalledWith(url);
    expect(within(card).getByRole('button', { name: a.copied })).toBeInTheDocument();
    // Share without the Web Share API: the ready message is copied, with the URL and no amount.
    await act(async () => fireEvent.click(within(card).getByRole('button', { name: s.share })));
    const message = s.shareMessage.replace('{url}', url);
    expect(writeText).toHaveBeenLastCalledWith(message);
    expect(message).not.toContain('0.3');
    expect(within(card).getByText(s.shareCopied)).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/\bv[12]\b/i);
  });

  it('Share uses the Web Share API where the browser has it, with the same message', async () => {
    mockClipboard();
    const shareFn = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'share', { value: shareFn, configurable: true });
    const wallet = fakeWallet({ ready: 2n * SOL });
    wallet.send.mockResolvedValueOnce({ planId: 'pay:1', attempts: 1, slot: 9n, claimLink: 'styx-claim:Web' });
    renderApp({ wallet, depositSigner: signer });
    await typeByLink('0.3', ADDRESS);
    const button = screen.getAllByRole('button', { name: s.button }).find((b) => b.className.includes('btn-primary'))!;
    await waitFor(() => expect(button).not.toBeDisabled());
    await act(async () => fireEvent.click(button));
    const card = await screen.findByTestId('v2-claim-link');
    await act(async () => fireEvent.click(within(card).getByRole('button', { name: s.share })));
    expect(shareFn).toHaveBeenCalledWith({ text: s.shareMessage.replace('{url}', `${window.location.origin}/claim#styx-claim:Web`) });
    Reflect.deleteProperty(navigator, 'share');
  });


  it('by link above the balance: the scheduled send carries the claim and shows the link when it leaves', async () => {
    mockClipboard();
    const wallet = fakeWallet({ ready: 0n, guards: [SEND] });
    wallet.send.mockResolvedValueOnce({ planId: 'pay:1', attempts: 1, slot: 9n, claimLink: 'styx-claim:Sch' });
    renderApp({ wallet, depositSigner: signer });
    await typeByLink('0.2', ADDRESS);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: en.v2.schedule.button })));
    await screen.findByTestId('v2-claim-link');
    expect(screen.getByTestId('v2-claim-url').textContent).toContain('/claim#styx-claim:Sch');
    expect((wallet.planPayment as ReturnType<typeof vi.fn>).mock.calls[0][0].to).toEqual({ kind: 'claim' });
  });

  it('Receive: the Styx address has a Copy button (its clickable link since 2026-10-07)', async () => {
    const writeText = mockClipboard();
    renderApp({ wallet: fakeWallet({ address: 'styx1abc' }), depositSigner: null });
    fireEvent.click(screen.getByRole('button', { name: a.tabReceive }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: a.copy })));
    expect(writeText).toHaveBeenCalledWith('http://localhost:3000/pay#address=styx1abc');
    expect(screen.getByRole('button', { name: a.copied })).toBeInTheDocument();
  });

  it('the new lines are one line each, in both locales', () => {
    for (const dict of [en, fr]) {
      for (const k of ['detectRequest', 'detectAddress', 'detectLink', 'linkInstead', 'linkBack', 'toInvalid', 'linkTitle', 'linkWarn', 'linkBefore'] as const) {
        expect(dict.v2.send[k].length, k).toBeLessThanOrEqual(160);
        expect(dict.v2.send[k], k).not.toMatch(/\bv[12]\b/);
      }
    }
    // WP10e point 63: a payment link (a bearer link), no longer bound to an address
    expect(fr.v2.send.linkInstead).toBe('Envoyer plutôt un lien de paiement');
    expect(fr.v2.send.linkBack).toBe('Revenir à un destinataire');
    expect(fr.v2.send.toInvalid).toBe('Adresse ou demande non reconnue.');
    expect(en.v2.send.linkInstead).toBe('Send a payment link instead');
  });
});

describe('/app v2: a claim link opened as /app#claim=...', () => {
  it('lands on Receive with the link in the claim spot, and drops the fragment from the address bar', () => {
    const b = new Uint8Array(273);
    b[0] = 1;
    new DataView(b.buffer).setBigUint64(1, 400_000_000n, true);
    const link = `styx-claim:${Buffer.from(b).toString('base64url')}`;
    window.history.replaceState(null, '', `/app#claim=${encodeURIComponent(link)}`);
    renderApp({ wallet: fakeWallet(), depositSigner: null });
    expect(document.querySelector('.styx-app-tab[data-active="true"]')!.textContent).toBe(a.tabReceive);
    expect((screen.getByLabelText(en.v2.claim.label) as HTMLInputElement).value).toBe(link);
    expect(window.location.hash).toBe('');
  });
});

describe('/app v2: an SDK frame payment opened here (team lead 2026-10-17: the page kept the frame from paying)', () => {
  const REQUEST = (() => {
    const raw = Uint8Array.from({ length: 233 }, (_, i) => (i === 0 ? 1 : 7));
    raw.fill(0, 217, 225);
    return Buffer.from(raw).toString('base64url');
  })();
  it('#intent=link: Send opens as a claim link with the amount; the fragment leaves the address bar', () => {
    window.history.replaceState(null, '', '/app#intent=link&amount=0.25');
    renderApp({ wallet: fakeWallet({ ready: 2n * SOL }), depositSigner: signer });
    expect(screen.getByTestId('v2-detected').textContent).toBe(en.v2.send.detectLink);
    expect((screen.getByLabelText(en.v2.send.amountLabel) as HTMLInputElement).value).toBe('0.25');
    expect(window.location.hash).toBe('');
  });
  it('#intent=send: Send opens to the Styx request with the amount; a damaged intent opens Send empty', () => {
    window.history.replaceState(null, '', `/app#intent=send&amount=0.25&to=${REQUEST}`);
    const r = renderApp({ wallet: fakeWallet({ ready: 2n * SOL }), depositSigner: signer });
    expect((screen.getByLabelText(en.v2.send.toLabel) as HTMLInputElement).value).toBe(REQUEST);
    expect((screen.getByLabelText(en.v2.send.amountLabel) as HTMLInputElement).value).toBe('0.25');
    expect(window.location.hash).toBe('');
    r.unmount();
    window.history.replaceState(null, '', '/app#intent=link&amount=0.25&to=x');
    renderApp({ wallet: fakeWallet({ ready: 2n * SOL }), depositSigner: signer });
    expect((screen.getByLabelText(en.v2.send.amountLabel) as HTMLInputElement).value).toBe('');
    expect(screen.queryByTestId('v2-detected')).toBeNull();
  });
});

describe('/app v2: tidier send and receive (founder polish 2026-10-04)', () => {
  // An open request (no amount named), so any amount typed can pay it.
  const REQUEST = (() => {
    const raw = Uint8Array.from({ length: 233 }, (_, i) => (i === 0 ? 1 : 7));
    raw.fill(0, 217, 225);
    return Buffer.from(raw).toString('base64url');
  })();
  const typeTo = (to: string) => fireEvent.change(screen.getByLabelText(en.v2.send.toLabel), { target: { value: to } });

  it('Send detects a Styx request: one dim line, a private payment, no refundable-link option', async () => {
    const wallet = fakeWallet({ ready: 2n * SOL });
    renderApp({ wallet, depositSigner: signer });
    fireEvent.change(screen.getByLabelText(en.v2.send.amountLabel), { target: { value: '0.3' } });
    typeTo(REQUEST);
    expect(screen.getByTestId('v2-detected').textContent).toBe(en.v2.send.detectRequest);
    expect(screen.queryByRole('button', { name: en.v2.send.linkInstead })).toBeNull();
    expect(screen.queryByText(en.v2.send.toAddress)).toBeNull();
    await waitFor(() => expect(wallet.planPayment).toHaveBeenCalled());
    expect((wallet.planPayment as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0].to).toEqual({ kind: 'request', text: REQUEST });
  });

  it('Send detects a Solana address: a direct payment by default, the public line, and the discreet link option', async () => {
    const wallet = fakeWallet({ ready: 2n * SOL });
    renderApp({ wallet, depositSigner: signer });
    fireEvent.change(screen.getByLabelText(en.v2.send.amountLabel), { target: { value: '0.3' } });
    typeTo(ADDRESS);
    expect(screen.getByTestId('v2-detected').textContent).toBe(en.v2.send.detectAddress);
    expect(screen.getByText(en.v2.send.toAddress)).toBeInTheDocument();
    await waitFor(() => expect(wallet.planPayment).toHaveBeenCalled());
    expect((wallet.planPayment as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0].to).toEqual({ kind: 'address', address: ADDRESS });
    // The payment link, then back to the direct payment.
    fireEvent.click(screen.getByRole('button', { name: en.v2.send.linkInstead }));
    expect(screen.getByTestId('v2-detected').textContent).toBe(en.v2.send.detectLink);
    expect(screen.queryByText(en.v2.send.toAddress)).toBeNull();
    await waitFor(() => expect((wallet.planPayment as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0].to).toEqual({ kind: 'claim' }));
    fireEvent.click(screen.getByRole('button', { name: en.v2.send.linkBack }));
    expect(screen.getByTestId('v2-detected').textContent).toBe(en.v2.send.detectAddress);
    await waitFor(() => expect((wallet.planPayment as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0].to).toEqual({ kind: 'address', address: ADDRESS }));
  });

  it('Send: anything else is not recognised, in one line, and nothing can be sent', () => {
    const wallet = fakeWallet({ ready: 2n * SOL });
    renderApp({ wallet, depositSigner: signer });
    fireEvent.change(screen.getByLabelText(en.v2.send.amountLabel), { target: { value: '0.3' } });
    typeTo('hello there');
    expect(screen.getByRole('alert').textContent).toBe(en.v2.send.toInvalid);
    expect(screen.queryByTestId('v2-detected')).toBeNull();
    expect(screen.queryByRole('button', { name: en.v2.send.linkInstead })).toBeNull();
    expect(wallet.planPayment).not.toHaveBeenCalled();
    const send = screen.getAllByRole('button', { name: en.v2.send.button }).find((b) => b.className.includes('btn-primary'))!;
    expect(send).toBeDisabled();
  });

  it('a link does not carry over to a request pasted next: link mode has no recipient field, and Back restores it (WP10e)', () => {
    renderApp({ wallet: fakeWallet({ ready: 2n * SOL }), depositSigner: signer });
    typeTo(ADDRESS);
    fireEvent.click(screen.getByRole('button', { name: en.v2.send.linkInstead }));
    expect(screen.queryByLabelText(en.v2.send.toLabel)).toBeNull();
    expect(screen.getByTestId('v2-detected').textContent).toBe(en.v2.send.detectLink);
    fireEvent.click(screen.getByRole('button', { name: en.v2.send.linkBack }));
    typeTo(REQUEST);
    expect(screen.getByTestId('v2-detected').textContent).toBe(en.v2.send.detectRequest);
  });

  it('Receive: two cards side by side, one notice at the top of the tab, not in each card', () => {
    const { container } = renderApp({ wallet: fakeWallet(), depositSigner: null });
    fireEvent.click(screen.getByRole('button', { name: a.tabReceive }));
    const grid = container.querySelector('.styx-receive-grid')!;
    expect(grid.children).toHaveLength(2);
    expect(within(grid.children[0] as HTMLElement).getByText(en.v2.request.title)).toBeInTheDocument();
    expect(within(grid.children[1] as HTMLElement).getByText(en.v2.claim.title)).toBeInTheDocument();
    // This fake core has no claim(): the notice is said once, above the cards.
    expect(screen.getAllByText(en.v2.claim.notConnected)).toHaveLength(1);
    expect(grid.textContent).not.toContain(en.v2.claim.notConnected);
  });

  it('Receive with no core at all: one notice, and neither card repeats it', () => {
    const { container } = renderApp({ wallet: null, depositSigner: null });
    fireEvent.click(screen.getByRole('button', { name: a.tabReceive }));
    expect(screen.getByTestId('v2-receive-off').textContent).toBe(a.receiveOff);
    const grid = container.querySelector('.styx-receive-grid')!;
    expect(grid.textContent).not.toContain(en.v2.request.notConnected);
  });

  it('Ask for a payment: amount optional, "Create the request", then the request with Copy and its QR', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderApp({ wallet: fakeWallet(), depositSigner: null });
    fireEvent.click(screen.getByRole('button', { name: a.tabReceive }));
    expect((screen.getByLabelText(en.v2.request.amountLabel) as HTMLInputElement).placeholder).toBe(en.v2.request.placeholder);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: en.v2.request.button })));
    expect(screen.getByTestId('v2-request-qr')).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: en.v2.request.copy })));
    // the clickable link since 2026-10-07; the raw text is folded under it (ShareLinks.test.tsx)
    expect(writeText).toHaveBeenCalledWith(`http://localhost:3000/pay#request=${'x'.repeat(311)}`);
    expect(fr.v2.request.button).toBe('Créer la demande');
  });
});

describe('/app v2: Send and Subscriptions match Receive (founder 2026-10-04)', () => {
  it('Send is one card with the same header style as the Receive cards', () => {
    renderApp({ wallet: fakeWallet({ ready: SOL }), depositSigner: signer });
    const card = screen.getByTestId('v2-send-card');
    expect(card.className).toContain('card');
    const title = card.querySelector('.font-display')!;
    expect(title.textContent).toBe(en.v2.send.title);
    expect(within(card).getByLabelText(en.v2.send.amountLabel)).toBeInTheDocument();
    expect(within(card).getByLabelText(en.v2.send.toLabel)).toBeInTheDocument();
    expect(fr.v2.send.title).toBe('Envoyer un paiement');
  });

  it.skip('Subscriptions: the notice once at the top, then the compact panel (parked, point 95)', () => {
    renderApp({ wallet: fakeWallet(), depositSigner: null });
    fireEvent.click(screen.getByRole('button', { name: a.tabSubs }));
    expect(screen.getByTestId('v2-subs-off').textContent).toBe(a.subsOff);
    expect(screen.getAllByText(a.subsOff)).toHaveLength(1);
    expect(screen.getByTestId('older-subs').getAttribute('data-compact')).toBe('true');
  });
});

describe('/app v2: a private balance not set up or locked on this device (hotfix 2026-10-07)', () => {
  const u = en.v2.setup;
  // The live adapter (lib/v2/live/adapter.ts): balance() throws until the vault is open, and the core refuses a
  // request before it (need(vault, 'request'), a plain Error with no code); 'ready' once the backup is written.
  function gated(state: 'none' | 'locked') {
    let st: 'none' | 'locked' | 'ready' = state;
    const base = fakeWallet({ ready: 2n * SOL });
    const wallet = {
      ...base,
      balance: vi.fn(() => {
        if (st !== 'ready') throw new Error('locked');
        return base.balance();
      }),
      createRequest: vi.fn(async () => {
        if (st !== 'ready') throw new Error('request: unlock the wallet first');
        return { id: 'r', text: 'REQ-TEXT' };
      }),
    } as unknown as StyxWalletView & { createRequest: ReturnType<typeof vi.fn> };
    const setup = {
      state: () => st,
      media: () => [{ id: 'file', kind: 'local' as const, label: 'A file on this computer' }],
      create: vi.fn(async () => ({ words: Array.from({ length: 24 }, (_, i) => `word${i + 1}`) })),
      writeBackup: vi.fn(async () => {
        st = 'ready';
      }),
      unlock: vi.fn(async () => {
        st = 'ready';
      }),
    };
    return { wallet, setup };
  }

  it('not set up: the balance card says so in plain words with a button to set it up, not "not connected"', async () => {
    const { wallet, setup } = gated('none');
    renderApp({ wallet, depositSigner: null, setup });
    const card = screen.getByTestId('v2-balance');
    expect(card.textContent).toContain(a.balanceNone);
    expect(card.textContent).not.toContain(a.balanceOff);
    fireEvent.click(within(card).getByRole('button', { name: a.balanceSetup }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain(u.wordsBody);
    // the backup file is sealed: one line says it looks unreadable on purpose and restores only with the 24 words
    expect(dialog.textContent).toContain(u.fileNote);
    fireEvent.click(screen.getByLabelText(u.lossAck));
    fireEvent.click(screen.getByRole('button', { name: u.create }));
    await screen.findByText('word1');
    fireEvent.click(screen.getByLabelText(u.wordsAck));
    fireEvent.click(screen.getByRole('button', { name: u.finish }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByTestId('v2-balance').textContent).toContain('2 SOL');
    expect(screen.getByTestId('v2-balance').textContent).not.toContain(a.balanceNone);
  });

  it('locked: the balance card says it is locked, with an Unlock button that opens the unlock dialog', async () => {
    const { wallet, setup } = gated('locked');
    renderApp({ wallet, depositSigner: null, setup });
    const card = screen.getByTestId('v2-balance');
    expect(card.textContent).toContain(a.balanceLocked);
    expect(card.textContent).not.toContain(a.balanceOff);
    fireEvent.click(within(card).getByRole('button', { name: a.balanceUnlock }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain(u.unlockTitle);
    fireEvent.click(within(dialog).getByRole('button', { name: u.unlock }));
    await waitFor(() => expect(screen.getByTestId('v2-balance').textContent).toContain('2 SOL'));
  });

  it('Receive, "Create the request" with 10 SOL on a fresh device: the setup dialog, then the request, never the generic error', async () => {
    const { wallet, setup } = gated('none');
    renderApp({ wallet, depositSigner: null, setup });
    fireEvent.click(screen.getByRole('button', { name: a.tabReceive }));
    fireEvent.change(screen.getByLabelText(en.v2.request.amountLabel), { target: { value: '10' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: en.v2.request.button })));
    await screen.findByRole('dialog');
    expect(wallet.createRequest).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText(u.lossAck));
    fireEvent.click(screen.getByRole('button', { name: u.create }));
    await screen.findByText('word1');
    fireEvent.click(screen.getByLabelText(u.wordsAck));
    fireEvent.click(screen.getByRole('button', { name: u.finish }));
    expect(await screen.findByText('REQ-TEXT')).toBeInTheDocument();
    expect(wallet.createRequest).toHaveBeenCalledWith({ amountLamports: 10n * SOL });
    expect(document.body.textContent).not.toContain(en.v2.errors.requestGeneric);
  });

  it('the new lines exist in EN and FR, in plain words, with no dashes', () => {
    for (const dict of [en, fr]) {
      for (const k of ['balanceNone', 'balanceLocked', 'balanceSetup', 'balanceUnlock'] as const) {
        expect(dict.v2.app[k], k).toBeTruthy();
        expect(dict.v2.app[k], k).not.toMatch(/[\u2013\u2014]/);
      }
    }
    expect(fr.v2.app.balanceNone).not.toBe(en.v2.app.balanceNone);
  });
});

describe('/app v2: the first sync runs in the background (hotfix 2026-10-07)', () => {
  function syncing(view: Partial<SyncView>) {
    const base = fakeWallet({ ready: 2n * SOL });
    let st: SyncView = { phase: 'syncing', done: 0, total: null, startedAt: Date.now() - 12_000, everSynced: false, error: null, ...view };
    const resync = vi.fn(() => {
      st = { ...st, phase: 'syncing', error: null };
      base.emit('syncState');
    });
    const wallet = Object.assign(base, { syncState: () => st, resync });
    const set = (v: Partial<SyncView>) => act(() => {
      st = { ...st, ...v };
      base.emit('syncState');
    });
    return { wallet, resync, set };
  }

  it('before the first sync ends: one line with the progress and the time so far, not an amount', () => {
    const { wallet } = syncing({ done: 300, total: 1200 });
    renderApp({ wallet, depositSigner: null });
    const card = screen.getByTestId('v2-balance');
    expect(card.textContent).toContain(a.syncing.replace('{pct}', '25').replace('{elapsed}', '12 s'));
    expect(card.textContent).not.toContain('SOL');
  });

  it('before the mirror says how far it goes: the line with the time so far only', () => {
    const { wallet } = syncing({ total: null });
    renderApp({ wallet, depositSigner: null });
    expect(screen.getByTestId('v2-balance').textContent).toContain(a.syncingStart.replace('{elapsed}', '12 s'));
  });

  it('a failed first sync: the plain reason and Try again, which runs it again; never a spinner', () => {
    const { wallet, resync, set } = syncing({ phase: 'failed', error: 'network' });
    renderApp({ wallet, depositSigner: null });
    const card = screen.getByTestId('v2-balance');
    expect(card.textContent).toContain(a.syncFailedNetwork);
    fireEvent.click(within(card).getByRole('button', { name: a.syncRetry }));
    expect(resync).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('v2-balance').textContent).toContain(a.syncingStart.replace('{elapsed}', '12 s'));
    set({ phase: 'failed', error: 'check' });
    expect(screen.getByTestId('v2-balance').textContent).toContain(a.syncFailedCheck);
  });

  it('once synced: the amount; a later failure adds the plain line and Try again under it', () => {
    const { wallet, set } = syncing({ phase: 'synced', everSynced: true });
    renderApp({ wallet, depositSigner: null });
    expect(screen.getByTestId('v2-balance').textContent).toContain('2 SOL');
    set({ phase: 'failed', error: 'network' });
    const card = screen.getByTestId('v2-balance');
    expect(card.textContent).toContain('2 SOL');
    expect(card.textContent).toContain(a.syncFailedNetwork);
    expect(within(card).getByRole('button', { name: a.syncRetry })).toBeInTheDocument();
  });

  it('Send waits for the first sync (an unsynced balance would read as empty): no plan, one plain line; it plans once synced', () => {
    const { wallet, set } = syncing({ done: 10, total: 1200 });
    renderApp({ wallet, depositSigner: signer });
    fireEvent.change(screen.getByLabelText(en.v2.send.amountLabel), { target: { value: '0.5' } });
    fireEvent.change(screen.getByLabelText(en.v2.send.toLabel), { target: { value: ADDRESS } });
    expect(screen.getByText(en.v2.send.syncWait)).toBeInTheDocument();
    expect(wallet.planPayment).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: en.v2.schedule.button })).toBeNull();
    set({ phase: 'synced', everSynced: true, done: 1200 });
    expect(screen.queryByText(en.v2.send.syncWait)).toBeNull();
    expect(wallet.planPayment).toHaveBeenCalled();
  });

  it('the new lines exist in EN and FR, one line each, with no dashes', () => {
    for (const dict of [en, fr]) {
      for (const s of [dict.v2.app.syncing, dict.v2.app.syncingStart, dict.v2.app.syncFailedNetwork, dict.v2.app.syncFailedCheck, dict.v2.app.syncRetry, dict.v2.send.syncWait, dict.v2.setup.fileNote]) {
        expect(s).toBeTruthy();
        expect(s).not.toMatch(new RegExp(`[${String.fromCharCode(0x2013, 0x2014, 10)}]`));
        expect(s.length).toBeLessThanOrEqual(160);
      }
    }
    expect(en.v2.setup.fileNote).toMatch(/encrypted on purpose/);
    expect(en.v2.setup.fileNote).toMatch(/24 words/);
  });
});

describe('/app v2: value not in a checked backup is shown at once (phase 1c)', () => {
  function unbacked(lamports: bigint, medium: 'file' | 'download' | null) {
    const base = fakeWallet({ ready: 2n * SOL });
    const wallet = Object.assign(base, {
      balance: () => ({ ...(fakeWallet({ ready: 2n * SOL }).balance() as object), backup: { backedLamports: 0n, unbackedLamports: lamports, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: lamports > 0n, blockNewNotes: lamports > SOL } }),
    }) as unknown as StyxWalletView;
    const setup = {
      state: () => 'ready' as const, media: () => [], create: vi.fn(), writeBackup: vi.fn(), unlock: vi.fn(),
      backupMedium: () => medium, saveFreshBackup: vi.fn(async () => {}), checkBackup: vi.fn(async () => true),
    };
    return { wallet, setup };
  }

  it('a deposit landed and not in a checked backup yet: the card says how much and offers the fresh backup', async () => {
    const { wallet, setup } = unbacked(1_500_000_000n, 'download');
    renderApp({ wallet, depositSigner: null, setup });
    const card = screen.getByTestId('v2-balance');
    expect(card.textContent).toContain(en.v2.fresh.unbacked.replace('{amount}', '1.5'));
    fireEvent.click(within(card).getByRole('button', { name: en.v2.fresh.button }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
    await waitFor(() => expect(setup.saveFreshBackup).toHaveBeenCalled());
  });

  it('everything checked, or no backup medium at all: no line', () => {
    const a = unbacked(0n, 'download');
    const first = renderApp({ wallet: a.wallet, depositSigner: null, setup: a.setup });
    expect(screen.queryByText(en.v2.fresh.button)).toBeNull();
    first.unmount();
    const b = unbacked(1_500_000_000n, null);
    renderApp({ wallet: b.wallet, depositSigner: null, setup: b.setup });
    expect(screen.queryByText(en.v2.fresh.button)).toBeNull();
  });
});

describe('/app v2: opening the private balance (no "not connected" flash)', () => {
  it('while the balance opens: a neutral line, not "Not connected in this build", and no off notice on Receive', () => {
    renderApp({ wallet: null, depositSigner: null, opening: true });
    const card = screen.getByTestId('v2-balance');
    expect(card.textContent).toContain(a.opening);
    expect(card.textContent).not.toContain(a.balanceOff);
    fireEvent.click(screen.getByRole('button', { name: a.tabReceive }));
    expect(screen.queryByTestId('v2-receive-off')).toBeNull();
  });

  it('once it failed to open: the off line again', () => {
    renderApp({ wallet: null, depositSigner: null, opening: false });
    expect(screen.getByTestId('v2-balance').textContent).toContain(a.balanceOff);
    expect(fr.v2.app.opening).toBeTruthy();
  });
});
