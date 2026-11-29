import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import en from '@/i18n/en';
import FreeAmountTopUp from '@/components/pay/v2/FreeAmountTopUp';
import RequestBlock from '@/components/pay/v2/RequestBlock';
import OlderPoolsCrowd from '@/components/pay/v2/OlderPoolsCrowd';
import SubscriptionsV2Pane, { SubscriptionsV2Context } from '@/components/pay/v2/SubscriptionsV2Pane';
import { PayV2Context } from '@/lib/pay-v2/wire';
import type { DepositSigner, StyxWalletView } from '@/lib/pay-v2/core';

/** Gate wp9ui r1 repair: raw errors in top-up and request, each older pool's own crowd, the hero line, the Subscribe slot. */

vi.mock('@/components/pay/PayApp', () => ({ default: () => <div /> }));
vi.mock('@/components/WalletProvider', () => ({ WalletProvider: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('@/app/_styx/StyxScene', () => ({ default: () => <div /> }));
vi.mock('@/app/_styx/StyxVeil', () => ({ default: () => <div /> }));
vi.mock('@/app/_home/HomeHow', () => ({ default: () => <div /> }));

const DOORS = [5_000_000n, 10_000_000n, 20_000_000n, 50_000_000n, 100_000_000n, 200_000_000n, 500_000_000n, 1_000_000_000n, 2_000_000_000n, 5_000_000_000n];

function wallet(o: { deposit?: () => Promise<string>; createRequest?: () => Promise<{ id: string; text: string }> } = {}): StyxWalletView {
  return {
    balance: () => ({
      totalLamports: 0n,
      v1: { notes: [], lamports: 0n },
      v2: { ready: 0n, maturing: [], lamports: 0n },
      backup: { backedLamports: 0n, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false },
    }),
    poolParams: () => ({ F: 650_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10_000_000_000n, doors: DOORS }),
    planPayment: vi.fn(),
    prepare: vi.fn(),
    send: vi.fn(),
    createRequest: vi.fn(o.createRequest ?? (async () => ({ id: 'r', text: 'T' }))),
    deposit: vi.fn(o.deposit ?? (async () => 'sig')),
    on: () => () => {},
  };
}
const signer: DepositSigner = { address: 'one-time', sendDeposit: vi.fn() };

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('no raw core error on the top-up and request screens (verifier item 5)', () => {
  it('a failed deposit shows the plain line', async () => {
    const w = wallet({ deposit: async () => { throw new Error('blockhash not found 0xdeadbeef'); } });
    render(<PayV2Context.Provider value={{ wallet: w, depositSigner: signer }}><FreeAmountTopUp /></PayV2Context.Provider>);
    fireEvent.change(screen.getByLabelText(en.v2.topup.amountLabel), { target: { value: '0.5' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: en.v2.topup.button })));
    expect(await screen.findByText(en.v2.topup.failed.replace('{reason}', en.v2.errors.depositGeneric))).toBeTruthy();
    expect(document.body.textContent).not.toContain('0xdeadbeef');
  });

  it('a failed request shows the plain line', async () => {
    const w = wallet({ createRequest: async () => { throw new Error('IndexedDB QuotaExceededError at /vault'); } });
    render(<PayV2Context.Provider value={{ wallet: w, depositSigner: null }}><RequestBlock /></PayV2Context.Provider>);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: en.v2.request.button })));
    expect(await screen.findByText(en.v2.request.failed.replace('{reason}', en.v2.errors.requestGeneric))).toBeTruthy();
    expect(document.body.textContent).not.toContain('QuotaExceeded');
  });
});

