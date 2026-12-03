import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import DocsPage from '@/app/docs/page';
import StyxFooter from '@/app/_styx/StyxFooter';
import WhitepaperView from '@/app/whitepaper/WhitepaperView';
import ChangelogView from '@/app/changelog/ChangelogView';
import { loadChangelogSource } from '@/lib/changelog/source';
import en from '@/i18n/en';
import fr from '@/i18n/fr';

/**
 * Docs essentials (2026-10-07), with the v2 switch on as on styx.cash: the v2 chapter first in /docs, the dated status
 * and the changelog in the footer, the v1 note on the white paper, and the changelog page from docs/CHANGELOG-v2.md.
 * Off, every page is as before.
 */

const REPO = path.resolve(__dirname, '../../../..');
const d = en.v2site.docs;

afterEach(() => vi.unstubAllEnvs());

describe('/docs with the switch on', () => {
  // Since 2026-11-30 (D73) the rail opens on V1 fixed envelopes; the v2 chapter, parked, is next in the rail.
  it('opens on the V1 envelopes chapter: status, what V1 is, what it hides, what it does not, the sources', () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    window.scrollTo = vi.fn();
    render(<DocsPage />);
    const e = en.v2site.envelopeDocs;
    const ch = screen.getByTestId('docs-envelopes');
    expect(within(ch).getByRole('heading', { level: 1 }).textContent).toBe(e.title);
    const text = ch.textContent!;
    for (const s of [e.lede, e.statusBody, e.what1, e.what2, e.what3, e.what4, e.hides1, e.limit1, e.limit2, e.limit3, e.limit4, e.limit5, e.limit6, e.sources]) {
      expect(text).toContain(s);
    }
    expect(within(ch).getByRole('heading', { level: 2, name: e.hidesTitle })).toBeInTheDocument();
    expect(within(ch).getByRole('heading', { level: 2, name: e.limitsTitle })).toBeInTheDocument();
    expect(within(ch).getByRole('link', { name: e.trialLink }).getAttribute('href')).toBe('/enveloppes');
    expect(screen.queryByTestId('docs-v2')).toBeNull();
    expect(screen.getByRole('button', { name: e.title })).toBeInTheDocument();
    expect(text).not.toMatch(/github/i);
  });

  it('pins what the envelope chapter says, with its sources and dates, in English and in French', () => {
    const e = en.v2site.envelopeDocs;
    const f = fr.v2site.envelopeDocs;
    // Faces and doors: packages/pool-core/envelope-runtime/src/fixedEnvelope.ts, read 2026-11-30.
    expect(e.what1).toMatch(/1, 2, 3 or 4 SOL, then 5 to 100 SOL in steps of 5, 24 values/);
    expect(e.what2).toMatch(/nine doors: 1, 2, 3, 4, 5, 10, 20, 50 and 100 SOL/);
    expect(f.what1).toMatch(/1, 2, 3 ou 4 SOL, puis de 5 à 100 SOL par pas de 5, soit 24 montants/);
    expect(f.what2).toMatch(/neuf portes : 1, 2, 3, 4, 5, 10, 20, 50 et 100 SOL/);
    // What it hides: staticAddr.ts (the record has no payer field); the relay signs (on-chain read, 2026-11-30).
    expect(e.hides1).toMatch(/never appears in a payment/);
    expect(e.hides1).toMatch(/no field for the payer/);
    expect(f.hides1).toMatch(/aucun champ pour le payeur/);
    // D72: the timing residual, stated as a limit with its source and date, never as a protection.
    expect(e.limit1).toMatch(/simulation of 2026-11-27.*99\.89 %.*1\.43 deposits a day.*run2-hold-adaptive, table T1/);
    expect(e.limit1).toMatch(/not a protection\.$/);
    expect(f.limit1).toMatch(/simulation du 2026-11-27.*99,89 %.*1,43 dépôt par jour.*run2-hold-adaptive, tableau T1/);
    expect(e.limit2).toMatch(/smaller still/);
    expect(e.limit3).toMatch(/^Deposits are public/);
    expect(e.limit4).toMatch(/Styx runs both/);
    expect(f.limit4).toMatch(/Styx exploite les deux/);
    expect(e.limit5).toMatch(/^A warning, not a stop/);
    expect(e.limit6).toMatch(/Neither Tor nor the private route protects every payment/);
    // v1-route 2026-12-03: the envelope wallet under Tor (EnvelopeTor.test.tsx, envelopeRoute.test.ts, the onion
    // gateway's test-routes.sh), said with what was not tested: Tor Browser itself and the real Tor network
    expect(e.limit6).toMatch(/^Tor Browser: .*our \.onion address.*chain reads, its deposits and its payments.*"Through Tor"/);
    expect(e.limit6).toMatch(/Tested on 2026-12-03 .*not yet in Tor Browser itself or on the real Tor network\./);
    expect(f.limit6).toMatch(/Testé le 2026-12-03 .*pas encore dans Tor Browser lui-même ni sur le vrai réseau Tor\./);
    expect(f.limit6).toMatch(/« Par Tor »/);
    expect(f.limit6).toMatch(/Ni Tor ni la route privée ne protègent chaque paiement/);
    for (const d of [e, f]) expect(d.limit6).not.toMatch(new RegExp('probabl|likely|[\\u2013\\u2014]'));
    for (const d of [e, f]) {
      expect(d.statusBody).toMatch(/2026-11-30/);
      expect(d.statusBody).toMatch(/externally audited|audit externe/i);
      expect(d.statusBody).toMatch(/devnet/i);
    }
  });

  it('keeps the v2 chapter, parked, next in the rail: status, today, dated figures, the two programs, how it is built, the five limits', () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    window.scrollTo = vi.fn();
    render(<DocsPage />);
    fireEvent.click(screen.getByRole('button', { name: d.title }));
    const ch = screen.getByTestId('docs-v2');
    expect(d.title).toMatch(/parked/);
    expect(ch.textContent).toContain(d.lede);
    expect(within(ch).getByRole('heading', { level: 1 }).textContent).toBe(d.title);
    const text = ch.textContent!;
    for (const s of [d.statusBody, d.today3, d.today4, d.speedNote, d.depositFeeNote, d.built3, d.built4, d.tor2, d.tor5, d.tor7, d.tor8, en.v2.page.limit4Body, en.v2.page.limit5Body]) {
      expect(text).toContain(s);
    }
    for (const id of ['GbVM5yvetrSD194Hnn1BXnR56F8ZWNKnij7DoVP9j27c', 'DpqfTShwGBKQVe21EDHpg6rxkWsMYVVmbMUuK33nnAJN']) {
      expect(within(ch).getByText(id).closest('a')!.getAttribute('href')).toBe(`https://explorer.solana.com/address/${id}?cluster=devnet`);
    }
    expect(within(ch).getByRole('heading', { level: 2, name: d.torTitle })).toBeInTheDocument();
    expect(within(ch).getByRole('link', { name: d.changelogLink }).getAttribute('href')).toBe('/changelog');
    expect(screen.getByRole('button', { name: d.title })).toBeInTheDocument();
    expect(text).not.toMatch(/github/i);
  });

  it('off: no v2 chapter', () => {
    window.scrollTo = vi.fn();
    render(<DocsPage />);
    expect(screen.queryByTestId('docs-v2')).toBeNull();
    expect(screen.queryByRole('button', { name: d.title })).toBeNull();
    expect(screen.queryByTestId('docs-envelopes')).toBeNull();
  });
});

