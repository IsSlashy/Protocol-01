import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Connection, PublicKey } from '@solana/web3.js';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import AppV2 from '@/components/pay/v2/AppV2';
import PayIntentNote from '@/components/pay/v2/PayIntentNote';
import UnclaimedLinks from '@/components/pay/v2/UnclaimedLinks';
import ClaimBlock from '@/components/pay/v2/ClaimBlock';
import { PayV2Context, type PayV2Value } from '@/lib/pay-v2/wire';
import type { PaymentPlan, StyxWalletView } from '@/lib/pay-v2/core';
import { encodeRequest } from '../../../../../packages/pool-core/src/notes';
import { encodeStatic } from '../../../../../packages/pool-core/src/staticAddr';

/**
 * Short links (founder 2026-10-16: "the share link to receive is far too long"): every place that hands out a request,
 * a Styx address or a claim link shows its short link first (https://<site>/r#<secret>) once the wallet made it, the
 * QR and Copy of it, with "Copy the full link" beside; a claim's short link says it is cash too. A short link pasted
 * in Send or Claim becomes the long link it holds. Without one, the full link alone, as before.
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
// the sealed read of a pasted short link (lib/net/shortLinkRead.ts), answered here
const opened = vi.hoisted(() => ({ payload: '' as string, asked: [] as Uint8Array[] }));
vi.mock('@/lib/net/shortLinkRead', () => ({
  openShortLinkHere: async (s: Uint8Array) => (opened.asked.push(s), opened.payload ? { payload: opened.payload } : { error: 'gone' }),
}));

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
const sh = en.v2.short;

const SHORT = `http://localhost:3000/r#${'S'.repeat(43)}`;

function wallet(o: { address?: string; claimLink?: string; claimRefunds?: StyxWalletView['claimRefunds']; short?: boolean } = {}) {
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
    shortLink: o.short === false ? undefined : vi.fn(async () => SHORT),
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

describe('the short link first, the full link kept beside it', () => {
  it('a request: the link, its QR and Copy are the short link; "Copy the full link" copies the long one', async () => {
    const writeText = mockClipboard();
    const w = wallet();
    renderApp({ wallet: w, depositSigner: null });
    fireEvent.click(screen.getByRole('button', { name: a.tabReceive }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: r.button })));
    await waitFor(() => expect(screen.getByTestId('v2-request-link').textContent).toBe(SHORT));
    expect(w.shortLink).toHaveBeenCalledWith('request', FIXED);
    expect(screen.getByTestId('v2-request-link').getAttribute('href')).toBe(SHORT);
    expect(qrValue('v2-request-qr')).toBe(SHORT);
    expect(SHORT.length).toBeLessThan(70);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: r.copy })));
    expect(writeText).toHaveBeenLastCalledWith(SHORT);
    await act(async () => fireEvent.click(screen.getByTestId('v2-request-full-copy')));
    expect(writeText).toHaveBeenLastCalledWith(`${ORIGIN}/pay#request=${FIXED}`);
    expect(screen.getByText(sh.note)).toBeInTheDocument();
  });

  it('the Styx address: QR, Copy and the header button give the short link; the full link one click away', async () => {
    const writeText = mockClipboard();
    const w = wallet({ address: STATIC });
    renderApp({ wallet: w, depositSigner: null });
    await act(async () => {});
    // verify3 F16: drawn with no user action, the address link is asked without `make` (nothing may be put)
    const calls = () => (w.shortLink as unknown as ReturnType<typeof vi.fn>).mock.calls.filter((c) => c[0] === 'address');
    expect(calls().length).toBeGreaterThan(0);
    expect(calls().every((c) => c.length === 2)).toBe(true);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: a.copyAddress })));
    // the click is the user action
    expect(w.shortLink).toHaveBeenLastCalledWith('address', STATIC, { make: true });
    expect(writeText).toHaveBeenLastCalledWith(SHORT);
    fireEvent.click(screen.getByRole('button', { name: a.tabReceive }));
    await waitFor(() => expect(qrValue('v2-address-qr')).toBe(SHORT));
    await act(async () => fireEvent.click(screen.getByTestId('v2-address-copy')));
    expect(writeText).toHaveBeenLastCalledWith(SHORT);
    await act(async () => fireEvent.click(screen.getByTestId('v2-address-full-copy')));
    expect(writeText).toHaveBeenLastCalledWith(`${ORIGIN}/pay#address=${STATIC}`);
  });

  it('a claim link made by Send: the short link shown and shared, said to be cash like the long one', async () => {
    const writeText = mockClipboard();
    const claim = 'styx-claim:AbC';
    const w = wallet({ claimLink: claim });
    renderApp({ wallet: w, depositSigner: null });
    fireEvent.change(screen.getByLabelText(s.amountLabel), { target: { value: '0.3' } });
    fireEvent.click(screen.getByRole('button', { name: s.linkInstead }));
    const send = screen.getAllByRole('button', { name: s.button }).find((b) => b.className.includes('btn-primary'))!;
    await waitFor(() => expect(send).not.toBeDisabled());
    await act(async () => fireEvent.click(send));
    await waitFor(() => expect(screen.getByTestId('v2-claim-url').textContent).toBe(SHORT));
    expect(w.shortLink).toHaveBeenCalledWith('claim', claim);
    expect(qrValue('v2-claim-qr')).toBe(SHORT);
    expect(screen.getByText(s.linkWarn)).toBeInTheDocument();
    expect(screen.getByTestId('v2-claim-short-bearer').textContent).toBe(sh.bearer);
    await act(async () => fireEvent.click(screen.getByTestId('v2-claim-full-copy')));
    expect(writeText).toHaveBeenLastCalledWith(`${ORIGIN}/claim#${claim}`);
    expect(fr.v2.short.bearer).toMatch(/argent liquide/);
  });

  it('an unclaimed link is copied again as its short link', async () => {
    const writeText = mockClipboard();
    const link = 'styx-claim:XyZ';
    const w = wallet({ claimRefunds: () => [{ id: 'a', lamports: SOL, tExp: 9_000n, link, claimed: false }] });
    render(
      <PayV2Context.Provider value={{ wallet: w, depositSigner: null }}>
        <UnclaimedLinks slot={1n} />
      </PayV2Context.Provider>,
    );
    await act(async () => fireEvent.click(screen.getByTestId('v2-takeback-copy')));
    expect(w.shortLink).toHaveBeenCalledWith('claim', link);
    expect(writeText).toHaveBeenCalledWith(SHORT);
  });

  it('without short links (or before one is made) the full link alone, with no "Copy the full link"', async () => {
    mockClipboard();
    renderApp({ wallet: wallet({ short: false }), depositSigner: null });
    fireEvent.click(screen.getByRole('button', { name: a.tabReceive }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: r.button })));
    expect(screen.getByTestId('v2-request-link').textContent).toBe(`${ORIGIN}/pay#request=${FIXED}`);
    expect(screen.queryByTestId('v2-request-full-copy')).toBeNull();
  });
});

describe('a short link pasted where a long one is taken', () => {
  it('in Send: it becomes the request it holds, read sealed', async () => {
    opened.payload = `request=${FIXED}`;
    opened.asked = [];
    renderApp({ wallet: wallet(), depositSigner: null });
    fireEvent.change(screen.getByLabelText(s.toLabel), { target: { value: `https://styx.cash/r#${'Q'.repeat(42)}A` } });
    await waitFor(() => expect((screen.getByLabelText(s.toLabel) as HTMLInputElement).value).toBe(`${ORIGIN}/pay#request=${FIXED}`));
    expect(opened.asked).toHaveLength(1);
    expect(screen.getByTestId('v2-detected').textContent).toBe(s.detectRequest);
  });

  it('in Claim: it becomes the claim link it holds', async () => {
    const claim = 'styx-claim:' + Buffer.from(Uint8Array.from({ length: 273 }, (_, i) => (i === 0 ? 2 : 1))).toString('base64url');
    opened.payload = claim;
    render(
      <PayV2Context.Provider value={{ wallet: wallet(), depositSigner: null }}>
        <ClaimBlock slot={1n} />
      </PayV2Context.Provider>,
    );
    const field = screen.getByRole('textbox');
    fireEvent.change(field, { target: { value: `https://styx.cash/r#${'Q'.repeat(42)}A` } });
    await waitFor(() => expect((field as HTMLInputElement).value).toBe(claim));
  });

  it('text that is not a short link sends nothing', async () => {
    opened.asked = [];
    renderApp({ wallet: wallet(), depositSigner: null });
    fireEvent.change(screen.getByLabelText(s.toLabel), { target: { value: `${'Q'.repeat(42)}A` } });
    fireEvent.change(screen.getByLabelText(s.toLabel), { target: { value: `https://styx.cash/pay#${'Q'.repeat(42)}A` } });
    await act(async () => {});
    expect(opened.asked).toHaveLength(0);
  });
});

/**
 * verify3 F19: a Styx address's short link is put only inside a click handler (the card's Copy, the header's copy).
 * Never on mount, rerender, a new wallet view (setVersion, as a generation change brings), with the Receive pane hidden,
 * nor on a #claim= / #request= / #address= landing.
 */
