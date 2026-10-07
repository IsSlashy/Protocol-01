import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Connection, PublicKey } from '@solana/web3.js';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import AppV2 from '@/components/pay/v2/AppV2';
import PayIntentNote from '@/components/pay/v2/PayIntentNote';
import UnclaimedLinks from '@/components/pay/v2/UnclaimedLinks';
import { PayV2Context, type PayV2Value } from '@/lib/pay-v2/wire';
import type { PaymentPlan, StyxWalletView } from '@/lib/pay-v2/core';
import { encodeRequest } from '../../../../../packages/pool-core/src/notes';
import { encodeStatic } from '../../../../../packages/pool-core/src/staticAddr';

/**
 * Clickable links (founder 2026-10-07 16:10), the /app half. A /pay link's "Connect wallet to pay" opens /app with the
 * payment in the fragment: once the wallet is connected Send opens filled in (the amount too for a fixed request) and
 * the payer only confirms; before that, the connect screen says what is being paid. And every place that hands out a
 * request, a Styx address or a claim link hands out its https link, with Copy and a QR of that link; the raw text
 * stays folded for Styx-to-Styx users.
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

const SOL = 1_000_000_000n;
const ORIGIN = 'http://localhost:3000';
const request = (amount: bigint) => encodeRequest({ version: 1, o: new Uint8Array(32).fill(3), S: new Uint8Array(184), amount, expiry: 0n });
const FIXED = request(5_000_000n);
const OPEN = request(0n);
const STATIC = encodeStatic({ d: 1, o: new Uint8Array(32).fill(7), pk: new Uint8Array(1_216).fill(9) });
const connection = { rpcEndpoint: 'https://fake.test', getBalance: async () => 0, getAccountInfo: async () => null, getMultipleAccountsInfo: async (k: unknown[]) => k.map(() => null) } as unknown as Connection;
const OWNER = { toBase58: () => '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU', equals: () => false } as unknown as PublicKey;
const s = en.v2.send;
const r = en.v2.request;
const a = en.v2.app;
const pp = en.v2.payPage;

function wallet(o: { address?: string; claimLink?: string; claimRefunds?: StyxWalletView['claimRefunds'] } = {}) {
  const w = {
    balance: () => ({
      totalLamports: 2n * SOL, v1: { notes: [], lamports: 0n }, v2: { ready: 2n * SOL, maturing: [], lamports: 2n * SOL },
      backup: { backedLamports: 0n, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false },
    }),
    poolParams: () => ({ F: 5_000_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10n * SOL, doors: [] }),
    planPayment: vi.fn((p: { to: PaymentPlan['to']; amountLamports: bigint }) => ({
      id: 'p', route: { route: 'v2' }, amount: p.amountLamports, to: p.to, fee: 5_000_000n, abandonLamports: 0n,
      guard: { verdict: 'send', crowd: 40, threshold: 20, reasons: [], waitSeconds: null, youngNote: false },
    }) as PaymentPlan),
    prepare: vi.fn(async (plan: PaymentPlan) => ({ plan, proofStartedAt: 1, cancel: vi.fn() })),
    send: vi.fn(async () => ({ planId: 'p', attempts: 1, slot: 9n, claimLink: o.claimLink })),
    createRequest: vi.fn(async () => ({ id: 'r', text: FIXED })),
    deposit: vi.fn(),
    address: o.address ? () => o.address! : undefined,
    claimRefunds: o.claimRefunds,
    refundClaim: o.claimRefunds ? vi.fn() : undefined,
    on: () => () => {},
  };
  return w as unknown as StyxWalletView & { planPayment: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn> };
}

function renderApp(value: PayV2Value) {
  return render(
    <PayV2Context.Provider value={value}>
      <AppV2 meta="m" owner={OWNER} connection={connection} signOne={null} token="SOL" walletButton={<button>wallet</button>} />
    </PayV2Context.Provider>,
  );
}

function mockClipboard() {
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  return writeText;
}

const qrValue = (testId: string) => within(screen.getByTestId(testId)).getByTestId('qr-code').getAttribute('data-value');

afterEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('/app opened from a /pay link: Send filled in, the payer only confirms', () => {
  it('a request with an amount: the recipient and the amount filled in, the plan made, Send ready; the fragment leaves the address bar', async () => {
    window.history.replaceState(null, '', `/app#request=${FIXED}`);
    const w = wallet();
    renderApp({ wallet: w, depositSigner: null });
    expect((screen.getByLabelText(s.toLabel) as HTMLInputElement).value).toBe(FIXED);
    expect((screen.getByLabelText(s.amountLabel) as HTMLInputElement).value).toBe('0.005');
    expect(screen.getByTestId('v2-detected').textContent).toBe(s.detectRequest);
    await waitFor(() => expect(w.planPayment).toHaveBeenCalledWith(expect.objectContaining({ to: { kind: 'request', text: FIXED }, amountLamports: 5_000_000n })));
    const send = screen.getAllByRole('button', { name: s.button }).find((b) => b.className.includes('btn-primary'))!;
    await waitFor(() => expect(send).not.toBeDisabled());
    expect(window.location.hash).toBe('');
    expect(window.location.pathname).toBe('/app');
  });

  it('an open request: the recipient filled in, the amount left to the payer', () => {
    window.history.replaceState(null, '', `/app#request=${OPEN}`);
    renderApp({ wallet: wallet(), depositSigner: null });
    expect((screen.getByLabelText(s.toLabel) as HTMLInputElement).value).toBe(OPEN);
    expect((screen.getByLabelText(s.amountLabel) as HTMLInputElement).value).toBe('');
  });

  it('a Styx address: the recipient filled in', () => {
    window.history.replaceState(null, '', `/app#address=${STATIC}`);
    renderApp({ wallet: wallet(), depositSigner: null });
    expect((screen.getByLabelText(s.toLabel) as HTMLInputElement).value).toBe(STATIC);
    expect(screen.getByTestId('v2-detected').textContent).toBe(s.detectStatic);
  });

  it('a damaged payment fills nothing in', () => {
    window.history.replaceState(null, '', `/app#request=${Buffer.from(new Uint8Array(233)).toString('base64url')}`);
    renderApp({ wallet: wallet(), depositSigner: null });
    expect((screen.getByLabelText(s.toLabel) as HTMLInputElement).value).toBe('');
  });

  it('before the wallet is connected, the connect screen says what is being paid', async () => {
    window.history.replaceState(null, '', `/app#request=${FIXED}`);
    const fixed = render(<PayIntentNote />);
    expect((await screen.findByTestId('v2-pay-intent')).textContent).toBe(pp.appFixed.replace('{amount}', '0.005'));
    fixed.unmount();
    window.history.replaceState(null, '', `/app#address=${STATIC}`);
    const addr = render(<PayIntentNote />);
    expect((await screen.findByTestId('v2-pay-intent')).textContent).toBe(pp.appAddress);
    addr.unmount();
    window.history.replaceState(null, '', '/app');
    const none = render(<PayIntentNote />);
    await act(async () => {});
    expect(none.container.innerHTML).toBe('');
  });
});

describe('sharing hands out the https link', () => {
  it('a request: the clickable link, Copy copies it, the QR is of it; the raw text folded under "Copy the raw text"', async () => {
    const writeText = mockClipboard();
    renderApp({ wallet: wallet(), depositSigner: null });
    fireEvent.click(screen.getByRole('button', { name: a.tabReceive }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: r.button })));
    const url = `${ORIGIN}/pay#request=${FIXED}`;
    const link = screen.getByTestId('v2-request-link');
    expect(link.tagName).toBe('A');
    expect(link.getAttribute('href')).toBe(url);
    expect(link.textContent).toBe(url);
    expect(qrValue('v2-request-qr')).toBe(url);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: r.copy })));
    expect(writeText).toHaveBeenLastCalledWith(url);
    const fold = screen.getByTestId('v2-request-raw') as HTMLDetailsElement;
    expect(fold.tagName).toBe('DETAILS');
    expect(fold.open).toBe(false);
    expect(fold.querySelector('summary')!.textContent).toBe(r.rawSummary);
    expect(fold.textContent).toContain(FIXED);
    await act(async () => fireEvent.click(within(fold).getByRole('button', { name: r.rawCopy })));
    expect(writeText).toHaveBeenLastCalledWith(FIXED);
    expect(fr.v2.request.rawSummary).toBe('Copier le texte brut');
  });

  it('the Styx address in Receive: the QR and Copy are the link; the raw address stays folded with its own copy', async () => {
    const writeText = mockClipboard();
    renderApp({ wallet: wallet({ address: STATIC }), depositSigner: null });
    fireEvent.click(screen.getByRole('button', { name: a.tabReceive }));
    const url = `${ORIGIN}/pay#address=${STATIC}`;
    expect(qrValue('v2-address-qr')).toBe(url);
    const card = screen.getByTestId('v2-address-qr').closest('.card') as HTMLElement;
    await act(async () => fireEvent.click(within(card).getByRole('button', { name: a.copy })));
    expect(writeText).toHaveBeenLastCalledWith(url);
    expect(within(card).getByText(a.addressLinkNote)).toBeInTheDocument();
    const fold = screen.getByTestId('v2-address-full');
    await act(async () => fireEvent.click(within(fold).getByRole('button', { name: r.rawCopy })));
    expect(writeText).toHaveBeenLastCalledWith(STATIC);
  });

  it('the header button copies the link form of the Styx address', async () => {
    const writeText = mockClipboard();
    renderApp({ wallet: wallet({ address: STATIC }), depositSigner: null });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: a.copyAddress })));
    expect(writeText).toHaveBeenCalledWith(`${ORIGIN}/pay#address=${STATIC}`);
  });

  it('a claim link made by Send: the https link with Copy and its QR', async () => {
    mockClipboard();
    const claim = 'styx-claim:AbC';
    const w = wallet({ claimLink: claim });
    renderApp({ wallet: w, depositSigner: null });
    fireEvent.change(screen.getByLabelText(s.amountLabel), { target: { value: '0.3' } });
    fireEvent.click(screen.getByRole('button', { name: s.linkInstead }));
    const send = screen.getAllByRole('button', { name: s.button }).find((b) => b.className.includes('btn-primary'))!;
    await waitFor(() => expect(send).not.toBeDisabled());
    await act(async () => fireEvent.click(send));
    const url = `${ORIGIN}/claim#${claim}`;
    expect(screen.getByTestId('v2-claim-url').textContent).toBe(url);
    expect(qrValue('v2-claim-qr')).toBe(url);
  });

  it('an unclaimed link is copied again in its https form', async () => {
    const writeText = mockClipboard();
    const link = 'styx-claim:XyZ';
    render(
      <PayV2Context.Provider value={{ wallet: wallet({ claimRefunds: () => [{ id: 'a', lamports: SOL, tExp: 9_000n, link, claimed: false }] }), depositSigner: null }}>
        <UnclaimedLinks slot={1n} />
      </PayV2Context.Provider>,
    );
    await act(async () => fireEvent.click(screen.getByTestId('v2-takeback-copy')));
    expect(writeText).toHaveBeenCalledWith(`${ORIGIN}/claim#${link}`);
  });
});
