import { describe, it, expect, afterEach } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import TermsPage from '@/app/terms/page';
import LicensesPage from '@/app/licenses/page';
import PrivacyPolicy from '@/app/privacy/page';
import NotFound from '@/app/not-found';
import { metadata as adminMetadata } from '@/app/admin/layout';
import { metadata as waitlistAdminMetadata } from '@/app/admin/waitlist/layout';

/**
 * The legal pages, the 404 and the admin routes after the redesign on the front
 * end Spizz made for Styx (2026-09-30).
 *
 * What the restyle must not change, and what it added:
 *  - a legal document is readable without JavaScript: no part of /privacy,
 *    /terms or /licenses starts hidden behind a reveal (Reveal renders
 *    data-revealed="false", which styx.css sets to opacity 0);
 *  - the hero is paper with the words first, as Spizz's docs open, so the
 *    document starts at the top of the page (review of 2026-09-30) and reads
 *    the same with scripts off; since the founder's choice of 2026-09-30 the
 *    calm river shows in a narrow band down each margin behind it (pattern 3,
 *    MastWaves), a decorative layer that hides nothing and moves no word;
 *  - /terms keeps its thirteen clauses, their anchors and their numbers, and
 *    the contents on the left point at exactly those clauses;
 *  - the 404 speaks from the dictionary in both locales, keeps its two ways
 *    back, and no longer carries the retired brand;
 *  - the internal dashboards ask crawlers not to index them.
 *
 * The wording of the Terms is not re-asserted here beyond a few load-bearing
 * sentences: the restyle kept every word, and the Terms are for the founder
 * and counsel to change, not for a test to freeze.
 */

afterEach(cleanup);

describe('legal documents render in full without scripts', () => {
  it.each([
    ['/privacy', () => render(<PrivacyPolicy />)],
    ['/terms', () => render(<TermsPage />)],
    ['/licenses', () => render(<LicensesPage />)],
  ])('%s hides nothing behind a reveal', (_route, draw) => {
    const { container } = draw();
    expect(container.querySelectorAll('[data-revealed="false"]')).toHaveLength(0);
  });

  it.each([
    ['/privacy', () => render(<PrivacyPolicy />)],
    ['/terms', () => render(<TermsPage />)],
    ['/licenses', () => render(<LicensesPage />)],
  ])('%s opens on a paper hero with its title, the side bands of the river behind it', (_route, draw) => {
    const { container } = draw();
    const hero = container.querySelector('.styx-legal-hero') as HTMLElement | null;
    expect(hero).not.toBeNull();
    // The title is a real h1, in the hero, outside the decorative layer.
    const h1 = hero?.querySelector('h1');
    expect(h1?.textContent?.trim()).toBeTruthy();
    expect(h1?.closest('.cx-waves')).toBeNull();
    // Pattern 3: the river's layer is aria-hidden, and stays hidden until its veil is drawn (never, in a DOM
    // with no 2D canvas), so the hero is paper with the words on it, as with scripts off.
    expect(hero?.dataset.waves).toBe('sides');
    const waves = hero?.querySelector('.cx-waves') as HTMLElement | null;
    expect(waves?.getAttribute('aria-hidden')).toBe('true');
    expect(waves?.dataset.drawn).toBeUndefined();
    expect(waves?.querySelector('img')?.getAttribute('src')).toBe('/styx/calm-river.jpg');
    // The old stage is not back: no landing veil anchors in the document.
    expect(hero?.querySelector('[data-veil-anchor], [data-veil-clear]')).toBeNull();
  });
});