describe('verify3 F19: no address put but in a click', () => {
  /** a wallet whose address has no live short link yet: drawn with no `make`, null; with it, a new one */
  function fresh() {
    const w = wallet({ address: STATIC });
    const spy = vi.fn(async (_k: string, _t: string, o?: { make?: boolean }) => (o?.make ? SHORT : null));
    (w as unknown as { shortLink: typeof spy }).shortLink = spy;
    const makes = () => spy.mock.calls.filter((c) => c[2]?.make === true).length;
    return { w, spy, makes };
  }
  const view = (w: StyxWalletView) => ({ ...w }) as StyxWalletView;

  it('mount, rerender, new views, Receive opened then hidden, a generation change with it hidden: no put', async () => {
    mockClipboard();
    const { w, makes } = fresh();
    const r = renderApp({ wallet: w, depositSigner: null });
    await act(async () => {});
    for (let k = 0; k < 3; k++) {
      r.rerender(
        <PayV2Context.Provider value={{ wallet: view(w), depositSigner: null }}>
          <AppV2 meta="m" owner={OWNER} connection={connection} signOne={null} token="SOL" walletButton={<button>wallet</button>} />
        </PayV2Context.Provider>,
      );
      await act(async () => {});
    }
    // the tab click shows the card (the full link, no short one live): it puts nothing
    fireEvent.click(screen.getByRole('button', { name: a.tabReceive }));
    await act(async () => {});
    expect(qrValue('v2-address-qr')).toBe(`${ORIGIN}/pay#address=${STATIC}`);
    // back to Send: the pane stays mounted, hidden; a generation change draws a new view (setVersion)
    fireEvent.click(screen.getAllByRole('button', { name: a.tabSend }).find((b) => b.className.includes('styx-app-tab'))!);
    for (let k = 0; k < 3; k++) {
      r.rerender(
        <PayV2Context.Provider value={{ wallet: view(w), depositSigner: null }}>
          <AppV2 meta="m" owner={OWNER} connection={connection} signOne={null} token="SOL" walletButton={<button>wallet</button>} />
        </PayV2Context.Provider>,
      );
      await act(async () => {});
    }
    expect(makes()).toBe(0);
  });

  it.each([
    ['#claim=styx-claim:AbC'],
    [`#request=${FIXED}`],
    [`#address=${STATIC}`],
  ])('a landing on /app%s puts nothing', async (hash) => {
    mockClipboard();
    window.history.replaceState(null, '', `/app${hash}`);
    const { w, makes } = fresh();
    renderApp({ wallet: w, depositSigner: null });
    await act(async () => {});
    await act(async () => {});
    expect(makes()).toBe(0);
  });

  it("the card's Copy: exactly one put, the short link copied, and the QR shows it from then on", async () => {
    const writeText = mockClipboard();
    const { w, makes } = fresh();
    renderApp({ wallet: w, depositSigner: null });
    fireEvent.click(screen.getByRole('button', { name: a.tabReceive }));
    await act(async () => {});
    expect(makes()).toBe(0);
    await act(async () => fireEvent.click(screen.getByTestId('v2-address-copy')));
    expect(makes()).toBe(1);
    expect(writeText).toHaveBeenLastCalledWith(SHORT);
    expect(qrValue('v2-address-qr')).toBe(SHORT);
  });

  it("the header's copy: exactly one put, the short link copied", async () => {
    const writeText = mockClipboard();
    const { w, makes } = fresh();
    renderApp({ wallet: w, depositSigner: null });
    await act(async () => {});
    expect(makes()).toBe(0);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: a.copyAddress })));
    expect(makes()).toBe(1);
    expect(writeText).toHaveBeenLastCalledWith(SHORT);
  });
});
