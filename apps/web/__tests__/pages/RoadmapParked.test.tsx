import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import RoadmapPage from '@/app/roadmap/page';

/**
 * /roadmap with the v2 switch on, since 2026-11-30 (founder decision D73): v2 is parked in the docs, its app stays
 * open, and V1 fixed envelopes are what runs on devnet (deployed 2026-11-29). So v2 leaves "In progress", the
 * envelopes lead Privacy Core, and v2 sits under them marked parked. The switch off is RoadmapPage.test.tsx.
 */
describe('/roadmap with the v2 switch on: V1 envelopes run, v2 is parked (D73, 2026-11-30)', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    render(<RoadmapPage />);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('keeps v2 out of the in-progress phase, which is open on mount', () => {
    expect(screen.getByText('IN PROGRESS')).toBeInTheDocument();
    const steps = document.querySelector('.styx-roadmap-steps') as HTMLElement;
    expect(within(steps).queryByText('Styx v2')).toBeNull();
    expect(within(steps).getByText('External Security Audit')).toBeInTheDocument();
    expect(within(steps).getByText('Mainnet Launch')).toBeInTheDocument();
    // D78 (founder, 2026-11-30): mainnet is for V1 fixed envelopes, with no date.
    expect(within(steps).getByText(en.v2site.roadmap.mainnetDesc)).toBeInTheDocument();
    expect(within(steps).queryByText(/Mainnet is for v2 only/)).toBeNull();
  });

  it('lists V1 fixed envelopes as in use and v2 as parked, at the top of Privacy Core', () => {
    fireEvent.click(screen.getByRole('button', { name: /SHIPPED/ }));
    const rows = Array.from(document.querySelectorAll('.styx-roadmap-shipped > li'));
    const envelopes = rows[0] as HTMLElement;
    const v2 = rows[1] as HTMLElement;
    expect(envelopes.getAttribute('data-state')).toBe('done');
    expect(within(envelopes).getByText(en.v2site.roadmap.envelopesTitle)).toBeInTheDocument();
    expect(within(envelopes).getByText(en.v2site.roadmap.envelopesDesc)).toBeInTheDocument();
    expect(v2.getAttribute('data-state')).toBe('parked');
    expect(within(v2).getByText('Styx v2')).toBeInTheDocument();
    expect(within(v2).getByText('Parked since 2026-11-30')).toBeInTheDocument();
    expect(within(v2).getByText(en.v2site.roadmap.v2Desc)).toBeInTheDocument();
  });

  it('counts parked v2 with paused work, never as in use', () => {
    const legend = document.querySelector('.styx-roadmap-legend') as HTMLElement;
    const count = (state: string) =>
      Number(legend.querySelector(`li[data-state="${state}"] .styx-roadmap-legend-count`)?.textContent);
    const cells = (state: string) => document.querySelectorAll(`.styx-roadmap-cells > li[data-state="${state}"]`).length;
    for (const state of ['done', 'paused', 'gone', 'now', 'planned']) expect(cells(state)).toBe(count(state));
    expect(count('now')).toBe(3);
  });
});

describe('the roadmap envelope row says what runs and what it does not hide (sources named in the comments)', () => {
  // Faces: packages/pool-core/envelope-runtime/src/fixedEnvelope.ts (ENVELOPE_DENOMINATIONS_SOL), 2026-11-29.
  // Timing: D:/Protocol-01-runs/frontier-2026-11-03/reports/run2-hold-adaptive.txt, T1 row V4, simulation of
  // 2026-11-27, file written 2026-11-28 (founder decision D72, 2026-11-30).
  it('in English and in French', () => {
    const e = en.v2site.roadmap;
    const f = fr.v2site.roadmap;
    expect(e.envelopesDesc).toMatch(/since 2026-11-29/);
    expect(e.envelopesDesc).toMatch(/1, 2, 3 or 4 SOL, then 5 to 100 SOL in steps of 5/);
    expect(e.envelopesDesc).toMatch(/Deposits are public/);
    expect(e.envelopesDesc).toMatch(/simulation of 2026-11-27.*99\.89 %.*1\.43 deposits a day/);
    expect(e.envelopesDesc).toMatch(/Not externally audited, no mainnet\.$/);
    expect(f.envelopesDesc).toMatch(/depuis le 2026-11-29/);
    expect(f.envelopesDesc).toMatch(/1, 2, 3 ou 4 SOL, puis de 5 à 100 SOL par pas de 5/);
    expect(f.envelopesDesc).toMatch(/Les dépôts sont publics/);
    expect(f.envelopesDesc).toMatch(/simulation du 2026-11-27.*99,89 %.*1,43 dépôt par jour/);
    expect(f.envelopesDesc).toMatch(/Pas d’audit externe, pas de mainnet\.$/);
    expect(f.parked).toBe('Mise de côté depuis le 2026-11-30');
  });
});
