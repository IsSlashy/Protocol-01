import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { partnerBalanceWords, wordsOf } from '@protocol-01/pool-core/keys';
import { PayV2Context, type PayV2Value } from '@/lib/pay-v2/wire';
import type { ScheduleState } from '@/lib/pay-v2/scheduled';

/**
 * sdkv2-2026-10-17 (founder pick): /app lists the balances its 24 words open on the partner sites Styx knows, opened
 * in memory from the derived words, and moves one into this balance with one button: a private payment to a request
 * of this balance, through the usual guard.
 */

const MAIN = wordsOf(new Uint8Array(32).fill(9));
const runs = vi.hoisted(() => ({ calls: [] as { wallet: unknown; to: unknown; amountLamports: bigint; pieces: bigint[]; onState: (s: ScheduleState) => void }[] }));
vi.mock('@/lib/pay-v2/scheduled', async (orig) => ({
  ...(await orig<object>()),
  scheduleSend: (o: (typeof runs.calls)[number]) => {
    runs.calls.push(o);
    return { cancel: vi.fn(), done: Promise.resolve() };
  },
}));

// the mechanism, on Loofta's entry alone; the last test reads the build's whole list
const list = vi.hoisted(() => ({ only: 'loofta' as string | null }));
vi.mock('@/lib/embed/integrators', async (orig) => {
  const real = await orig<typeof import('@/lib/embed/integrators')>();
  return { ...real, integrators: () => real.integrators().filter((i) => list.only === null || i.id === list.only) };
});

const params = () => ({ F: 650_000n, V_min: 2_250_000n, V_exit: 1_600_000n });
function partner(ready: bigint) {
  return {
    poolParams: params,
    balance: () => ({ v2: { ready, maturing: [] }, v1: { lamports: 0n }, totalLamports: ready }),
    syncState: () => ({ everSynced: true }),
    claimRefunds: () => [{ id: 'c', lamports: 1n, tExp: 1n, link: null, claimed: false }],
    on: () => () => {},
  };
}

async function show(ready: bigint) {
  const main = { createRequest: vi.fn(async () => ({ id: 'r', text: 'Q'.repeat(311) })), poolParams: params, on: () => () => {} };
  const p = partner(ready);
  const close = vi.fn();
  const seen: string[][] = [];
  // a copy at call time: the component wipes its copy of the words once the balance is open
  const open = vi.fn(async (w: string[]) => {
    seen.push([...w]);
    return { wallet: p, close };
  });
  const value = {
    wallet: main,
    depositSigner: null,
    privateBalance: { words: async () => [...MAIN], cannotOpen: false },
    partnerBalance: { open },
  } as unknown as PayV2Value;
  const { default: PartnerBalances } = await import('@/components/pay/v2/PartnerBalances');
  const r = render(
    <PayV2Context.Provider value={value}>
      <PartnerBalances />
    </PayV2Context.Provider>,
  );
  return { main, p, open, close, r, seen };
}

describe('/app: balances on partner sites', () => {
  it('opens each known partner balance from the derived words only, shows it, and moves it with one button', async () => {
    runs.calls.length = 0;
    const { main, p, open, close, r, seen } = await show(5_000_000n);
    fireEvent.click(screen.getByTestId('v2-partner-look'));
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    expect(seen).toEqual([partnerBalanceWords(MAIN, 'loofta')]);
    expect(JSON.stringify(seen)).not.toContain(MAIN.join(' '));
    const row = await screen.findByTestId('v2-partner-loofta');
    expect(row.textContent).toContain('Loofta: 0.005 SOL');
    expect(row.textContent).toContain('1 unclaimed links');
    fireEvent.click(screen.getByTestId('v2-partner-sweep'));
    await waitFor(() => expect(runs.calls).toHaveLength(1));
    // the whole ready balance less the fee, to a request of this balance, no deposit
    expect(main.createRequest).toHaveBeenCalledWith({ amountLamports: 4_350_000n });
    expect(runs.calls[0]).toMatchObject({ wallet: p, to: { kind: 'request', text: 'Q'.repeat(311) }, amountLamports: 4_350_000n, pieces: [] });
    act(() => runs.calls[0].onState({ phase: 'sent', slot: 1n }));
    expect(screen.getByTestId('v2-partner-moved').textContent).toBe('0.00435 SOL moved into this balance.');
    r.unmount();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('the message says the amount moved after the partner balance drops, and a double click moves once (r10)', async () => {
    // r10 (devnet 2026-10-17): once the sweep landed, the partner balance read 0 and the message said
    // "0.00-65 SOL moved" (its ready less the fee, read again); and the button stayed while the request was made
    runs.calls.length = 0;
    const { main, p } = await show(5_000_000n);
    let ready = 5_000_000n;
    const listeners: (() => void)[] = [];
    Object.assign(p, {
      balance: () => ({ v2: { ready, maturing: [] }, v1: { lamports: 0n }, totalLamports: ready }),
      on: (cb: () => void) => {
        listeners.push(cb);
        return () => {};
      },
    });
    let made: (v: { id: string; text: string }) => void = () => {};
    main.createRequest = vi.fn(() => new Promise<{ id: string; text: string }>((ok) => (made = ok)));
    fireEvent.click(screen.getByTestId('v2-partner-look'));
    const sweep = await screen.findByTestId('v2-partner-sweep');
    // two clicks before the screen is drawn again (one batch): the second must not start another sweep
    act(() => {
      fireEvent.click(sweep);
      fireEvent.click(sweep);
    });
    expect(screen.queryByTestId('v2-partner-sweep')).toBeNull();
    await act(async () => made({ id: 'r', text: 'Q'.repeat(311) }));
    expect(main.createRequest).toHaveBeenCalledTimes(1);
    expect(runs.calls).toHaveLength(1);
    // it lands: the partner balance is spent, then the run says sent
    ready = 0n;
    act(() => listeners.forEach((l) => l()));
    act(() => runs.calls[0].onState({ phase: 'sent', slot: 1n }));
    expect(screen.getByTestId('v2-partner-moved').textContent).toBe('0.00435 SOL moved into this balance.');
    expect(screen.getByTestId('v2-partner-loofta').textContent).toContain('Loofta: 0 SOL');
  });

  it('a balance too small to move after the fee offers no button', async () => {
    runs.calls.length = 0;
    await show(2_000_000n);
    fireEvent.click(screen.getByTestId('v2-partner-look'));
    await screen.findByTestId('v2-partner-loofta');
    expect(screen.queryByTestId('v2-partner-sweep')).toBeNull();
    expect(screen.getByTestId('v2-partner-loofta').textContent).toContain('Too little to move');
  });

  it('framedesign-2026-10-20: every partner of the build, the hosted concept demo apart from Loofta by its own name and words', async () => {
    list.only = null;
    try {
      const { open, seen } = await show(0n);
      fireEvent.click(screen.getByTestId('v2-partner-look'));
      await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
      expect(seen).toEqual([partnerBalanceWords(MAIN, 'loofta'), partnerBalanceWords(MAIN, 'loofta-concept')]);
      expect((await screen.findByTestId('v2-partner-loofta')).textContent).toMatch(/^Loofta: /);
      expect((await screen.findByTestId('v2-partner-loofta-concept')).textContent).toMatch(/^Loofta demo: /);
    } finally {
      list.only = 'loofta';
    }
  });
});
