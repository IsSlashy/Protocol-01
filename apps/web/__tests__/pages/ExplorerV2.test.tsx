/**
 * /explorer with the v2 switch on (founder point 52): the v2 counter first, then the v2 observer test and proof, then
 * "v1 (fallback)" with every v1 figure, pool and circuit; a missing v2 figure prints "n/a", never 0. With the switch
 * off the page is the v1 page (contentPages.test.tsx and ReviewFixes.test.tsx keep asserting it).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import ExplorerPage from '@/app/explorer/ExplorerView';
import type { NetworkMetrics } from '@/lib/metrics/types';
import type { V2Metrics } from '@/lib/metrics/v2';

const V1: NetworkMetrics = {
  live: true,
  network: 'devnet',
  snapshotAt: Date.now(),
  tvlByToken: { SOL: 12, USDC: 0, USDT: 0 },
  totalNotes: 12,
  activePools: 1,
  pools: [{ token: 'SOL', denomination: 1, noteCount: 12, tvl: 12, address: '6NUS4E5Pexample' }],
  circuits: [],
};

const SIZES = [0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5];

const V2: V2Metrics = {
  live: true,
  network: 'devnet',
  snapshotAt: Date.now(),
  notes: 2075,
  poolTxs: 723,
  solHeld: 29.32623152,
  checkpoints: 1916,
  checkpointAgeSec: 130,
  deposits: 629,
  doors: SIZES.map((sol, i) => ({ sol, deposits: i === 8 ? 600 : i === 0 ? 29 : 0 })),
  vault: '3ozVH8a3Je83yPi8JehAwfvnbhsXN7j5GHdeHHBRo2Xd',
};

const NULLS: V2Metrics = {
  ...V2,
  live: false,
  notes: null,
  poolTxs: null,
  solHeld: null,
  checkpoints: null,
  checkpointAgeSec: null,
  deposits: null,
  doors: [],
  vault: null,
};

const ex = en.v2site.explorer;
const realFetch = global.fetch;

function serve(v2: V2Metrics | 'never') {
  global.fetch = vi.fn((url: string) => {
    if (url === '/api/metrics/v2') return v2 === 'never' ? new Promise(() => {}) : Promise.resolve({ json: async () => v2 });
    return Promise.resolve({ json: async () => V1 });
  }) as unknown as typeof fetch;
}

async function renderPage() {
  let view: ReturnType<typeof render> | undefined;
  await act(async () => {
    view = render(<ExplorerPage />);
  });
  return view!;
}

describe('/explorer, v2 switch on', () => {
  beforeEach(() => vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1'));
  afterEach(() => {
    vi.unstubAllEnvs();
    global.fetch = realFetch;
  });

  it('opens on the v2 counter, then the v2 crowd, observer test and proof, then v1 (fallback) with every v1 part', async () => {
    serve(V2);
    const { container } = await renderPage();
    const counter = screen.getByTestId('explorer-v2-counter');
    const values = Array.from(counter.querySelectorAll('.cx-fact-value')).map((v) => v.textContent);
    expect(values).toEqual(['2,075', '723', '29.33 SOL', ex.stat.ageMinutes.replace('{n}', '2')]);
    expect(counter.textContent).toContain(ex.stat.checkpointHint.replace('{n}', '1,916'));

    // v2 first, v1 after its heading
    const html = container.innerHTML;
    const at = (s: string) => html.indexOf(s);
    expect(at('explorer-v2-counter')).toBeLessThan(at('explorer-v2-crowd'));
    expect(at('explorer-v2-crowd')).toBeLessThan(at('explorer-v2-observer'));
    expect(at('explorer-v2-observer')).toBeLessThan(at(ex.proof.title));
    expect(at(ex.proof.title)).toBeLessThan(at('explorer-v1-head'));
    expect(at('explorer-v1-head')).toBeLessThan(at(en.explorer.stat.tvl));
    expect(screen.getByText(ex.v1.title)).toBeInTheDocument();

    // the deposits per size: the ten sizes of the snapshot, in order, and the total
    const doors = screen.getByTestId('explorer-v2-doors');
    const keys = Array.from(doors.querySelectorAll('.styx-row-key')).map((k) => k.textContent);
    expect(keys).toEqual([...SIZES.map((s) => `${s} SOL`), ex.crowd.total]);
    expect(doors.textContent).toContain(`600 ${ex.crowd.deposits}`);
    expect(doors.textContent).toContain(`629 ${ex.crowd.deposits}`);

    // ONE v2 crowd (capped squares) next to the v1 pool's 12
    expect(screen.getByTestId('explorer-v2-crowd').querySelectorAll('.cx-explorer-cells > li')).toHaveLength(64);
    expect(screen.getByTestId('explorer-v2-crowd').textContent).toContain('+2,011');

    // v1 kept: its four figures, its pool, its observer test, its eight circuits
    expect(screen.getByText(en.explorer.stat.tvl)).toBeInTheDocument();
    expect(screen.getByText('C7 · spend')).toBeInTheDocument();
    for (let id = 0; id <= 7; id++) expect(screen.getByText(`C${id}`)).toBeInTheDocument();
    expect(screen.getAllByText(en.explorer.circuits.useWeb)).toHaveLength(3);

    // chapters 01 to 06, v2 then v1
    const chapters = Array.from(container.querySelectorAll('.cx-chapter-head .styx-eyebrow span:first-child'))
      .map((s) => s.textContent)
      .filter((s) => /^\d\d$/.test(s ?? ''));
    expect(chapters).toEqual(['01', '02', '03', '04', '05', '06']);

    // the vault link, a pool account
    expect(screen.getByText(V2.vault!)).toBeInTheDocument();
  });

  it('prints n/a for every v2 figure a failed read left null, never a 0', async () => {
    serve(NULLS);
    await renderPage();
    const counter = screen.getByTestId('explorer-v2-counter');
    const values = Array.from(counter.querySelectorAll('.cx-fact-value')).map((v) => v.textContent);
    expect(values).toEqual(['n/a', 'n/a', 'n/a', 'n/a']);
    expect(counter.textContent).not.toMatch(/\b0 SOL\b/);
    expect(screen.getByTestId('explorer-v2-doors').textContent).toBe('n/a');
    expect(screen.getByTestId('explorer-v2-crowd').querySelectorAll('.cx-explorer-cells > li')).toHaveLength(0);
  });

  it('a count still running shows n/a per size, and says it is counting', async () => {
    serve({ ...V2, deposits: null, doors: SIZES.map((sol) => ({ sol, deposits: null })) });
    await renderPage();
    const doors = screen.getByTestId('explorer-v2-doors');
    expect(doors.textContent).toContain(ex.crowd.doorsCounting);
    expect(doors.textContent).not.toMatch(/\b0 deposits/);
  });

  it('before a snapshot: n/a and the waiting line', async () => {
    serve('never');
    await renderPage();
    const values = Array.from(screen.getByTestId('explorer-v2-counter').querySelectorAll('.cx-fact-value')).map((v) => v.textContent);
    expect(values).toEqual(['n/a', 'n/a', 'n/a', 'n/a']);
    expect(screen.getByText(ex.sourceWaiting)).toBeInTheDocument();
  });
});

describe('/explorer, v2 switch off', () => {
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('reads no v2 route and shows no v2 part', async () => {
    serve(V2);
    await renderPage();
    expect((global.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])).not.toContain('/api/metrics/v2');
    expect(screen.queryByTestId('explorer-v2-counter')).toBeNull();
    expect(screen.queryByTestId('explorer-v1-head')).toBeNull();
  });
});

describe('the v2 explorer words', () => {
  const leaves = (o: unknown): string[] =>
    typeof o === 'string' ? [o] : o && typeof o === 'object' ? Object.values(o).flatMap(leaves) : [];
  const all = [...leaves(en.v2site.explorer), ...leaves(fr.v2site.explorer)];

  it('carry no em dash and none of the banned claims', () => {
    for (const s of all) {
      expect(s).not.toMatch(/—/);
      expect(s).not.toMatch(/untraceable|trustless|\bfirst\b|128[ -]bits?|intraçable|zero[-\s]?knowledge/i);
    }
  });

  it('state the scope: devnet, not externally audited', () => {
    expect(ex.proof.scope).toMatch(/Devnet only\. Not externally audited\./);
    expect(fr.v2site.explorer.proof.scope).toMatch(/Devnet uniquement\. Pas d’audit externe\./);
    expect(ex.crowd.subtitle).toMatch(/includes spent notes/);
  });
});