describe('the footer', () => {
  it('on: the dated status and a link to the changelog; off: today', () => {
    const off = render(<StyxFooter />).container;
    expect(off.textContent).toContain(en.footer.caveat);
    expect(off.querySelector('a[href="/changelog"]')).toBeNull();
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    const on = render(<StyxFooter />).container;
    expect(on.textContent).toContain(en.v2site.footer.caveat);
    expect(on.querySelector('a[href="/changelog"]')!.textContent).toBe(en.v2site.footer.changelog);
  });
});

describe('the white paper', () => {
  const PAPER = '# A paper\n\n## 1. One\n\nText.\n';
  it('on: says it describes v1 and links the v2 paper and the changelog, outside the print', () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    render(<WhitepaperView source={PAPER} pdfAvailable={false} />);
    const note = screen.getByTestId('whitepaper-v1-note');
    expect(note.textContent).toContain(en.v2site.whitepaper.v1Body);
    expect(note.className).toContain('wp-noprint');
    const hrefs = within(note).getAllByRole('link').map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual(['/whitepaper', '/changelog']);
  });
  it('off: no note', () => {
    render(<WhitepaperView source={PAPER} pdfAvailable={false} />);
    expect(screen.queryByTestId('whitepaper-v1-note')).toBeNull();
  });
});

describe('docs/CHANGELOG-v2.md and /changelog', () => {
  const md = readFileSync(path.join(REPO, 'docs/CHANGELOG-v2.md'), 'utf8');

  it('the file: dated status, every line backed, the wording rules', () => {
    expect(md).toMatch(/^# Styx v2 changelog/m);
    expect(md).toMatch(/devnet/);
    expect(md).toMatch(/2026-10-07/);
    expect(md).toMatch(/Not externally audited/);
    const lines = md.split('\n').filter((l) => l.startsWith('- **'));
    expect(lines.length).toBeGreaterThanOrEqual(10);
    for (const l of lines) expect(l, l.slice(0, 60)).toMatch(/Backed by:/);
    expect(md).not.toMatch(/[–—]/);
    expect(md).not.toMatch(/github\.com|open.source|source.available|zero.knowledge|untraceab|unlinkab|trustless|impossible|128.bit|everlasting|about 7 s/i);
    // point 82: timing is stated as a limit, never as a protection
    expect(md).toMatch(/does not protect you against this in quiet periods/);
    // v2 subscriptions are not advertised
    expect(md).toMatch(/Subscriptions are parked for deeper work/);
  });

  it('the page renders it, with the dated status', () => {
    render(<ChangelogView source={loadChangelogSource()} />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Styx v2 changelog');
    expect(screen.getByTestId('changelog').textContent).toContain(en.v2site.status.body);
    expect(screen.getByRole('heading', { name: 'Known limits' })).toBeInTheDocument();
  });
});
