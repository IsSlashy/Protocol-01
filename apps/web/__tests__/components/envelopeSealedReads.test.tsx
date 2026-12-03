/**
 * v1-route 2026-12-03: the envelope wallets (/app?wallet=phantom and /app?wallet=styx) read on the sealed-only route
 * (lib/net/readRoute.ts ENVELOPE_READS, WalletProvider sealedReads); the classic wallets (/app?wallet=classic,
 * words-classic) keep theirs, unchanged.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';

const seen = vi.hoisted(() => ({ provider: [] as { sealedReads?: boolean }[], routes: [] as unknown[][] }));

vi.mock('@/components/pay/PayApp', () => ({ default: () => <div data-testid="pay-app-stub">pay app</div> }));
vi.mock('@/i18n/server', async () => {
  const dict = (await import('@/i18n/en')).default as Record<string, unknown>;
  const lookup = (p: string): string => {
    let c: unknown = dict;
    for (const part of p.split('.')) c = c && typeof c === 'object' ? (c as Record<string, unknown>)[part] : undefined;
    return typeof c === 'string' ? c : p;
  };
  return { getServerT: async () => lookup, getServerLocale: async () => 'en' };
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock('@/components/WalletProvider');
  vi.doUnmock('@/lib/net/readRoute');
  vi.resetModules();
  seen.provider = [];
  seen.routes = [];
});

function mockProvider() {
  vi.doMock('@/components/WalletProvider', () => ({
    WalletProvider: (p: { sealedReads?: boolean; children: React.ReactNode }) => {
      seen.provider.push({ sealedReads: p.sealedReads });
      return <>{p.children}</>;
    },
  }));
}

describe('the envelope wallets read on the sealed-only route', () => {
  it.each([['phantom', true], ['classic', false]] as const)('/app?wallet=%s: sealedReads %s', async (wallet, sealed) => {
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    vi.resetModules();
    mockProvider();
    const { default: PayPage } = await import('@/app/(pay)/app/page');
    render(await PayPage({ searchParams: Promise.resolve({ wallet }) }));
    expect(seen.provider.map((p) => !!p.sealedReads)).toEqual([sealed]);
  });

  it.each([[false, true], [true, false]] as const)('StyxWallet previous=%s: sealedReads %s', async (previous, sealed) => {
    vi.resetModules();
    mockProvider();
    const { default: StyxWallet } = await import('@/app/enveloppes/StyxWallet');
    render(<StyxWallet previous={previous} />);
    expect(seen.provider.map((p) => !!p.sealedReads)).toEqual([sealed]);
  });

  it.each([[true, { sealedOnly: true }], [false, {}]] as const)('WalletProvider sealedReads=%s asks the page read route in mode %j', async (sealedReads, mode) => {
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    vi.resetModules();
    vi.doMock('@/lib/net/readRoute', async (orig) => ({
      ...(await orig<Record<string, unknown>>()),
      pageReadRoute: (...a: unknown[]) => {
        seen.routes.push(a);
        return { connection: () => ({ rpcEndpoint: 'stub' }) };
      },
    }));
    const { WalletProvider } = await import('@/components/WalletProvider');
    render(<WalletProvider sealedReads={sealedReads}><div /></WalletProvider>);
    expect(seen.routes.length).toBeGreaterThan(0);
    for (const a of seen.routes) expect(a).toEqual([null, mode]);
  });
});
