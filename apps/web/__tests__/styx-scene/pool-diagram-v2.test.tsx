import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import en from '@/i18n/en';
import PoolDiagramV2 from '@/app/_styx/PoolDiagramV2';
import HomeHow from '@/app/_home/HomeHow';
import { createV2Motion, V2_STILL } from '@/app/_styx/poolV2/frame';
import { setNoteState } from '@/app/_styx/scene/noteState';

/** The v2 pool diagram (founder 2026-10-04 point 6) and the home How it works behind the switch (point 5). */

let getContext: MockInstance;
beforeEach(() => {
  getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext') as unknown as MockInstance;
});
afterEach(() => {
  getContext.mockRestore();
  vi.unstubAllEnvs();
  setNoteState('v2-test', { shielding: false, holding: false });
});

const d = en.v2.diagram;

describe('PoolDiagramV2', () => {
  it('names the deposit door, the identical notes and the sealed payment, and says in amber what it cannot show', () => {
    const { container } = render(<PoolDiagramV2 />);
    const art = screen.getByRole('img', { name: d.aria });
    for (const text of [d.depositTitle, d.depositNote, d.payTitle, d.payNote, ...d.among.split('\n')]) {
      expect(within(art).getByText(text)).toBeInTheDocument();
    }
    expect(container.querySelector('.styx-pool-receiver')!.textContent).toBe(d.receiver);
    const caption = container.querySelector('figcaption.styx-pool-issuer')!;
    expect(caption.textContent).toContain(d.limitsTag);
    expect(caption.textContent).toContain(d.limits);
    expect(getContext).not.toHaveBeenCalled();
  });

  it('draws no number at all: no amount on a note, no leaf', () => {
    const { container } = render(<PoolDiagramV2 />);
    const svg = container.querySelector('svg')!;
    expect(svg.textContent).not.toMatch(/\d/);
    expect(svg.getAttribute('aria-label')).not.toMatch(/leaf\s*\d/i);
    // Every note is the same square: one size, no label.
    const notes = [...svg.querySelectorAll('rect[data-note]')];
    expect(notes.length).toBeGreaterThan(10);
    expect(new Set(notes.map((n) => `${n.getAttribute('width')}x${n.getAttribute('height')}`)).size).toBe(1);
  });

  it('follows the note-state blur signal', () => {
    const { container } = render(<PoolDiagramV2 />);
    const figure = container.querySelector('figure')!;
    expect(figure.getAttribute('data-notes')).toBe('clear');
    act(() => setNoteState('v2-test', { shielding: false, holding: true }));
    expect(figure.getAttribute('data-notes')).toBe('blur');
    act(() => setNoteState('v2-test', { shielding: false, holding: false }));
    expect(figure.getAttribute('data-notes')).toBe('clear');
  });

  it('keeps the v1 machinery: shared NTSC worker, blur fade, busy hold, on-screen only, a still under reduced motion, DPR 2', () => {
    const src = readFileSync(path.resolve(__dirname, '../../app/_styx/PoolDiagramV2.tsx'), 'utf8');
    for (const re of [/onNoteBlur\(/, /createBlurMix\(/, /drawFiltered\(share\)/, /import\("\.\/scene\/ntsc\/start"\)/, /onSceneHold\(/, /IntersectionObserver/, /if \(reduced\.matches\) return render\(V2_STILL\)/, /MAX_PIXEL_RATIO = 2/, /sceneBudget\("diagram"\)/]) {
      expect(src, String(re)).toMatch(re);
    }
  });

  it('a payment: the paying note leaves for the receiver and a change note flows back in; every note the same gray', () => {
    const m = createV2Motion();
    const seen = { pay: false, changeIn: false };
    for (let at = 0; at < 30; at += 0.05) {
      const f = m.frameAt(at);
      if (f.paid.opacity > 0.5 && f.paid.point[1] > 400) seen.pay = true;
      if (f.change.opacity > 0.5) seen.changeIn = true;
      const fills = new Set(f.notes.filter((n) => n.marked === 0).map((n) => n.fill));
      expect(fills.size).toBeLessThanOrEqual(1);
      m.step(0.05);
    }
    expect(seen).toEqual({ pay: true, changeIn: true });
    // The still is a fixed moment, the same on every call.
    expect(createV2Motion().frameAt(V2_STILL)).toEqual(createV2Motion().frameAt(V2_STILL));
  });
});

describe('the home How it works and the switch', () => {
  it('ON: the v2 points, the any-amount block first, the older-note exchange second, and PoolDiagramV2', () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    const { container } = render(<HomeHow />);
    const text = container.textContent!;
    for (const k of ['how1', 'how2', 'how3', 'anyTag', 'any', 'exchangeTag', 'exchange'] as const) {
      expect(text, k).toContain(en.v2.landing[k]);
    }
    expect(text.indexOf(en.v2.landing.any)).toBeLessThan(text.indexOf(en.v2.landing.exchange));
    expect(screen.getByRole('img', { name: d.aria })).toBeInTheDocument();
    expect(text).not.toMatch(/\bv[12]\b/i);
  });

  it('OFF: today\'s home, the v1 diagram and its words, unchanged', () => {
    const { container } = render(<HomeHow />);
    expect(screen.getByRole('img', { name: en.landing.poolAria })).toBeInTheDocument();
    for (const k of ['how1', 'how2', 'how3', 'exchangeTag', 'exchange'] as const) {
      expect(container.textContent).toContain(en.landing[k]);
    }
    expect(screen.queryByRole('img', { name: d.aria })).toBeNull();
  });
});
