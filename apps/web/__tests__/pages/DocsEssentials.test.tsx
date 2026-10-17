import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import DocsPage from '@/app/docs/page';
import StyxFooter from '@/app/_styx/StyxFooter';
import WhitepaperView from '@/app/whitepaper/WhitepaperView';
import ChangelogView from '@/app/changelog/ChangelogView';
import { loadChangelogSource } from '@/lib/changelog/source';
import en from '@/i18n/en';

/**
 * Docs essentials (2026-10-07), with the v2 switch on as on styx.cash: the v2 chapter first in /docs, the dated status
 * and the changelog in the footer, the v1 note on the white paper, and the changelog page from docs/CHANGELOG-v2.md.
 * Off, every page is as before.
 */

const REPO = path.resolve(__dirname, '../../../..');
const d = en.v2site.docs;

afterEach(() => vi.unstubAllEnvs());

describe('/docs with the switch on', () => {
  it('opens on the v2 chapter: status, today, dated figures, the two programs, how it is built, the five limits', () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    window.scrollTo = vi.fn();
    render(<DocsPage />);
    const ch = screen.getByTestId('docs-v2');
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
