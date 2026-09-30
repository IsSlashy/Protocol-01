import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import DocsPage from '@/app/docs/page';

/**
 * The docs search (app/docs/_components/DocsPalette.tsx), 2026-09-30.
 *
 * It searches every chapter's words, not only the titles (search.ts, ported
 * from the search Spizz built for his docs), and it keeps what his native
 * modal <dialog> gave for free: Tab stays in the sheet, and closing it hands
 * focus back to the control that opened it.
 */
describe('DocsPage -- the search sheet', () => {
  beforeEach(() => {
    // Opening a chapter calls window.scrollTo, which jsdom does not implement.
    window.scrollTo = vi.fn();
    render(<DocsPage />);
  });

  async function openFromRail() {
    const user = userEvent.setup();
    const opener = screen.getByRole('button', { name: /^Search docs…/ });
    await user.click(opener);
    const sheet = screen.getByRole('dialog', { name: 'Search docs…' });
    const field = within(sheet).getByRole('searchbox');
    await waitFor(() => expect(field).toHaveFocus());
    return { user, opener, sheet, field };
  }

  it('finds a word inside the chapters, chapters titled with it first', async () => {
    const { user, sheet } = await openFromRail();
    await user.keyboard('nullifier');
    const rows = within(sheet).getAllByRole('option');
    expect(rows.length).toBeGreaterThan(1);
    expect(rows[0]).toHaveTextContent(/^Nullifier Mechanism/);
    // A chapter that only mentions the word in its body is listed too.
    expect(rows.some((row) => /^STARK Proofs \(Goldilocks\)/.test(row.textContent ?? ''))).toBe(true);
  });

  it('opens the highlighted chapter on Enter', async () => {
    const { user } = await openFromRail();
    await user.keyboard('nullifier{Enter}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^Nullifier Mechanism$/);
  });

  it('keeps Tab in the sheet', async () => {
    const { user, field } = await openFromRail();
    await user.tab();
    expect(field).toHaveFocus();
    await user.tab({ shift: true });
    expect(field).toHaveFocus();
  });

  it('closes on Escape and gives focus back to the control that opened it', async () => {
    const { user, opener } = await openFromRail();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(opener).toHaveFocus();
  });
});
