import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { wordsOf } from '@protocol-01/pool-core/keys';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import { PayV2Context, type PayV2Value } from '@/lib/pay-v2/wire';
import type { ScheduleState } from '@/lib/pay-v2/scheduled';

/**
 * privacy-2026-11 fix 5 (plan review W4, the restore trap): a restore is refused once the balance this device made holds
 * anything. /app, Advanced: the 24 words of the other balance open it in memory, and its funds move into this balance
 * by private payments to requests of this balance (the scheduled send, its guard, no deposit), one VJS each.
 */

const MAIN = wordsOf(new Uint8Array(32).fill(9));
const OTHER = wordsOf(new Uint8Array(32).fill(4));
const runs = vi.hoisted(() => ({ calls: [] as { wallet: unknown; signer: { sendDeposit: () => Promise<unknown>; address: string }; to: unknown; amountLamports: bigint; pieces: bigint[]; onState: (s: ScheduleState) => void }[] }));
vi.mock('@/lib/pay-v2/scheduled', async (orig) => ({
  ...(await orig<object>()),
  scheduleSend: (o: (typeof runs.calls)[number]) => {
    runs.calls.push(o);
    return { cancel: vi.fn(), done: Promise.resolve() };
  },
}));

const params = () => ({ F: 650_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10_000_000_000n });
const b = en.v2.bringIn;

function other(o: { ready: bigint; moves: (bigint | null)[] }) {
  const listeners: (() => void)[] = [];
  let ready = o.ready;
  const w = {
    poolParams: params,
    balance: () => ({ v2: { ready, maturing: [{ v: 1_000_000n }] }, v1: { lamports: 0n }, totalLamports: ready }),
    syncState: () => ({ everSynced: true }),
    moveAmount: vi.fn(() => o.moves[0] ?? null),
    on: (cb: () => void) => (listeners.push(cb), () => {}),
  };
  return { w, settle: (left: bigint) => ((ready = left), o.moves.shift(), listeners.forEach((l) => l())) };
}

async function show(o: { ready: bigint; moves: (bigint | null)[] }) {
  runs.calls.length = 0;
  const main = { createRequest: vi.fn(async () => ({ id: 'r', text: 'Q'.repeat(311) })), poolParams: params, on: () => () => {} };
  const p = other(o);
  const close = vi.fn();
  const seen: string[][] = [];
  const given: string[][] = [];
  const open = vi.fn(async (w: string[]) => {
    seen.push([...w]);
    given.push(w);
    return { wallet: p.w, close };
  });
  const value = {
    wallet: main,
    depositSigner: null,
    privateBalance: { words: async () => [...MAIN], cannotOpen: false },
    partnerBalance: { open },
  } as unknown as PayV2Value;
  const { default: BringInBalance } = await import('@/components/pay/v2/BringInBalance');
  const r = render(
    <PayV2Context.Provider value={value}>
      <BringInBalance />
    </PayV2Context.Provider>,
  );
  return { main, p, open, close, r, seen, given };
}

const typeWords = (words: string[]) => {
  fireEvent.click(screen.getByTestId('v2-bring-in-start'));
  fireEvent.change(screen.getByTestId('v2-bring-in-words'), { target: { value: `  ${words.join('   ').toUpperCase()} ` } });
  fireEvent.click(screen.getByTestId('v2-bring-in-open'));
};

