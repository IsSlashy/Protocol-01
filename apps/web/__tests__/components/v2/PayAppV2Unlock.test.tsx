/**
 * privacy-2026-11 fix 11 (plan review P7), /app: with the v2 switch on, the private balance mounts as soon as the wallet
 * is connected and opens with its own signature (unlockMessage) alone. "Sign to create your keys" (the v1 identity) is
 * not asked first any more; it is asked on demand for the older pools, once, and the balance is neither opened again
 * nor asked its signature again for it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { localKeyFromSignature, unlockMessage } from '@protocol-01/pool-core/local-key';

const WALLET = '7gTQmHpHc3Cvt1BSTrTeYxvYxDrUqoSVW1uMJSQi2Hcu';
const OTHER_WALLET = '7MNnTJmxb2vJ7WWi15fNMHYhwvmvJyY5XMegUjDKEKKT';
let connectedAccount: string | null = WALLET;
const SIGNATURE = new Uint8Array(64).map((_, i) => (i * 7 + 11) & 0xff);
const signMessage = vi.fn(async (message: Uint8Array) => (void message, Uint8Array.from(SIGNATURE)));
const deriveMeta = vi.fn(async (sig: Uint8Array) => (void sig, { meta: 'p01pq:meta-under-test', spendPub: 'spend', viewPub: 'view' }));

type LiveProps = { localKey: Uint8Array | null; openWithSignature: () => Promise<boolean>; v1Identity: () => Promise<string | null> };
const seen = vi.hoisted(() => ({ live: null as null | LiveProps, mounts: 0, app: null as null | { meta: string | null; v1Identity?: unknown } }));

vi.mock('@solana/wallet-adapter-react', () => ({
  useWallet: () => ({
    publicKey: connectedAccount && { toBase58: () => connectedAccount, toString: () => connectedAccount },
    connected: !!connectedAccount,
    connecting: false,
    disconnect: vi.fn(),
    connect: vi.fn(),
    select: vi.fn(),
    wallet: { adapter: { name: 'Phantom', connected: true } },
    wallets: [{ adapter: { name: 'Phantom', connected: true }, readyState: 'Installed' }],
    signMessage: (m: Uint8Array) => signMessage(m),
    signTransaction: vi.fn(),
    signAllTransactions: vi.fn(),
    sendTransaction: vi.fn(),
  }),
  useConnection: () => ({ connection: { rpcEndpoint: 'http://localhost:8899' } }),
}));
vi.mock('@/lib/privacy/chains', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/privacy/chains')>();
  return {
    ...actual,
    getAdapter: () => ({ deriveMeta: (sig: Uint8Array) => deriveMeta(sig) }),
    setSolanaSignerRuntime: vi.fn(),
    clearStealthSessions: vi.fn(),
  };
});
vi.mock('@/lib/privacy/workerClient', () => ({ initStealthWorker: vi.fn() }));
// PayV2Live (loaded by next/dynamic) and AppV2 as what they are handed
vi.mock('next/dynamic', async () => {
  const R = await import('react');
  return {
    default: () =>
      function Live(props: LiveProps & { children?: React.ReactNode }) {
        seen.live = props;
        R.useEffect(() => void seen.mounts++, []);
        return R.createElement(R.Fragment, null, props.children);
      },
  };
});
vi.mock('@/components/pay/v2/AppV2', () => ({
  default: (props: { meta: string | null; v1Identity?: unknown }) => {
    seen.app = props;
    return null;
  },
}));
vi.mock('@/components/pay/v2/PayIntentNote', () => ({ default: () => null }));
vi.mock('@/components/pay/SendForm', () => ({ default: () => null }));
vi.mock('@/components/pay/ReceivePanel', () => ({ default: () => null }));
vi.mock('@/components/pay/PoolPanel', () => ({ default: () => null }));
vi.mock('@/components/pay/SubscribePanel', () => ({ default: () => null }));
vi.mock('@/components/pay/SubscriptionsPanel', () => ({ default: () => null }));
vi.mock('@/components/pay/P01ConnectModal', () => ({ default: () => null }));

import PayApp from '@/components/pay/PayApp';

const text = (m: Uint8Array) => new TextDecoder().decode(m);
const hex = (b: Uint8Array | null) => (b ? Buffer.from(b).toString('hex') : null);
const unlock = () => unlockMessage({ domain: window.location.origin, address: WALLET });
const unlockAsks = () => signMessage.mock.calls.filter((c) => text(c[0]) === unlock()).length;

beforeEach(() => {
  connectedAccount = WALLET;
  vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
  window.localStorage.clear();
  signMessage.mockClear();
  deriveMeta.mockClear();
  Object.assign(seen, { live: null, mounts: 0, app: null });
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe('privacy-2026-11 fix 11: /app opens the private balance with its own signature alone', () => {
  it('requests the unlock message once when Phantom connects, including under Strict Mode', async () => {
    connectedAccount = null;
    const app = render(<StrictMode><PayApp /></StrictMode>);
    expect(signMessage).not.toHaveBeenCalled();
    connectedAccount = WALLET;
    app.rerender(<StrictMode><PayApp /></StrictMode>);
    await waitFor(() => expect(hex(seen.live?.localKey ?? null)).toBe(hex(localKeyFromSignature(SIGNATURE, WALLET))));
    expect(screen.queryByRole('button', { name: /Sign to create your keys/i })).toBeNull();
    expect(seen.app!.meta).toBeNull();
    expect(typeof seen.app!.v1Identity).toBe('function');
    expect(signMessage).toHaveBeenCalledTimes(1);
    expect(text(signMessage.mock.calls[0][0])).toBe(unlock());
    expect(deriveMeta).not.toHaveBeenCalled();
  });

  it('offers a manual retry after a refusal without repeating the automatic prompt', async () => {
    signMessage.mockRejectedValueOnce(new Error('User rejected the request'));
    const app = render(<StrictMode><PayApp /></StrictMode>);
    await waitFor(() => expect(signMessage).toHaveBeenCalledTimes(1));
    app.rerender(<StrictMode><PayApp /></StrictMode>);
    expect(seen.live!.localKey).toBeNull();
    expect(signMessage).toHaveBeenCalledTimes(1);
    await act(async () => {
      expect(await seen.live!.openWithSignature()).toBe(true);
    });
    expect(unlockAsks()).toBe(2);
    await waitFor(() => expect(hex(seen.live!.localKey)).toBe(hex(localKeyFromSignature(SIGNATURE, WALLET))));
  });

  it('ignores an approval from the previous account and asks again after disconnecting', async () => {
    let approveFirst!: (signature: typeof SIGNATURE) => void;
    signMessage.mockImplementationOnce(() => new Promise((resolve) => { approveFirst = resolve; }));
    const app = render(<PayApp />);
    await waitFor(() => expect(unlockAsks()).toBe(1));
    connectedAccount = OTHER_WALLET;
    app.rerender(<PayApp />);
    const expected = hex(localKeyFromSignature(SIGNATURE, OTHER_WALLET));
    await waitFor(() => expect(hex(seen.live!.localKey)).toBe(expected));
    await act(async () => approveFirst(new Uint8Array(64).fill(3)));
    expect(hex(seen.live!.localKey)).toBe(expected);
    connectedAccount = null;
    app.rerender(<PayApp />);
    connectedAccount = OTHER_WALLET;
    app.rerender(<PayApp />);
    await waitFor(() => expect(hex(seen.live!.localKey)).toBe(expected));
    const otherMessage = unlockMessage({ domain: window.location.origin, address: OTHER_WALLET });
    expect(signMessage.mock.calls.map(([m]) => text(m))).toEqual([unlock(), otherMessage, otherMessage]);
  });

  it('the v1 identity on demand: derived once, handed to the older pools, the balance not reopened nor asked again', async () => {
    render(<PayApp />);
    await waitFor(() => expect(seen.live).not.toBeNull());
    await waitFor(() => expect(seen.live!.localKey).not.toBeNull());
    const key = seen.live!.localKey;
    let meta: string | null = null;
    await act(async () => {
      meta = await seen.live!.v1Identity();
    });
    expect(meta).toBe('p01pq:meta-under-test');
    expect(deriveMeta).toHaveBeenCalledTimes(1);
    // the derivation message (twice for a wallet not ours, the determinism check), never the unlock message again
    await act(async () => void (await new Promise((r) => setTimeout(r, 400))));
    expect(unlockAsks()).toBe(1);
    expect(signMessage.mock.calls.slice(1).every((c) => text(c[0]) !== unlock())).toBe(true);
    await waitFor(() => expect(seen.app!.meta).toBe('p01pq:meta-under-test'));
    expect(seen.live!.localKey).toBe(key);
    expect(seen.mounts).toBe(1);
    // asked again: the identity given for this wallet, with no prompt
    const n = signMessage.mock.calls.length;
    await act(async () => {
      expect(await seen.live!.v1Identity()).toBe('p01pq:meta-under-test');
    });
    expect(signMessage.mock.calls.length).toBe(n);
    expect(deriveMeta).toHaveBeenCalledTimes(1);
  });

  it('switch off: the classic app still asks "Sign to create your keys" first (positive control)', async () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '');
    render(<PayApp />);
    expect(await screen.findByRole('button', { name: /Sign to create your keys/i })).toBeTruthy();
    expect(seen.live).toBeNull();
    expect(signMessage).not.toHaveBeenCalled();
  });
});
