import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import StyxHeader from '@/app/_styx/StyxHeader';
import StyxFooter from '@/app/_styx/StyxFooter';
import ExplorerPage from '@/app/explorer/page';
import RoadmapPage from '@/app/roadmap/page';

/**
 * What the review of the redesign found and this pass fixed (2026-09-30), held
 * where a DOM can hold it:
 *
 *  - a phone had no way to the other pages but the footer: the header folds
 *    its links behind a Menu toggle, the SAME nav (one landmark, one copy of
 *    each link), and every label is a dictionary key;
 *  - the French footer printed English headings and links;
 *  - the explorer printed 0 SOL, 0 notes and 0 pools before any snapshot;
 *  - the roadmap's phase tiles repeated the counts above them, and the shipped
 *    one (44) contradicted the note under the squares.
 */

afterEach(cleanup);

describe('the header on a phone', () => {
  it('folds the same links behind one toggle, and opens and closes them', () => {
    render(<StyxHeader />);
    const toggle = screen.getByRole('button', { name: en.nav.menu });
    const nav = screen.getByRole('navigation');
    expect(toggle).toHaveAttribute('aria-controls', nav.id);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(nav).toHaveAttribute('data-open', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(toggle.textContent).toContain(en.nav.close);
    expect(nav).toHaveAttribute('data-open', 'true');
    // Still one navigation landmark, and the toggle comes before the links.
    expect(screen.getAllByRole('navigation')).toHaveLength(1);
    expect(toggle.compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Escape closes it and gives focus back to the toggle.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(document.activeElement).toBe(toggle);
  });

  it('closes when a link in it is followed', () => {
    render(<StyxHeader />);
    const toggle = screen.getByRole('button', { name: en.nav.menu });
    fireEvent.click(toggle);
    fireEvent.click(within(screen.getByRole('navigation')).getByRole('link', { name: en.nav.docs }));
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });

  // [2026-09-30] Spizz's minimal bar: four links in the wide bar, and the
  // menu lists every destination (the rest are marked data-more).
  it('takes every label from the dictionary, so the French bar is French', () => {
    render(<StyxHeader />);
    const labels = within(screen.getByRole('navigation'))
      .getAllByRole('link')
      .map((a) => a.textContent);
    expect(labels).toEqual([
      en.nav.docs,
      en.nav.roadmap,
      en.nav.explorer,
      en.footer.whitepaper,
      en.footer.updates,
      en.footer.extensionPaused,
      en.founder.pageLabel,
      en.nav.careers,
      en.waitlist.navLabel,
    ]);
    expect(within(screen.getByRole('banner')).getByRole('link', { name: en.nav.connect })).toHaveAttribute('href', '/app');
    expect(fr.waitlist.navLabel).not.toBe(en.waitlist.navLabel);
    expect(fr.founder.pageLabel).not.toBe(en.founder.pageLabel);
    expect(fr.nav.close).not.toBe(en.nav.close);
    expect(fr.nav.connect).not.toBe(en.nav.connect);
    expect(fr.nav.language).not.toBe(en.nav.language);
  });

  it('lists every footer destination in the menu, so a phone reaches them all', () => {
    const { unmount } = render(<StyxFooter />);
    const footerHrefs = Array.from(document.querySelectorAll('footer a'))
      .map((a) => a.getAttribute('href') ?? '')
      // The legal row, the admin entrance, the socials and /app (the bar's Connect) are not menu rows.
      .filter((href) => href.startsWith('/') && !/^\/(privacy|terms|licenses|security|admin|app)\b/.test(href));
    unmount();
    render(<StyxHeader />);
    const menuHrefs = within(screen.getByRole('navigation'))
      .getAllByRole('link')
      .map((a) => a.getAttribute('href'));
    expect(footerHrefs.length).toBeGreaterThan(0);
    for (const href of footerHrefs) expect(menuHrefs).toContain(href);
  });

  it('switches the language from the bar and marks the one in use', () => {
    render(<StyxHeader />);
    const group = within(screen.getByRole('navigation')).getByRole('group', { name: en.nav.language });
    const french = within(group).getByRole('button', { name: 'FR' });
    expect(french).toHaveAttribute('aria-pressed', 'false');
    // useLocale is mocked in __tests__/setup.tsx (English, setLocale a bare spy); what is pinned here is the markup.
    expect(within(group).getByRole('button', { name: 'EN' })).toHaveAttribute('aria-pressed', 'true');
    expect(french).toHaveAttribute('title', en.nav.langFr);
  });

  it('is paper until a script has read the scroll, even over a scene', () => {
    const { container } = render(<StyxHeader overlay />);
    // No data-rest in the first render: with scripts off the bar never goes clear over the page.
    expect(container.querySelector('header')?.getAttribute('data-rest')).not.toBe('true');
  });
});

describe('the footer', () => {
  it('prints every heading and link from the dictionary, in both locales', () => {
    render(<StyxFooter />);
    for (const key of ['colProtocol', 'colDevelopers', 'colProject'] as const) {
      expect(screen.getByText(en.footer[key], { selector: '.styx-footer-col-title' })).toBeInTheDocument();
      expect(fr.footer[key]).toBeTruthy();
    }
    for (const key of [
      'devnetApp',
      'explorer',
      'roadmap',
      'updates',
      'documentation',
      'founder',
      'careers',
      'waitlist',
    ] as const) {
      expect(screen.getByRole('link', { name: en.footer[key] })).toBeInTheDocument();
      expect(fr.footer[key]).toBeTruthy();
    }
    // /sdk-demo left the footer on 2026-10-16 with the retired v1 SDKs.
    expect(screen.queryByRole('link', { name: en.footer.sdkDemo })).toBeNull();
    // The French ones were English literals before 2026-09-30.
    expect(fr.footer.colDevelopers).toBe('Développeurs');
    expect(fr.footer.devnetApp).toBe('Application devnet');
    expect(fr.footer.careers).toBe('Recrutement');
  });
});

describe('/explorer before a snapshot', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('prints n/a, not a zero that reads as a reading', async () => {
    global.fetch = vi.fn(() => new Promise(() => {})) as unknown as typeof fetch;
    let view: ReturnType<typeof render> | undefined;
    await act(async () => {
      view = render(<ExplorerPage />);
    });
    const values = Array.from(view!.container.querySelectorAll('.cx-fact-value')).map((v) => v.textContent);
    // The value shielded, the notes, the pools; the circuit count is a constant and stays.
    expect(values.slice(0, 3)).toEqual(['n/a', 'n/a', 'n/a']);
    expect(values[3]).toBe('8');
    expect(screen.queryByText('0 SOL')).toBeNull();
    expect(screen.getByText(en.explorer.sourceWaiting)).toBeInTheDocument();
  });
});

describe('/roadmap', () => {
  it('keeps the counts in one row, and the phase tiles as filters only', () => {
    const { container } = render(<RoadmapPage />);
    const filters = container.querySelector('.styx-roadmap-filters') as HTMLElement;
    const tiles = within(filters).getAllByRole('button');
    expect(tiles.map((b) => b.textContent)).toEqual([en.roadmap.shipped, en.roadmap.inProgress, en.roadmap.planned]);
    expect(filters.textContent).not.toMatch(/\d/);
    // The note under the squares no longer says paused work is "not counted as shipped" under a SHIPPED list
    // that holds it.
    expect(en.roadmap.cellsNote).toMatch(/neither is counted as in use/);
    expect(fr.roadmap.cellsNote).toMatch(/compté comme en service/);
  });
});