describe('/terms: the clauses and their contents', () => {
  it('keeps thirteen clauses, numbered and addressable', () => {
    const { container } = render(<TermsPage />);
    for (let n = 1; n <= 13; n += 1) {
      const id = `clause-${String(n).padStart(2, '0')}`;
      const clause = container.querySelector(`section#${id}`);
      expect(clause, id).not.toBeNull();
      // The clause number reaches a screen reader through the heading itself.
      expect(clause?.querySelector('h2')?.textContent).toMatch(new RegExp(`^Clause ${n}: `));
    }
  });

  it('lists exactly those clauses in its contents', () => {
    render(<TermsPage />);
    const contents = screen.getByRole('navigation', { name: 'Clauses' });
    const hrefs = within(contents)
      .getAllByRole('link')
      .map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual(
      Array.from({ length: 13 }, (_v, i) => `#clause-${String(i + 1).padStart(2, '0')}`),
    );
  });

  it('keeps the admission, the privacy limitations and the governing law', () => {
    const { container } = render(<TermsPage />);
    const text = container.textContent ?? '';
    expect(text).toMatch(/Styx Protocol is experimental software deployed on Solana devnet\./);
    expect(text).toMatch(/Neither\s+makes you anonymous\./);
    expect(text).toMatch(/Do not\s+rely on the Services to keep an activity secret\./);
    expect(text).toMatch(/governed by and construed in accordance with\s+the laws of France/);
    expect(text).toMatch(/PolyForm Strict 1\.0\.0 is not an open-source license\./);
  });
});

describe('/privacy: the contents follow the ten parts', () => {
  it('links each of the ten parts, in order', () => {
    render(<PrivacyPolicy />);
    const contents = screen.getByRole('navigation', { name: en.privacyPolicy.contents });
    const hrefs = within(contents)
      .getAllByRole('link')
      .map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual(Array.from({ length: 10 }, (_v, i) => `#s${i + 1}`));
  });

  it('names the contents in both dictionaries', () => {
    expect(en.privacyPolicy.contents).toBe('Contents');
    expect(fr.privacyPolicy.contents).toBe('Sommaire');
  });
});

describe('/licenses: the contents reach the ntsc-rs notice', () => {
  it('links the three parts and the notice beside the module', () => {
    render(<LicensesPage />);
    const contents = screen.getByRole('navigation', { name: 'Contents' });
    const hrefs = within(contents)
      .getAllByRole('link')
      .map((a) => a.getAttribute('href'));
    for (const id of ['#our-license', '#third-party', '#notice', '#ntsc-rs']) {
      expect(hrefs).toContain(id);
    }
    // Every link lands on something that exists on the page.
    const { container } = render(<LicensesPage />);
    for (const href of hrefs) {
      expect(container.querySelector(href ?? ''), href ?? '').not.toBeNull();
    }
  });
});

describe('the 404', () => {
  it('says what happened from the dictionary, and offers the two ways back', () => {
    const { container } = render(<NotFound />);
    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading.textContent).toContain('404');
    expect(heading.textContent).toContain(en.notFound.status);
    // The first screen, not the footer, which has a Documentation link of its own.
    const first = within(container.querySelector('.styx-lost') as HTMLElement);
    expect(first.getByText(`${en.notFound.desc1} ${en.notFound.desc2}`)).toBeInTheDocument();
    expect(first.getByRole('link', { name: en.notFound.returnHome })).toHaveAttribute('href', '/');
    expect(first.getByRole('link', { name: en.notFound.documentation })).toHaveAttribute(
      'href',
      '/docs',
    );
  });

  it('sits in the site frame and no longer carries the retired brand', () => {
    const { container } = render(<NotFound />);
    expect(container.querySelector('header.styx-header')).not.toBeNull();
    expect(container.querySelector('footer.styx-footer')).not.toBeNull();
    expect(container.textContent).not.toMatch(/PROTOCOL 01/);
  });

  it('keeps the 404 words translated, without the terminal brackets', () => {
    for (const d of [en, fr]) {
      expect(d.notFound.status).not.toMatch(/[[\]]/);
      expect(d.notFound.desc1).toBeTruthy();
    }
  });
});

describe('the internal dashboards stay discreet', () => {
  it.each([
    ['/admin', adminMetadata],
    ['/admin/waitlist', waitlistAdminMetadata],
  ])('%s asks crawlers not to index or follow it', (_route, metadata) => {
    expect(metadata.robots).toEqual({ index: false, follow: false });
  });
});
