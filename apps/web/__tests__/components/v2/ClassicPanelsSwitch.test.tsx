import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { Connection, PublicKey } from '@solana/web3.js';
import en from '@/i18n/en';
import PoolPanel from '@/components/pay/PoolPanel';
import ReceivePanel from '@/components/pay/ReceivePanel';
import type { ChainStealthAdapter } from '@/lib/privacy/chains/types';
import type { DerivedIdentity } from '@/lib/privacy/chains/types';

/**
 * The classic Shield and Receive panels and the v2 switch (founder 2026-10-04, point 7): ON, the free amount top-up
 * replaces the denomination pills and Receive offers a free-amount request; OFF, both panels exactly as today.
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
    fetchNoteReceiveAddress: async () => 'p01enc1:x',
    importReceivedNote: vi.fn(),
  };
});
vi.mock('@/lib/pay/handoffs', () => ({
  HANDOFFS_CHANGED_EVENT: 'p01:handoffs-changed',
  handoffKeys: async () => ({ keys: new Set<string>(), staleWorker: false, lostSession: false }),
  recordHandoff: async () => undefined,
  forgetHandoff: async () => undefined,
}));

const connection = {
  rpcEndpoint: 'https://fake.test',
  getBalance: async () => 50_000_000_000,
  getAccountInfo: async () => ({ lamports: 994_000_000 }),
  getMultipleAccountsInfo: async (keys: unknown[]) => keys.map(() => ({ lamports: 994_000_000 })),
} as unknown as Connection;

const OWNER = { toBase58: () => '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU', equals: () => false } as unknown as PublicKey;

function renderPool() {
  return render(
    <PoolPanel token="SOL" meta="meta-1" owner={OWNER} connection={connection} signOne={vi.fn() as never} signMessage={vi.fn()} />,
  );
}
function renderReceive() {
  return render(
    <ReceivePanel
      adapter={{ id: 'solana' } as unknown as ChainStealthAdapter}
      identity={{ meta: 'meta-1' } as DerivedIdentity}
      destination="dest"
      meta={null}
      owner={null as PublicKey | null}
    />,
  );
}

afterEach(() => vi.unstubAllEnvs());

describe('Shield panel', () => {
  it('ON: a free amount field, no 1 SOL pill, no denomination picker', () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    renderPool();
    expect(screen.getByLabelText(en.v2.topup.amountLabel)).toBeInTheDocument();
    expect(screen.queryByText(en.pay.pool.howMuch)).toBeNull();
    expect(screen.queryByRole('button', { name: /^1 SOL$/ })).toBeNull();
  });

  it('OFF: the classic picker with its 1 SOL pill, no free amount field', () => {
    renderPool();
    expect(screen.getByText(en.pay.pool.howMuch)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^1 SOL$/ })).toBeInTheDocument();
    expect(screen.queryByLabelText(en.v2.topup.amountLabel)).toBeNull();
  });
});

describe('Receive panel', () => {
  it('ON: a free-amount request above the classic receive', () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    renderReceive();
    expect(screen.getByLabelText(en.v2.request.amountLabel)).toBeInTheDocument();
    expect(screen.getByText(en.pay.receive.gate)).toBeInTheDocument();
  });

  it('OFF: no request block', () => {
    renderReceive();
    expect(screen.queryByLabelText(en.v2.request.amountLabel)).toBeNull();
    expect(screen.getByText(en.pay.receive.gate)).toBeInTheDocument();
  });
});