describe('privacy-2026-11 fix 5: bring in another private balance', () => {
  it('opens it from its words, in memory, then moves it one VJS at a time to requests of this balance, never a deposit', async () => {
    const { main, p, open, close, r, seen, given } = await show({ ready: 3_200_000_000n, moves: [2_999_350_000n, 199_350_000n, null] });
    typeWords(OTHER);
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    expect(seen).toEqual([OTHER]);
    // the words handed over are wiped once the balance is open
    await waitFor(() => expect(given[0].every((x) => x === '')).toBe(true));
    expect((await screen.findByTestId('v2-bring-in-balance')).textContent).toBe('That balance holds 3.2 SOL. (0.001 SOL arriving)');
    // the words left the field
    expect(screen.queryByTestId('v2-bring-in-words')).toBeNull();
    fireEvent.click(screen.getByTestId('v2-bring-in-move'));
    await waitFor(() => expect(runs.calls).toHaveLength(1));
    expect(main.createRequest).toHaveBeenCalledWith({ amountLamports: 2_999_350_000n });
    expect(runs.calls[0]).toMatchObject({ wallet: p.w, to: { kind: 'request', text: 'Q'.repeat(311) }, amountLamports: 2_999_350_000n, pieces: [] });
    await expect(runs.calls[0].signer.sendDeposit()).rejects.toThrow('no deposit');
    // while it waits for the guard: no second move
    act(() => runs.calls[0].onState({ phase: 'waiting', waitSeconds: 60 } as ScheduleState));
    expect(screen.queryByTestId('v2-bring-in-move')).toBeNull();
    // it lands: said, and the next part is offered
    act(() => runs.calls[0].onState({ phase: 'sent', slot: 1n }));
    act(() => p.settle(200_000_000n));
    expect(screen.getByTestId('v2-bring-in-moved').textContent).toBe('2.99935 SOL moved into this balance.');
    expect(screen.getByTestId('v2-bring-in-move').textContent).toBe('Move the next 0.19935 SOL into this balance');
    fireEvent.click(screen.getByTestId('v2-bring-in-move'));
    await waitFor(() => expect(runs.calls).toHaveLength(2));
    expect(runs.calls[1].amountLamports).toBe(199_350_000n);
    act(() => runs.calls[1].onState({ phase: 'sent', slot: 2n }));
    act(() => p.settle(0n));
    expect(screen.getByTestId('v2-bring-in-moved').textContent).toBe('3.1987 SOL moved into this balance.');
    expect(screen.queryByTestId('v2-bring-in-move')).toBeNull();
    r.unmount();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('a double click moves once', async () => {
    const { main } = await show({ ready: SOL_(1), moves: [999_350_000n] });
    typeWords(OTHER);
    const move = await screen.findByTestId('v2-bring-in-move');
    act(() => {
      fireEvent.click(move);
      fireEvent.click(move);
    });
    await waitFor(() => expect(runs.calls).toHaveLength(1));
    expect(main.createRequest).toHaveBeenCalledTimes(1);
  });

  it('this balance\'s own words, or words that are not 24: refused, nothing opened', async () => {
    const { open } = await show({ ready: SOL_(1), moves: [999_350_000n] });
    typeWords(MAIN);
    expect((await screen.findByRole('alert')).textContent).toBe(b.own);
    fireEvent.change(screen.getByTestId('v2-bring-in-words'), { target: { value: OTHER.slice(0, 23).join(' ') } });
    fireEvent.click(screen.getByTestId('v2-bring-in-open'));
    expect((await screen.findByRole('alert')).textContent).toBe(en.v2.restore.invalid);
    expect(open).not.toHaveBeenCalled();
  });

  it('too little to move after the fee: said, no button', async () => {
    await show({ ready: 2_000_000n, moves: [null] });
    typeWords(OTHER);
    expect((await screen.findByTestId('v2-bring-in-balance')).textContent).toContain('0.002 SOL');
    expect(screen.queryByTestId('v2-bring-in-move')).toBeNull();
    expect(document.body.textContent).toContain('Too little to move');
  });

  it('the restore refusal points to it; English and French, no dash', () => {
    expect(en.v2.restore.notEmpty).toContain(b.title);
    expect(fr.v2.restore.notEmpty).toContain(fr.v2.bringIn.title);
    for (const x of [...Object.values(b), ...Object.values(fr.v2.bringIn), en.v2.restore.notEmpty, fr.v2.restore.notEmpty]) expect(x).not.toMatch(/[–—]/);
  });
});

function SOL_(n: number) {
  return BigInt(n) * 1_000_000_000n;
}
