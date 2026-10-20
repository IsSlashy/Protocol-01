import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import en from '@/i18n/en';

/**
 * lisavideo 2026-10-20: the styx.cash tab, opened by a partner frame in a browser with no Solana wallet, said
 * "open this again from {name}" with the braces. It names the partner.
 */
const wallet = vi.hoisted(() => ({ wallets: [] as { readyState: string; adapter: { name: string } }[] }));
vi.mock('@/components/WalletProvider', () => ({ WalletProvider: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('@solana/wallet-adapter-react', () => ({
  useConnection: () => ({ connection: {} }),
  useWallet: () => ({ publicKey: null, connected: false, signMessage: undefined, signTransaction: undefined, signAllTransactions: undefined, wallets: wallet.wallets, select: vi.fn() }),
}));

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
  Object.defineProperty(window, 'opener', { value: { postMessage: vi.fn() }, configurable: true });
  window.history.replaceState(null, '', `/embed/pair#pair=loofta.${'0a'.repeat(16)}`);
});
afterEach(() => {
  vi.unstubAllEnvs();
  Object.defineProperty(window, 'opener', { value: null, configurable: true });
  window.history.replaceState(null, '', '/');
});

describe('the styx.cash tab with no wallet in the browser', () => {
  it('says so and names the partner to come back from, never a placeholder', async () => {
    const { default: PairPage } = await import('@/components/embed/PairPage');
    render(<PairPage />);
    const line = await screen.findByTestId('pair-no-wallet');
    expect(line.textContent).toBe(en.v2.pairPage.noWallet.replace('{name}', 'Loofta'));
    expect(screen.getByTestId('pair-page').textContent).not.toContain('{name}');
  });
});
