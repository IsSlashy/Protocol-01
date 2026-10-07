import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Connection, PublicKey } from '@solana/web3.js';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import AppV2 from '@/components/pay/v2/AppV2';
import FreeAmountSend from '@/components/pay/v2/FreeAmountSend';
import { parseRecipient } from '@/lib/pay-v2/amount';
import { PayV2Context, type PayV2Value } from '@/lib/pay-v2/wire';
import type { PaymentPlan, StyxWalletView } from '@/lib/pay-v2/core';
import { encodeStatic } from '../../../../../packages/pool-core/src/staticAddr';

/**
 * Founder 2026-10-07 (12:10, launch goal "send to a Styx address or a Solana address, privately"): Send answered
 * "Address or request not recognised." to a valid Styx address. A static address is recognised by the core's own
 * decoder (version and length), labelled as the private payment it is, and paid through the core's static path; the
 * Receive tab shows the user's own with Copy and a QR, and the header copies it next to the wallet button.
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
const STATIC = encodeStatic({ d: 1, o: new Uint8Array(32).fill(7), pk: new Uint8Array(1_216).fill(9) });
const s = en.v2.send;
const connection = { rpcEndpoint: 'https://fake.test', getBalance: async () => 0, getAccountInfo: async () => null, getMultipleAccountsInfo: async (k: unknown[]) => k.map(() => null) } as unknown as Connection;
const OWNER = { toBase58: () => '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU', equals: () => false } as unknown as PublicKey;

function wallet(o: { address?: string } = {}) {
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
    send: vi.fn(async () => ({ planId: 'p', attempts: 1, slot: 9n })),
    createRequest: vi.fn(),
    deposit: vi.fn(),
    address: o.address ? () => o.address! : undefined,
    on: () => () => {},
  };
  return w as unknown as StyxWalletView & { planPayment: ReturnType<typeof vi.fn> };
}

const withCore = (value: PayV2Value, node: React.ReactNode) => render(<PayV2Context.Provider value={value}>{node}</PayV2Context.Provider>);
afterEach(() => vi.unstubAllGlobals());

describe('a Styx address is recognised by the core decoder', () => {
  it('a valid static address: a static payee; a wrong version, a wrong length or any 1,672 characters: not', () => {
    expect(STATIC).toHaveLength(1_671);
    expect(parseRecipient(STATIC)).toEqual({ kind: 'static', text: STATIC });
    expect(parseRecipient(`  ${STATIC}\n`)).toEqual({ kind: 'static', text: STATIC });
    const wrongVersion = encodeStatic({ d: 1, o: new Uint8Array(32), pk: new Uint8Array(1_216) }).replace(/^A/, 'B');
    expect(parseRecipient(wrongVersion)).toBeNull();
    expect(parseRecipient(STATIC.slice(0, -4))).toBeNull();
    expect(parseRecipient('A'.repeat(1_671))).toBeNull();
  });
});

describe('Send to a Styx address', () => {
  it('labels it as the private payment it is and pays it through the static path', async () => {
    const w = wallet();
    withCore({ wallet: w, depositSigner: null }, <FreeAmountSend />);
    fireEvent.change(screen.getByLabelText(s.amountLabel), { target: { value: '0.5' } });
    fireEvent.change(screen.getByLabelText(s.toLabel), { target: { value: STATIC } });
    expect(screen.getByText(s.detectStatic)).toBeInTheDocument();
    expect(screen.queryByText(s.toInvalid)).toBeNull();
    await waitFor(() => expect(w.planPayment).toHaveBeenCalledWith(expect.objectContaining({ to: { kind: 'static', text: STATIC }, amountLamports: 500_000_000n })));
    expect(s.detectStatic).toMatch(/neither the recipient nor the amount appear on chain/);
    expect(fr.v2.send.detectStatic).toBeTruthy();
  });
});

function renderApp(value: PayV2Value) {
  return render(
    <PayV2Context.Provider value={value}>
      <AppV2 meta="m" owner={OWNER} connection={connection} signOne={null} token="SOL" walletButton={<button>wallet</button>} />
    </PayV2Context.Provider>,
  );
}

describe('the user\'s own Styx address', () => {
  it('Receive shows it with Copy and a QR; it is never typed', () => {
    renderApp({ wallet: wallet({ address: STATIC }), depositSigner: null });
    fireEvent.click(screen.getByRole('button', { name: en.v2.app.tabReceive }));
    expect(screen.getByTestId('v2-address-qr')).toBeInTheDocument();
    expect(screen.getByText(STATIC)).toBeInTheDocument();
  });

  it('the header copies it next to the wallet button, with a short "Copied"', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    renderApp({ wallet: wallet({ address: STATIC }), depositSigner: null });
    const copy = screen.getByRole('button', { name: en.v2.app.copyAddress });
    await act(async () => fireEvent.click(copy));
    // its clickable link since 2026-10-07 (ShareLinks.test.tsx)
    expect(writeText).toHaveBeenCalledWith(`http://localhost:3000/pay#address=${STATIC}`);
    expect(await screen.findByRole('button', { name: en.v2.app.copiedAddress })).toBeInTheDocument();
  });

  it('no address yet: no header button', () => {
    renderApp({ wallet: wallet(), depositSigner: null });
    expect(screen.queryByRole('button', { name: en.v2.app.copyAddress })).toBeNull();
  });
});

describe('a shorter /app (founder 12:20, "beaucoup trop long")', () => {
  it('Receive shows the Styx address short, with QR and Copy; the full text is folded', () => {
    renderApp({ wallet: wallet({ address: STATIC }), depositSigner: null });
    fireEvent.click(screen.getByRole('button', { name: en.v2.app.tabReceive }));
    const short = screen.getByTestId('v2-address-short');
    expect(short.textContent).toBe(`${STATIC.slice(0, 10)}...${STATIC.slice(-8)}`);
    const fold = screen.getByTestId('v2-address-full') as HTMLDetailsElement;
    expect(fold.tagName).toBe('DETAILS');
    expect(fold.open).toBe(false);
    expect(fold.textContent).toContain(STATIC);
    expect(fold.querySelector('summary')!.textContent).toBe(en.v2.app.showAddress);
  });

  it('Send says the route in one short line; the rest is folded under it', async () => {
    const w = { ...wallet(), route: () => ({ oblivious: true, reads: 'ohttp' }) } as unknown as StyxWalletView;
    withCore({ wallet: w, depositSigner: null }, <FreeAmountSend />);
    const route = screen.getByTestId('v2-route') as HTMLDetailsElement;
    expect(route.tagName).toBe('DETAILS');
    expect(route.querySelector('summary')!.textContent).toBe(en.v2.send.routeShortPrivate);
    expect(route.textContent).toContain(en.v2.send.routePrivate);
    expect(en.v2.send.routeShortPrivate.length).toBeLessThan(60);
    expect(fr.v2.send.routeShortPrivate).toBeTruthy();
    expect(fr.v2.send.routeShortPlain).toBeTruthy();
  });
});
