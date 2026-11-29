import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import WalletEntrance from '@/app/enveloppes/WalletEntrance';

const wallets = vi.hoisted(() => ({
  phantom: { name: 'Phantom', publicKey: {}, connect: vi.fn() },
  other: { name: 'Backpack', connect: vi.fn() },
  select: vi.fn(),
}));

vi.mock('@/components/WalletProvider', () => ({
  WalletProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@solana/wallet-adapter-react', () => ({
  useWallet: () => ({
    wallet: null, select: wallets.select,
    wallets: [wallets.other, wallets.phantom].map(adapter => ({ adapter, readyState: 'Installed' })),
  }),
}));

beforeEach(() => vi.resetAllMocks());

it('opens Phantom on click and lets the user retry a declined connection', async () => {
  wallets.phantom.connect.mockRejectedValueOnce(new Error('declined')).mockResolvedValueOnce(undefined);
  render(<WalletEntrance />);
  const button = screen.getByRole('button', { name: 'Connect Phantom' });
  expect(wallets.phantom.connect).not.toHaveBeenCalled();
  fireEvent.click(button);
  await screen.findByRole('status');
  expect(wallets.select).not.toHaveBeenCalled();
  fireEvent.click(button);
  await waitFor(() => expect(wallets.select).toHaveBeenCalledWith('Phantom'));
  expect(wallets.other.connect).not.toHaveBeenCalled();
});