describe('each older pool with its own crowd (verifier item 6, founder point 3)', () => {
  it('lists the 0.1, 1 and 10 SOL pools apart, never a sum, and no reading as no reading', async () => {
    const load = vi.fn(async () => ({
      pools: [
        { token: 'SOL', denomination: 0.1, noteCount: 7 },
        { token: 'SOL', denomination: 1, noteCount: 42 },
        { token: 'USDC', denomination: 1, noteCount: 99 },
      ],
    }));
    const { container } = render(<OlderPoolsCrowd load={load} />);
    const p = en.v2.page;
    expect(await screen.findByText(p.olderPoolsCount.replace('{count}', '42'))).toBeTruthy();
    expect(screen.getByText(p.olderPoolsCount.replace('{count}', '7'))).toBeTruthy();
    for (const a of ['0.1', '1', '10']) expect(screen.getByText(p.olderPoolsRow.replace('{amount}', a))).toBeTruthy();
    expect(screen.getByText(p.olderPoolsNa)).toBeTruthy();
    const text = container.textContent!;
    expect(text).not.toContain('99');
    expect(text).not.toContain('49');
    expect(text).toContain(p.olderPoolsNote);
  });

  it('a failed read says no reading for every pool', async () => {
    render(<OlderPoolsCrowd load={async () => { throw new Error('x'); }} />);
    expect((await screen.findAllByText(en.v2.page.olderPoolsNa)).length).toBe(3);
  });
});

describe('the home hero with the switch (gate r1 mustFix)', () => {
  it('ON: the hero says the code is private, never "Source available"', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    const { default: HomeSimple } = await import('@/app/_home/HomeSimple');
    const { container } = render(<HomeSimple />);
    expect(container.textContent).toContain(en.v2.hero.desc4);
    expect(container.textContent).not.toMatch(/source available|open source/i);
  });

  it('OFF: today\'s hero line', async () => {
    const { default: HomeSimple } = await import('@/app/_home/HomeSimple');
    const { container } = render(<HomeSimple />);
    expect(container.textContent).toContain(en.hero.desc4);
  });
});

describe('the classic Subscribe button opens the subscriptions flow (founder point 12)', () => {
  it('a provided entry is mounted with its view', () => {
    const Entry = ({ view }: { view: 'subscribe' | 'manage' }) => <div data-testid="entry">{view}</div>;
    render(
      <SubscriptionsV2Context.Provider value={Entry}>
        <SubscriptionsV2Pane view="subscribe" />
      </SubscriptionsV2Context.Provider>,
    );
    expect(screen.getByTestId('entry').textContent).toBe('subscribe');
  });

  it('no entry wired: a plain line, no action', () => {
    render(<SubscriptionsV2Pane view="manage" />);
    expect(screen.getByText(en.v2.subs.notConnected)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('switch on, /app is AppV2 and its Subscriptions tab mounts the pane when the entry is wired (point 21)', () => {
    const payApp = readFileSync(path.join(__dirname, '../../../components/pay/PayApp.tsx'), 'utf8');
    // the integration wraps AppV2 in the real client core (lib/v2/live/PayV2Live)
    // plug and play (founder 2026-10-07 point 78): the local key and the wallet confirmation reach it too
    // privacy-2026-11 fix 11: the v2 route opens without the v1 identity, which it asks for the older pools only
    expect(payApp).toMatch(/const v2Route = isStyxV2\(\) && chain === "solana" && !!solPub;/);
    expect(payApp).toContain('const v2Owner = chainConnected && v2Route && (!keyIsDevice || keyBackedUp) ? solWalletKey : null;');
    expect(payApp).toMatch(/v2Owner && solPub && \(\s*<PayV2Live\s+key=\{v2Owner\}\s+v1Identity=\{v1Identity\}\s+owner=\{solPub\}\s+connection=\{connection\}\s+signOne=\{signSolanaTx\}\s+signAll=\{signSolanaTxs\}\s+localKey=\{v2LocalKey\}\s+confirmWallet=\{confirmV2Wallet\}\s+openWithSignature=\{openV2Balance\}\s+signing=\{v2Signing\}\s*>\s*<AppV2/);
    const appV2 = readFileSync(path.join(__dirname, '../../../components/pay/v2/AppV2.tsx'), 'utf8');
    expect(appV2).toMatch(/if \(v2\) return <SubscriptionsV2Pane view="subscribe" \/>/);
  });
});
